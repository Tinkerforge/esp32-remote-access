/* esp32-remote-access
 * Copyright (C) 2026 Frederic Henrichs <frederic@tinkerforge.com>
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 2 of the License, or (at your option) any later version.
 *
 * This library is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public
 * License along with this library; if not, write to the
 * Free Software Foundation, Inc., 59 Temple Place - Suite 330,
 * Boston, MA 02111-1307, USA.
 */

mod monitoring;

use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, SocketAddr},
    num::NonZeroUsize,
    sync::Arc,
    time::Duration,
};
use tokio::net::UdpSocket;

use actix_files::{Files, NamedFile};
use actix_web::{
    dev::{fn_service, ServiceRequest, ServiceResponse},
    middleware::{from_fn, Compress, Logger},
    web, App, HttpServer,
};
pub use backend::*;
use backend::{
    middleware::device_frame::reject_device_frames, models::session_scope::API_PREFIX,
    rate_limit::IPRateLimiter, utils::get_connection,
};

use db_connector::{get_connection_pool, run_migrations};
use futures_util::lock::Mutex;
use lettre::{transport::smtp::authentication::Credentials, SmtpTransport};
use lru::LruCache;
use rate_limit::{
    AccountMailLimiter, ChargerRateLimiter, LoginRateLimiter, RegisterRateLimiter,
    ShrinkableRateLimiter,
};
use rustls::ServerConfig;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use simplelog::{
    ColorChoice, CombinedLogger, ConfigBuilder, LevelFilter, TermLogger, TerminalMode,
};

#[cfg(not(debug_assertions))]
use simplelog::WriteLogger;

async fn cleanup_task(state: web::Data<AppState>) {
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;

        let mut conn = match get_connection(&state).await {
            Ok(c) => c,
            Err(_err) => continue,
        };

        if let Err(err) = async {
            clean_refresh_tokens(&mut conn).await;
            clean_recovery_tokens(&mut conn).await;
            clean_email_reverts(&mut conn).await;
            clean_verification_tokens(&mut conn).await;
            clean_devices(&mut conn).await;
            Ok::<_, actix_web::Error>(())
        }
        .await
        {
            log::error!("Database cleanup failed: {err}");
        }
    }
}

async fn resend_thread(bridge_state: web::Data<BridgeState<'_>>) {
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        udp_server::management::resend_pending_connections(&bridge_state).await;
    }
}

fn load_rustls_config() -> Option<ServerConfig> {
    let cert_path = std::env::var("TLS_CERT_PATH").ok()?;
    let key_path = std::env::var("TLS_KEY_PATH").ok()?;

    let cert_chain: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(&cert_path)
        .ok()?
        .filter_map(|c| c.ok())
        .collect();
    let key = PrivateKeyDer::from_pem_file(&key_path).ok()?;

    let config = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(cert_chain, key)
        .ok()?;

    Some(config)
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    let log_config = ConfigBuilder::new()
        .set_time_format_rfc3339()
        .set_time_offset_to_local()
        .unwrap()
        .build();

    #[cfg(not(debug_assertions))]
    let write_logger = WriteLogger::new(
        LevelFilter::Info,
        log_config.clone(),
        std::fs::File::create(format!(
            "/logs/backend-{}.log",
            chrono::Local::now().format("%Y-%m-%d-%H")
        ))
        .unwrap(),
    );

    #[cfg(debug_assertions)]
    CombinedLogger::init(vec![TermLogger::new(
        LevelFilter::Info,
        log_config,
        TerminalMode::Mixed,
        ColorChoice::Auto,
    )])
    .unwrap();

    #[cfg(not(debug_assertions))]
    CombinedLogger::init(vec![
        TermLogger::new(
            LevelFilter::Info,
            log_config,
            TerminalMode::Mixed,
            ColorChoice::Auto,
        ),
        write_logger,
    ])
    .unwrap();

    dotenvy::dotenv().ok();

    let pool = get_connection_pool();
    run_migrations().await.expect("Failed to run migrations");

    let mailer = {
        let email = std::env::var("EMAIL_USER").expect("EMAIL_USER must be set");
        let pass = std::env::var("EMAIL_PASS").expect("EMAIL_PASS must be set");
        let relay = std::env::var("EMAIL_RELAY").expect("EMAIL_RELAY must be set");
        let port: u16 = std::env::var("EMAIL_RELAY_PORT")
            .expect("EMAIL_RELAY_PORT must be set")
            .parse()
            .unwrap();
        SmtpTransport::relay(&relay)
            .unwrap()
            .port(port)
            .credentials(Credentials::new(email, pass))
            .build()
    };

    let sender_email = std::env::var("SENDER_EMAIL").expect("SENDER_EMAIL must be set");
    let sender_name = std::env::var("SENDER_NAME").expect("SENDER_NAME must be set");
    let brand = backend::branding::Brand::from_env();

    let state = web::Data::new(AppState {
        pool: pool.clone(),
        jwt_secret: std::env::var("JWT_SECRET").expect("JWT_SECRET must be set!"),
        mailer: Some(mailer),
        frontend_url: std::env::var("FRONTEND_URL").expect("FRONTEND_URL must be set!"),
        sender_email,
        sender_name,
        brand,
        keys_in_use: Mutex::new(HashSet::new()),
        hasher: backend::hasher::HasherManager::default(),
        mail_queue: backend::utils::MailQueue::default(),
    });

    monitoring::start_monitoring(state.clone());

    let udp_socket = UdpSocket::bind("0.0.0.0:51820")
        .await
        .expect("Failed to bind UDP socket");
    let device_ratelimiter = Arc::new(crate::rate_limit::ChargerRateLimiter::new());
    let bridge_state = web::Data::new(BridgeState {
        pool,
        web_client_map: Mutex::new(HashMap::new()),
        undiscovered_clients: Mutex::new(HashMap::new()),
        device_management_map: Arc::new(Mutex::new(HashMap::new())),
        device_management_map_with_id: Arc::new(Mutex::new(HashMap::new())),
        port_discovery: Arc::new(Mutex::new(HashMap::new())),
        device_remote_conn_map: Mutex::new(HashMap::new()),
        undiscovered_devices: Arc::new(Mutex::new(HashMap::new())),
        lost_connections: Mutex::new(HashMap::new()),
        socket: Arc::new(udp_socket),
        state_update_clients: Default::default(),
        device_ratelimiter: device_ratelimiter.clone(),
    });

    actix::spawn(cleanup_task(state.clone()));
    actix::spawn(resend_thread(bridge_state.clone()));

    // Cache for random salts of non existing users
    let cache: web::Data<std::sync::Mutex<LruCache<String, Vec<u8>>>> = web::Data::new(
        std::sync::Mutex::new(LruCache::new(NonZeroUsize::new(10000).unwrap())),
    );

    let login_ratelimiter = web::Data::new(LoginRateLimiter::new());
    let http_device_ratelimiter = web::Data::new(ChargerRateLimiter::new());
    let general_ratelimiter = web::Data::new(IPRateLimiter::new());
    let register_ratelimiter = web::Data::new(RegisterRateLimiter::new());
    let account_mail_limiter = web::Data::new(AccountMailLimiter::new());

    let shrinkable_rate_limiters: Vec<Arc<dyn ShrinkableRateLimiter>> = vec![
        Arc::clone(&*login_ratelimiter) as Arc<dyn ShrinkableRateLimiter>,
        Arc::clone(&*http_device_ratelimiter) as Arc<dyn ShrinkableRateLimiter>,
        Arc::clone(&*general_ratelimiter) as Arc<dyn ShrinkableRateLimiter>,
        Arc::clone(&*register_ratelimiter) as Arc<dyn ShrinkableRateLimiter>,
        Arc::clone(&*account_mail_limiter) as Arc<dyn ShrinkableRateLimiter>,
        Arc::clone(&bridge_state.device_ratelimiter) as Arc<dyn ShrinkableRateLimiter>,
    ];

    udp_server::start_server(
        bridge_state.clone(),
        state.clone(),
        shrinkable_rate_limiters,
    );

    let static_files_dir = std::env::var("STATIC_FILES_DIR").unwrap();

    let server = HttpServer::new(move || {
        let cors = actix_cors::Cors::permissive();
        let static_dir = static_files_dir.clone();
        App::new()
            .wrap(cors)
            .wrap(Compress::default())
            .wrap(Logger::new(
                r#"%{r}a "%r" %s %b "%{Referer}i" "%{User-Agent}i" %T"#,
            ))
            .app_data(cache.clone())
            .app_data(state.clone())
            .app_data(login_ratelimiter.clone())
            .app_data(http_device_ratelimiter.clone())
            .app_data(general_ratelimiter.clone())
            .app_data(register_ratelimiter.clone())
            .app_data(account_mail_limiter.clone())
            .app_data(bridge_state.clone())
            .service(
                web::scope(API_PREFIX)
                    .wrap(from_fn(reject_device_frames))
                    .configure(routes::configure),
            )
            .service(
                Files::new("/", &static_dir)
                    .index_file("index.html")
                    .default_handler(fn_service(move |req: ServiceRequest| {
                        let static_dir = static_dir.clone();
                        async move {
                            let (req, _) = req.into_parts();
                            let index_path = format!("{}/index.html", static_dir);
                            let file = NamedFile::open(&index_path)?.set_content_disposition(
                                actix_web::http::header::ContentDisposition {
                                    disposition: actix_web::http::header::DispositionType::Inline,
                                    parameters: vec![],
                                },
                            );
                            let res = file.into_response(&req);
                            Ok(ServiceResponse::new(req, res))
                        }
                    })),
            )
    });

    #[cfg(debug_assertions)]
    let port = 8081;
    #[cfg(not(debug_assertions))]
    let port = 443;

    // The public listener family is independent of registered tunnel IPs and
    // the IPv4 UDP endpoint used by existing ESP32 firmware.
    let bind_ip: IpAddr = std::env::var("HTTP_BIND_IP")
        .unwrap_or_else(|_| "0.0.0.0".into())
        .parse()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let addr = SocketAddr::new(bind_ip, port);
    log::info!("running on {:?}", addr);

    // crash in case of TLS loading error
    let tls_config = load_rustls_config().unwrap();
    server.bind_rustls_0_23(addr, tls_config)?.run().await?;

    Ok(())
}

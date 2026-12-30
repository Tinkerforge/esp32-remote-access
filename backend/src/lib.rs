/* esp32-remote-access
 * Copyright (C) 2024 Frederic Henrichs <frederic@tinkerforge.com>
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

use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    sync::Arc,
    time::Instant,
};
use tokio::net::UdpSocket;

pub use boringtun::*;
use chrono::{TimeDelta, Utc};
use db_connector::Pool;
use diesel::{ExpressionMethods, QueryDsl};
use diesel_async::RunQueryDsl as _;
use diesel_async::{AsyncConnection, AsyncPgConnection};
use futures_util::lock::Mutex;
use ipnetwork::IpNetwork;
use lettre::SmtpTransport;
use serde::{ser::SerializeStruct, Serialize};
use udp_server::{
    management::RemoteConnMeta, packet::ManagementResponseV2, socket::ManagementSocket,
};
use ws_udp_bridge::WebClientQueue;

pub mod branding;
pub mod error;
mod firmware;
pub mod hasher;
pub mod middleware;
pub mod models;
pub mod rate_limit;
pub mod routes;
pub mod udp_server;
pub mod utils;
pub mod ws_udp_bridge;

#[derive(Hash, PartialEq, Eq, Clone, Debug)]
pub struct DiscoveryCharger {
    pub id: uuid::Uuid,
    pub last_request: Instant,
}

impl Serialize for DiscoveryCharger {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        let mut s = serializer.serialize_struct("DiscoveryCharger", 2)?;
        s.serialize_field("id", &self.id.to_string())?;
        s.serialize_field("alive_since", &self.last_request.elapsed().as_secs())?;
        s.end()
    }
}

pub struct BridgeState<'a> {
    pub pool: Pool,
    pub web_client_map: Mutex<HashMap<SocketAddr, WebClientQueue>>,
    pub undiscovered_clients: Mutex<HashMap<RemoteConnMeta, WebClientQueue>>,
    pub device_management_map: Arc<Mutex<HashMap<SocketAddr, Arc<Mutex<ManagementSocket<'a>>>>>>,
    pub device_management_map_with_id:
        Arc<Mutex<HashMap<uuid::Uuid, Arc<Mutex<ManagementSocket<'a>>>>>>,
    pub port_discovery: Arc<Mutex<HashMap<ManagementResponseV2, Instant>>>,
    pub device_remote_conn_map: Mutex<HashMap<RemoteConnMeta, SocketAddr>>,
    pub undiscovered_devices: Arc<Mutex<HashMap<IpNetwork, HashSet<DiscoveryCharger>>>>,
    pub lost_connections: Mutex<HashMap<uuid::Uuid, Vec<(i32, WebClientQueue)>>>,
    pub socket: Arc<UdpSocket>,
    pub state_update_clients: routes::charger::get_devices::StateUpdateClients,
    pub device_ratelimiter: Arc<crate::rate_limit::ChargerRateLimiter>,
}

pub struct AppState {
    pub pool: Pool,
    pub jwt_secret: String,
    pub mailer: Option<SmtpTransport>,
    pub frontend_url: String,
    pub sender_email: String,
    pub sender_name: String,
    pub brand: crate::branding::Brand,
    pub keys_in_use: Mutex<HashSet<uuid::Uuid>>,
    pub hasher: crate::hasher::HasherManager,
    pub mail_queue: crate::utils::MailQueue,
}

pub const RECOVERY_TOKEN_LIFETIME_HOURS: i64 = 6;

pub async fn clean_recovery_tokens(conn: &mut AsyncPgConnection) {
    use db_connector::schema::recovery_tokens::dsl::*;

    if let Some(time) =
        Utc::now().checked_sub_signed(TimeDelta::hours(RECOVERY_TOKEN_LIFETIME_HOURS))
    {
        diesel::delete(recovery_tokens.filter(created.lt(time.timestamp())))
            .execute(conn)
            .await
            .ok();
    }
}

pub const EMAIL_REVERT_LIFETIME_DAYS: i64 = 7;

/// Oldest `created` timestamp of an email revert that is still valid.
pub(crate) fn email_revert_cutoff() -> chrono::NaiveDateTime {
    Utc::now().naive_utc() - TimeDelta::days(EMAIL_REVERT_LIFETIME_DAYS)
}

pub async fn clean_email_reverts(conn: &mut AsyncPgConnection) {
    use db_connector::schema::email_reverts::dsl::*;

    diesel::delete(email_reverts.filter(created.lt(email_revert_cutoff())))
        .execute(conn)
        .await
        .ok();
}

pub async fn clean_refresh_tokens(conn: &mut AsyncPgConnection) {
    use db_connector::schema::refresh_tokens::dsl::*;

    diesel::delete(refresh_tokens.filter(expiration.lt(Utc::now().timestamp())))
        .execute(conn)
        .await
        .ok();
}

// Keep unverified registrations available for support after their links expire.
const UNVERIFIED_USER_RETENTION_DAYS: i64 = 30;

pub async fn clean_verification_tokens(conn: &mut AsyncPgConnection) {
    use db_connector::schema::users::dsl as u;
    use db_connector::schema::verification::dsl as v;
    use diesel::BoolExpressionMethods;

    let now = Utc::now().naive_utc();
    // Retain expired registration tokens as a retention deadline for the account.
    // Email changes and already verified accounts still use the original expiry.
    diesel::delete(
        v::verification.filter(v::expiration.lt(now)).filter(
            v::expiration
                .lt(now - TimeDelta::days(UNVERIFIED_USER_RETENTION_DAYS))
                .or(v::user.eq_any(
                    u::users
                        .filter(u::email_verified.eq(true).or(u::old_email.is_not_null()))
                        .select(u::id),
                )),
        ),
    )
    .execute(conn)
    .await
    .ok();

    // Tokens are only inserted while the user row is locked or together with a
    // new user, so each decision below is rechecked under the user lock.
    // Reset all changed email addresses that timeouted
    let pending_changes: Vec<uuid::Uuid> = match u::users
        .filter(u::email_verified.eq(false))
        .filter(u::old_email.is_not_null())
        .filter(u::id.ne_all(v::verification.select(v::user)))
        .select(u::id)
        .load(conn)
        .await
    {
        Ok(u) => u,
        Err(err) => {
            log::error!("Failed to get users for cleanup: {err}");
            return;
        }
    };
    for uid in pending_changes {
        if let Err(err) = restore_old_email(conn, uid).await {
            log::error!("Failed to update user: {err}");
        }
    }

    // Remove all users that are not verified and have no verification token
    let unverified: Vec<uuid::Uuid> = match u::users
        .filter(u::email_verified.eq(false))
        .filter(u::old_email.is_null())
        .filter(u::id.ne_all(v::verification.select(v::user)))
        .select(u::id)
        .load(conn)
        .await
    {
        Ok(u) => u,
        Err(err) => {
            log::error!("Failed to get unverified users for cleanup: {err}");
            return;
        }
    };
    for uid in unverified {
        if let Err(err) = delete_unverified_user(conn, uid).await {
            log::error!("Failed to delete unverified users: {err}");
        }
    }
}

async fn has_verification_token(
    conn: &mut AsyncPgConnection,
    uid: uuid::Uuid,
) -> Result<bool, diesel::result::Error> {
    use db_connector::schema::verification::dsl::*;

    diesel::select(diesel::dsl::exists(verification.filter(user.eq(uid))))
        .get_result(conn)
        .await
}

async fn restore_old_email(
    conn: &mut AsyncPgConnection,
    uid: uuid::Uuid,
) -> Result<(), crate::error::Error> {
    use db_connector::schema::recovery_tokens::dsl as r;
    use db_connector::schema::users::dsl as u;

    conn.transaction::<_, crate::error::Error, _>(async |conn| {
        let user = match utils::lock_user(conn, uid).await {
            Ok(user) => user,
            Err(crate::error::Error::UserDoesNotExist) => return Ok(()),
            Err(err) => return Err(err),
        };
        let Some(old_email) = user.old_email else {
            return Ok(());
        };
        if user.email_verified || has_verification_token(conn, uid).await? {
            return Ok(());
        }
        utils::lock_email(conn, &old_email).await?;

        diesel::update(u::users.find(uid))
            .set((
                u::email.eq(&old_email),
                u::delivery_email.eq(&user.old_delivery_email),
                u::old_email.eq::<Option<String>>(None),
                u::old_delivery_email.eq::<Option<String>>(None),
                u::email_verified.eq(true),
            ))
            .execute(conn)
            .await?;
        // Recovery links were sent to the address that is now dropped.
        diesel::delete(r::recovery_tokens.filter(r::user_id.eq(uid)))
            .execute(conn)
            .await?;
        Ok(())
    })
    .await
}

async fn delete_unverified_user(
    conn: &mut AsyncPgConnection,
    uid: uuid::Uuid,
) -> Result<(), crate::error::Error> {
    use db_connector::schema::users::dsl as u;

    conn.transaction::<_, crate::error::Error, _>(async |conn| {
        let user = match utils::lock_user(conn, uid).await {
            Ok(user) => user,
            Err(crate::error::Error::UserDoesNotExist) => return Ok(()),
            Err(err) => return Err(err),
        };
        if user.email_verified
            || user.old_email.is_some()
            || has_verification_token(conn, uid).await?
        {
            return Ok(());
        }
        diesel::delete(u::users.find(uid)).execute(conn).await?;
        Ok(())
    })
    .await
}

// Remove devices that dont have allowed users
pub async fn clean_devices(conn: &mut AsyncPgConnection) {
    use db_connector::schema::allowed_users::dsl as allowed_users;
    use db_connector::schema::chargers::dsl as devices;

    let orphans: Vec<uuid::Uuid> = match devices::chargers
        .filter(diesel::dsl::not(diesel::dsl::exists(
            allowed_users::allowed_users.filter(allowed_users::charger_id.eq(devices::id)),
        )))
        .select(devices::id)
        .load(conn)
        .await
    {
        Ok(c) => c,
        Err(err) => {
            log::error!("Failed to get devices for cleanup: {err}");
            return;
        }
    };

    // Grants are only added while the charger is locked or together with a
    // new charger, so the recheck under the lock is final.
    for device in orphans {
        let result = conn
            .transaction::<_, crate::error::Error, _>(async |conn| {
                match utils::lock_charger(conn, device).await {
                    Ok(_) => {}
                    Err(crate::error::Error::ChargerDoesNotExist) => return Ok(()),
                    Err(err) => return Err(err),
                }
                let users: i64 = allowed_users::allowed_users
                    .filter(allowed_users::charger_id.eq(device))
                    .count()
                    .get_result(conn)
                    .await?;
                if users == 0 {
                    utils::delete_charger_records(conn, device).await?;
                }
                Ok(())
            })
            .await;
        if let Err(err) = result {
            log::error!("Failed to remove unreferenced device: {err}");
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::{net::Ipv4Addr, num::NonZeroUsize};

    use super::*;
    use actix_web::{
        body::BoxBody,
        dev::{Service, ServiceResponse},
        test,
        web::{self, ServiceConfig},
    };
    use chrono::Utc;
    use db_connector::Pool as DbPool;
    use db_connector::{
        models::{
            allowed_users::AllowedUser, chargers::Charger, recovery_tokens::RecoveryToken,
            refresh_tokens::RefreshToken, users::User, verification::Verification,
        },
        test_connection_pool,
    };
    use diesel::SelectableHelper;
    use diesel_async::{pooled_connection::deadpool::Object, SimpleAsyncConnection};
    use ipnetwork::Ipv4Network;
    use lru::LruCache;
    use rate_limit::{ChargerRateLimiter, LoginRateLimiter};
    use routes::user::tests::random_positive_charger_id;

    /// Async equivalent of a scope guard for test cleanup. `Drop` cannot
    /// await a future, so cleanup runs on a short-lived runtime in a helper
    /// thread and the guard waits for it to finish. Waiting avoids leaking
    /// test data into subsequent tests when the test runtime shuts down.
    pub struct AsyncScopeCall<F: FnOnce() -> futures_util::future::BoxFuture<'static, ()>> {
        c: Option<F>,
    }
    impl<F: FnOnce() -> futures_util::future::BoxFuture<'static, ()>> AsyncScopeCall<F> {
        pub fn new(c: F) -> Self {
            Self { c: Some(c) }
        }
    }
    impl<F: FnOnce() -> futures_util::future::BoxFuture<'static, ()>> Drop for AsyncScopeCall<F> {
        fn drop(&mut self) {
            let Some(c) = self.c.take() else {
                return;
            };
            let fut = c();
            std::thread::spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("build test cleanup runtime");
                runtime.block_on(fut);
            })
            .join()
            .expect("test cleanup thread panicked");
        }
    }

    /// Defers an async cleanup expression until the enclosing test scope
    /// exits. The cleanup is awaited before the guard is dropped.
    #[macro_export]
    macro_rules! defer_async {
        ($e:expr) => {
            let _scope_call = $crate::tests::AsyncScopeCall::new(|| Box::pin($e));
        };
    }

    pub async fn call_service<S, R, E>(app: &S, req: R) -> S::Response
    where
        S: Service<R, Response = ServiceResponse<BoxBody>, Error = E>,
        E: std::fmt::Debug + Into<actix_web::Error>,
    {
        match test::try_call_service(app, req).await {
            Ok(r) => r,
            Err(_err) => {
                ServiceResponse::from_err(_err, test::TestRequest::default().to_http_request())
            }
        }
    }

    pub fn create_test_state(pool: Option<DbPool>) -> web::Data<AppState> {
        let pool = pool.unwrap_or_else(db_connector::test_connection_pool);

        let state = AppState {
            pool: pool.clone(),
            jwt_secret: std::env::var("JWT_SECRET").expect("JWT_SECRET must be set!"),
            mailer: None,
            frontend_url: std::env::var("FRONTEND_URL").expect("FRONTEND_URL must be set!"),
            sender_email: String::new(),
            sender_name: String::new(),
            brand: crate::branding::Brand::default(),
            keys_in_use: Mutex::new(HashSet::new()),
            hasher: crate::hasher::HasherManager::default(),
            mail_queue: crate::utils::MailQueue::default(),
        };

        web::Data::new(state)
    }

    /// A WebSocket whose client sent `incoming` and stays connected. The
    /// client reads by polling the response body.
    pub fn browser_session(
        incoming: &'static [u8],
    ) -> (
        actix_ws::Session,
        actix_ws::MessageStream,
        actix_web::HttpResponse,
    ) {
        use actix_web::{dev::Payload, FromRequest};
        use futures_util::{stream, FutureExt, StreamExt};

        let request = test::TestRequest::get()
            .insert_header(("Upgrade", "websocket"))
            .insert_header(("Connection", "upgrade"))
            .insert_header(("Sec-WebSocket-Version", "13"))
            .insert_header(("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="))
            .to_http_request();
        let incoming = stream::iter([Ok(web::Bytes::from_static(incoming))]);
        let mut payload: Payload = Payload::Stream {
            payload: Box::pin(incoming.chain(stream::pending())),
        };
        let payload = web::Payload::from_request(&request, &mut payload)
            .now_or_never()
            .unwrap()
            .unwrap();
        let (response, session, stream) = actix_ws::handle(&request, payload).unwrap();
        (session, stream, response)
    }

    pub async fn mark_keys_as_in_use(state: &web::Data<AppState>, key_ids: Vec<uuid::Uuid>) {
        let mut keys_in_use = state.keys_in_use.lock().await;
        for key_id in key_ids {
            keys_in_use.insert(key_id);
        }
    }

    pub async fn get_device_key_ids(
        state: &web::Data<AppState>,
        device_uuid: uuid::Uuid,
    ) -> Vec<uuid::Uuid> {
        use db_connector::schema::wg_keys::dsl::*;
        use diesel_async::RunQueryDsl as _;

        let mut conn = state.pool.get().await.expect("Failed to get db connection");
        wg_keys
            .filter(charger_id.eq(device_uuid))
            .select(id)
            .load::<uuid::Uuid>(&mut conn)
            .await
            .unwrap_or_default()
    }

    pub fn create_test_bridge_state(pool: Option<DbPool>) -> web::Data<BridgeState<'static>> {
        let pool = pool.unwrap_or_else(db_connector::test_connection_pool);

        let std_socket = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
        std_socket.set_nonblocking(true).unwrap();
        let bridge_state = BridgeState {
            pool: pool.clone(),
            device_management_map: Arc::new(Mutex::new(HashMap::new())),
            device_management_map_with_id: Arc::new(Mutex::new(HashMap::new())),
            port_discovery: Arc::new(Mutex::new(HashMap::new())),
            device_remote_conn_map: Mutex::new(HashMap::new()),
            undiscovered_clients: Mutex::new(HashMap::new()),
            web_client_map: Mutex::new(HashMap::new()),
            undiscovered_devices: Arc::new(Mutex::new(HashMap::new())),
            lost_connections: Mutex::new(HashMap::new()),
            socket: Arc::new(UdpSocket::from_std(std_socket).unwrap()),
            state_update_clients: Default::default(),
            device_ratelimiter: Arc::new(crate::rate_limit::ChargerRateLimiter::new()),
        };

        web::Data::new(bridge_state)
    }

    pub fn configure(cfg: &mut ServiceConfig) {
        let pool = db_connector::test_connection_pool();

        let std_socket = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
        std_socket.set_nonblocking(true).unwrap();
        let bridge_state = BridgeState {
            pool: pool.clone(),
            device_management_map: Arc::new(Mutex::new(HashMap::new())),
            device_management_map_with_id: Arc::new(Mutex::new(HashMap::new())),
            port_discovery: Arc::new(Mutex::new(HashMap::new())),
            device_remote_conn_map: Mutex::new(HashMap::new()),
            undiscovered_clients: Mutex::new(HashMap::new()),
            web_client_map: Mutex::new(HashMap::new()),
            undiscovered_devices: Arc::new(Mutex::new(HashMap::new())),
            lost_connections: Mutex::new(HashMap::new()),
            socket: Arc::new(UdpSocket::from_std(std_socket).unwrap()),
            state_update_clients: Default::default(),
            device_ratelimiter: Arc::new(crate::rate_limit::ChargerRateLimiter::new()),
        };

        let cache: web::Data<std::sync::Mutex<LruCache<String, Vec<u8>>>> = web::Data::new(
            std::sync::Mutex::new(LruCache::new(NonZeroUsize::new(10000).unwrap())),
        );

        let state = create_test_state(Some(pool));
        let bridge_state = web::Data::new(bridge_state);
        let login_rate_limiter = web::Data::new(LoginRateLimiter::new());
        let device_rate_limiter = web::Data::new(ChargerRateLimiter::new());
        let general_rate_limiter = web::Data::new(rate_limit::IPRateLimiter::new());
        cfg.app_data(login_rate_limiter);
        cfg.app_data(device_rate_limiter);
        cfg.app_data(general_rate_limiter);
        cfg.app_data(web::Data::new(rate_limit::RegisterRateLimiter::new()));
        cfg.app_data(web::Data::new(rate_limit::AccountMailLimiter::new()));
        cfg.app_data(state);
        cfg.app_data(bridge_state);
        cfg.app_data(cache);
    }

    pub(crate) async fn cleanup_test_connection(tables: &[&str]) -> AsyncPgConnection {
        let pool = test_connection_pool();
        let mut conn = Object::take(pool.get().await.expect("Failed to get db connection"));
        // Cleanup scans whole tables. PostgreSQL resolves these unqualified table
        // names to this session's temporary copies, which disappear on disconnect.
        for table in tables {
            conn.batch_execute(&format!(
                "CREATE TEMP TABLE {table} (LIKE {table} INCLUDING ALL)"
            ))
            .await
            .unwrap_or_else(|err| panic!("Failed to create temporary table {table}: {err}"));
        }
        conn
    }

    #[actix_web::test]
    async fn test_clean_recovery_tokens() {
        use db_connector::schema::recovery_tokens::dsl::*;

        let mut conn = cleanup_test_connection(&["recovery_tokens"]).await;
        let uid = uuid::Uuid::new_v4();
        let now = Utc::now();
        let token1_id = uuid::Uuid::new_v4();
        let token1 = RecoveryToken {
            id: token1_id,
            user_id: uid,
            created: (now - TimeDelta::hours(5)).timestamp(),
        };
        let token2 = RecoveryToken {
            id: uuid::Uuid::new_v4(),
            user_id: uid,
            created: (now - TimeDelta::hours(6) - TimeDelta::minutes(1)).timestamp(),
        };
        let token3 = RecoveryToken {
            id: uuid::Uuid::new_v4(),
            user_id: uid,
            created: (now - TimeDelta::hours(7)).timestamp(),
        };

        diesel::insert_into(recovery_tokens)
            .values(vec![&token1, &token2, &token3])
            .execute(&mut conn)
            .await
            .unwrap();

        clean_recovery_tokens(&mut conn).await;

        let tokens: Vec<RecoveryToken> = recovery_tokens
            .filter(user_id.eq(uid))
            .select(RecoveryToken::as_select())
            .load(&mut conn)
            .await
            .unwrap();

        assert_eq!(tokens.len(), 1);
        assert_eq!(tokens[0].id, token1_id);
    }

    #[actix_web::test]
    async fn test_clean_email_reverts() {
        use db_connector::models::email_reverts::EmailRevert;
        use db_connector::schema::email_reverts::dsl::*;

        let mut conn = cleanup_test_connection(&["email_reverts"]).await;
        let revert = |age: TimeDelta| EmailRevert {
            id: uuid::Uuid::new_v4(),
            user_id: uuid::Uuid::new_v4(),
            email: "old@test.invalid".to_string(),
            delivery_email: None,
            created: Utc::now().naive_utc() - age,
        };
        let lifetime = TimeDelta::days(EMAIL_REVERT_LIFETIME_DAYS);
        let valid = revert(lifetime - TimeDelta::minutes(1));
        let expired = revert(lifetime + TimeDelta::minutes(1));
        diesel::insert_into(email_reverts)
            .values(vec![&valid, &expired])
            .execute(&mut conn)
            .await
            .unwrap();

        clean_email_reverts(&mut conn).await;

        let remaining: Vec<uuid::Uuid> = email_reverts.select(id).load(&mut conn).await.unwrap();
        assert_eq!(remaining, vec![valid.id]);
    }

    #[actix_web::test]
    async fn test_clean_refresh_tokens() {
        use db_connector::schema::refresh_tokens::dsl::*;

        let mut conn = cleanup_test_connection(&["refresh_tokens"]).await;
        let uid = uuid::Uuid::new_v4();
        let now = Utc::now();
        let token1_id = uuid::Uuid::new_v4();
        let token1 = RefreshToken {
            id: token1_id,
            user_id: uid,
            expiration: (now + TimeDelta::hours(1)).timestamp(),
        };
        let token2 = RefreshToken {
            id: uuid::Uuid::new_v4(),
            user_id: uid,
            expiration: (now - TimeDelta::hours(1)).timestamp(),
        };

        diesel::insert_into(refresh_tokens)
            .values(vec![&token1, &token2])
            .execute(&mut conn)
            .await
            .unwrap();

        clean_refresh_tokens(&mut conn).await;

        let tokens: Vec<RefreshToken> = refresh_tokens
            .filter(user_id.eq(uid))
            .select(RefreshToken::as_select())
            .load(&mut conn)
            .await
            .unwrap();

        assert_eq!(tokens.len(), 1);
        assert_eq!(tokens[0].id, token1_id);
    }

    #[actix_web::test]
    async fn test_clean_verification_tokens() {
        let user_id = uuid::Uuid::new_v4();
        let email = format!("{user_id}@invalid");
        let user = User {
            id: user_id,
            name: user_id.to_string(),
            email: email.clone(),
            login_key: String::new(),
            email_verified: false,
            secret: Vec::new(),
            secret_nonce: Vec::new(),
            secret_salt: Vec::new(),
            login_salt: Vec::new(),
            delivery_email: Some(email.clone()),
            old_email: None,
            old_delivery_email: None,
        };

        let user2_id = uuid::Uuid::new_v4();
        let user2 = User {
            id: user2_id,
            name: user2_id.to_string(),
            email: format!("{user2_id}@invalid"),
            login_key: String::new(),
            email_verified: false,
            secret: Vec::new(),
            secret_nonce: Vec::new(),
            secret_salt: Vec::new(),
            login_salt: Vec::new(),
            delivery_email: None,
            old_email: None,
            old_delivery_email: None,
        };

        let user3_id = uuid::Uuid::new_v4();
        let user3 = User {
            id: user3_id,
            name: user3_id.to_string(),
            email: format!("{user3_id}@invalid"),
            login_key: String::new(),
            email_verified: true,
            secret: Vec::new(),
            secret_nonce: Vec::new(),
            secret_salt: Vec::new(),
            login_salt: Vec::new(),
            delivery_email: None,
            old_email: None,
            old_delivery_email: None,
        };

        let user4_id = uuid::Uuid::new_v4();
        let user4 = User {
            id: user4_id,
            name: user4_id.to_string(),
            email: format!("{user4_id}@invalid"),
            login_key: String::new(),
            email_verified: false,
            secret: Vec::new(),
            secret_nonce: Vec::new(),
            secret_salt: Vec::new(),
            login_salt: Vec::new(),
            delivery_email: Some(email.clone()),
            old_email: Some(email.clone()),
            old_delivery_email: Some(email.clone()),
        };

        let verify_id = uuid::Uuid::new_v4();
        let verify = Verification {
            id: verify_id,
            user: user_id,
            expiration: Utc::now()
                .checked_sub_signed(
                    TimeDelta::days(UNVERIFIED_USER_RETENTION_DAYS) - TimeDelta::hours(1),
                )
                .unwrap()
                .naive_utc(),
        };

        let verify2_id = uuid::Uuid::new_v4();
        let verify2 = Verification {
            id: verify2_id,
            user: user2_id,
            expiration: Utc::now()
                .checked_add_signed(TimeDelta::hours(1))
                .unwrap()
                .naive_utc(),
        };

        let verify3 = Verification {
            id: uuid::Uuid::new_v4(),
            user: user3_id,
            expiration: Utc::now().naive_utc() - TimeDelta::seconds(1),
        };

        let verify4_id = uuid::Uuid::new_v4();
        let verify4 = Verification {
            id: verify4_id,
            user: user4_id,
            expiration: Utc::now()
                .checked_sub_signed(TimeDelta::seconds(1))
                .unwrap()
                .naive_utc(),
        };

        let mut conn = cleanup_test_connection(&["users", "verification"]).await;
        {
            use db_connector::schema::users::dsl::*;

            diesel::insert_into(users)
                .values(vec![&user, &user2, &user3, &user4])
                .execute(&mut conn)
                .await
                .unwrap();
        }
        {
            use db_connector::schema::verification::dsl::*;

            diesel::insert_into(verification)
                .values(vec![&verify, &verify2, &verify3, &verify4])
                .execute(&mut conn)
                .await
                .unwrap();
        }

        clean_verification_tokens(&mut conn).await;

        {
            use db_connector::schema::verification::dsl::*;

            let verifies: Vec<Verification> = verification
                .filter(user.eq_any(vec![user_id, user2_id, user3_id, user4_id]))
                .select(Verification::as_select())
                .load(&mut conn)
                .await
                .unwrap();

            assert_eq!(verifies.len(), 2);
            assert!(verifies.iter().any(|v| v.id == verify_id));
            assert!(verifies.iter().any(|v| v.id == verify2_id));
        }
        let user = {
            use db_connector::schema::users::dsl::*;

            let u: Vec<User> = users
                .filter(id.eq_any(vec![user_id, user2_id, user3_id, user4_id]))
                .select(User::as_select())
                .load(&mut conn)
                .await
                .unwrap();

            assert_eq!(u.len(), 4);
            assert!(u.iter().any(|u| u.id == user_id));
            assert!(u.iter().any(|u| u.id == user2_id));
            assert!(u.iter().any(|u| u.id == user3_id));
            assert!(u.iter().any(|u| u.id == user4_id));

            u.into_iter().find(|u| u.id == user4_id).unwrap()
        };

        assert_eq!(user.email, email);
        assert_eq!(user.delivery_email, Some(email));
        assert!(user.email_verified);
        assert_eq!(user.old_email, None);
        assert_eq!(user.old_delivery_email, None);

        // Once the retention period passes, remove both the token and account.
        {
            use db_connector::schema::verification::dsl::*;

            diesel::update(verification.find(verify_id))
                .set(expiration.eq(Utc::now().naive_utc()
                    - TimeDelta::days(UNVERIFIED_USER_RETENTION_DAYS)
                    - TimeDelta::seconds(1)))
                .execute(&mut conn)
                .await
                .unwrap();
        }

        clean_verification_tokens(&mut conn).await;

        {
            use db_connector::schema::verification::dsl::*;

            assert_eq!(
                verification
                    .find(verify_id)
                    .count()
                    .get_result::<i64>(&mut conn)
                    .await
                    .unwrap(),
                0,
            );
        }
        {
            use db_connector::schema::users::dsl::*;

            assert_eq!(
                users
                    .find(user_id)
                    .count()
                    .get_result::<i64>(&mut conn)
                    .await
                    .unwrap(),
                0
            );
            assert_eq!(
                users
                    .filter(id.eq_any(vec![user2_id, user3_id, user4_id]))
                    .count()
                    .get_result::<i64>(&mut conn)
                    .await
                    .unwrap(),
                3,
            );
        }
    }

    #[actix_web::test]
    async fn test_charger_cleanup() {
        use db_connector::schema::{allowed_users::dsl::allowed_users, chargers::dsl::*};

        let unowned_device = Charger {
            id: uuid::Uuid::new_v4(),
            uid: random_positive_charger_id(),
            password: String::new(),
            name: None,
            management_private: String::new(),
            charger_pub: String::new(),
            wg_charger_ip: IpNetwork::V4(
                Ipv4Network::new(Ipv4Addr::new(123, 123, 123, 123), 24).unwrap(),
            ),
            psk: String::new(),
            wg_server_ip: IpNetwork::V4(
                Ipv4Network::new(Ipv4Addr::new(123, 123, 123, 123), 24).unwrap(),
            ),
            webinterface_port: 80,
            firmware_version: "2.6.6".to_string(),
            last_state_change: None,
            device_type: None,
            mtu: None,
            last_charge_log_upload_hash: Vec::new(),
        };

        let owned_device = Charger {
            id: uuid::Uuid::new_v4(),
            uid: random_positive_charger_id(),
            ..unowned_device.clone()
        };
        let owner = AllowedUser {
            id: uuid::Uuid::new_v4(),
            user_id: uuid::Uuid::new_v4(),
            charger_id: owned_device.id,
            charger_uid: owned_device.uid,
            valid: true,
            name: None,
            note: None,
            added_at: None,
        };

        let mut conn = cleanup_test_connection(&["chargers", "allowed_users"]).await;
        diesel::insert_into(chargers)
            .values(vec![&owned_device, &unowned_device])
            .execute(&mut conn)
            .await
            .unwrap();
        diesel::insert_into(allowed_users)
            .values(&owner)
            .execute(&mut conn)
            .await
            .unwrap();

        clean_devices(&mut conn).await;

        let remaining_ids = chargers
            .select(id)
            .load::<uuid::Uuid>(&mut conn)
            .await
            .unwrap();
        assert_eq!(remaining_ids, [owned_device.id]);
    }
}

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

use actix_web::{get, web, HttpRequest, HttpResponse, Responder};

use crate::{error::Error, rate_limit::IPRateLimiter};

const SERVICE_AUTH_TOKEN_ENV: &str = "OPTIONAL_SERVICE_AUTH_TOKEN";

/// Return the pre-shared authorization token string configured via the
/// `OPTIONAL_SERVICE_AUTH_TOKEN` environment variable. Intended for service
/// integrations that need a long-lived charger authorization token without
/// going through the regular user login flow. The token is public, because
/// devices request it before they have any credentials.
#[utoipa::path(
    context_path = "/auth",
    responses(
        (status = 200, description = "Service token was returned", body = String),
        (status = 429, description = "Too many requests"),
        (status = 500, description = "OPTIONAL_SERVICE_AUTH_TOKEN env var is missing"),
    )
)]
#[get("/service_token")]
pub async fn service_token(
    rate_limiter: web::Data<IPRateLimiter>,
    req: HttpRequest,
) -> actix_web::Result<impl Responder> {
    rate_limiter.check(&req)?;

    let token = match std::env::var(SERVICE_AUTH_TOKEN_ENV) {
        Ok(value) if !value.is_empty() => value,
        Ok(_) | Err(_) => {
            log::error!("{SERVICE_AUTH_TOKEN_ENV} is not set; cannot serve service token");
            return Err(Error::InternalError.into());
        }
    };

    Ok(HttpResponse::Ok().body(token))
}

#[cfg(test)]
mod tests {
    use actix_web::{test, App};

    use super::service_token;
    use crate::tests::configure;

    static ENV_LOCK: futures_util::lock::Mutex<()> = futures_util::lock::Mutex::new(());

    #[actix_web::test]
    async fn test_returns_configured_token() {
        let expected = "my-secret-service-token";
        let _env = ENV_LOCK.lock().await;
        // SAFETY: this test sets a process-wide env var. `ENV_LOCK` keeps the
        // tests that touch it from observing each other's values; we accept
        // the documented unsafety of set_var/remove_var for this scope.
        unsafe {
            std::env::set_var("OPTIONAL_SERVICE_AUTH_TOKEN", expected);
        }

        let app = App::new().configure(configure).service(service_token);
        let app = test::init_service(app).await;

        let req = test::TestRequest::get()
            .uri("/service_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(
            resp.status().is_success(),
            "expected 2xx, got {}",
            resp.status()
        );

        let body = test::read_body(resp).await;
        assert_eq!(body, expected.as_bytes());

        unsafe {
            std::env::remove_var("OPTIONAL_SERVICE_AUTH_TOKEN");
        }
    }

    #[actix_web::test]
    async fn service_token_is_rate_limited() {
        let _env = ENV_LOCK.lock().await;
        let app = App::new().configure(configure).service(service_token);
        let app = test::init_service(app).await;

        for n in 0..6 {
            let req = test::TestRequest::get()
                .uri("/service_token")
                .insert_header(("X-Forwarded-For", "123.123.123.3"))
                .to_request();
            let status = test::call_service(&app, req).await.status();
            assert_eq!(status == 429, n == 5);
        }
    }

    #[actix_web::test]
    async fn test_missing_env_var_returns_500() {
        let _env = ENV_LOCK.lock().await;
        let app = App::new().configure(configure).service(service_token);
        let app = test::init_service(app).await;
        // Building the app loads the .env file.
        unsafe {
            std::env::remove_var("OPTIONAL_SERVICE_AUTH_TOKEN");
        }

        let req = test::TestRequest::get()
            .uri("/service_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 500);
    }

    #[actix_web::test]
    async fn test_empty_env_var_returns_500() {
        let _env = ENV_LOCK.lock().await;
        unsafe {
            std::env::set_var("OPTIONAL_SERVICE_AUTH_TOKEN", "");
        }

        let app = App::new().configure(configure).service(service_token);
        let app = test::init_service(app).await;

        let req = test::TestRequest::get()
            .uri("/service_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 500);

        unsafe {
            std::env::remove_var("OPTIONAL_SERVICE_AUTH_TOKEN");
        }
    }
}

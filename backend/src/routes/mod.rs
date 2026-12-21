/* esp32-remote-access
 * Copyright (C) 2025 Frederic Henrichs <frederic@tinkerforge.com>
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

pub mod auth;
pub mod charger;
pub mod check_expiration;
pub mod grouping;
pub mod management;
pub mod selfdestruct;
pub mod send_chargelog_to_user;
pub mod state;
pub mod user;
pub mod webinterface;

use actix_web::web::{self, scope};

use crate::{middleware::jwt::JwtMiddleware, models::session_scope::ACCOUNT_SCOPE, ws_udp_bridge};

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.configure(user::configure);
    cfg.configure(auth::configure);
    cfg.configure(charger::configure);
    cfg.configure(grouping::configure);

    cfg.service(management::management);
    cfg.service(send_chargelog_to_user::send_chargelog);
    cfg.service(selfdestruct::selfdestruct);
    cfg.service(check_expiration::check_expiration);

    #[cfg(debug_assertions)]
    cfg.service(state::state);

    cfg.service(scope(ACCOUNT_SCOPE).configure(configure_account));
    cfg.configure(configure_relay);
}

/// Routes that authenticate with the session of the account in the path.
fn configure_account(cfg: &mut web::ServiceConfig) {
    cfg.configure(user::configure);
    cfg.configure(charger::configure_authenticated);
    cfg.configure(grouping::configure);
    cfg.service(
        scope("/auth")
            .service(auth::jwt_refresh::account_jwt_refresh)
            .service(auth::end_session::end_session),
    );
    cfg.configure(configure_relay);
}

fn configure_relay(cfg: &mut web::ServiceConfig) {
    let scope = scope("")
        .wrap(JwtMiddleware)
        .service(ws_udp_bridge::start_ws)
        .service(webinterface::get_webinterface);
    cfg.service(scope);
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use actix_web::{cookie::Cookie, test, web, App};

    use crate::{
        routes::{
            auth::{
                jwt_refresh::{extract_token, RefreshResponse},
                login::{AccountSessionResponse, LoginSchema},
            },
            user::{me::UserInfo, tests::TestUser},
        },
        tests::{call_service, configure as configure_test_state},
    };

    /// The `/api/state` endpoint dumps the contents of the in-memory
    /// `BridgeState` and is therefore only intended for development and
    /// debugging. It must not be reachable in production (release) builds.
    ///
    /// `routes::configure` only registers the service when
    /// `debug_assertions` is enabled, so the endpoint exists in `cargo test`
    /// (debug) builds and is absent in `cargo test --release`
    /// (production-like) builds. This test asserts both halves of that
    /// contract so a regression that drops the `cfg` guard is caught no
    /// matter which profile CI exercises.
    #[actix_web::test]
    async fn state_endpoint_is_debug_only() {
        // Reuse the production route tree. In release builds the state
        // service is not registered, so a request to `/api/state` falls
        // through to the catch-all JWT-protected scope, which rejects it
        // with 401. Any 2xx answer therefore proves it was actually
        // exposed.
        let app = App::new()
            .service(web::scope("/api").configure(super::configure))
            .configure(configure_test_state);
        let app = test::init_service(app).await;

        let req = test::TestRequest::get().uri("/api/state").to_request();
        let resp = call_service(&app, req).await;

        if cfg!(debug_assertions) {
            assert!(
                resp.status().is_success(),
                "state endpoint must be exposed in debug builds, got {}",
                resp.status(),
            );
        } else {
            assert_ne!(
                resp.status().as_u16(),
                200,
                "state endpoint must not be exposed in production (release) builds",
            );
            assert_eq!(
                resp.status().as_u16(),
                401,
                "state endpoint must not be exposed in production (release) builds \
                 (request must fall through to the JWT-protected catch-all scope and \
                 be rejected as unauthorized, got {})",
                resp.status(),
            );
        }
    }

    macro_rules! account_login {
        ($app:expr, $user:expr) => {{
            let req = test::TestRequest::post()
                .uri("/api/auth/account_login")
                .insert_header(("X-Forwarded-For", "123.123.123.3"))
                .set_json(LoginSchema {
                    email: $user.mail.clone(),
                    login_key: $user.get_login_key().await,
                })
                .to_request();
            let resp = test::call_service($app, req).await;
            assert_eq!(resp.status(), 200);
            let cookies = session_cookies(&resp);
            let body: AccountSessionResponse = test::read_body_json(resp).await;
            assert_eq!(
                body.refresh_expires_at,
                refresh_expiration(&cookies["account_refresh_token"])
            );

            (body.id, cookies)
        }};
    }

    fn session_cookies(resp: &actix_web::dev::ServiceResponse) -> HashMap<String, Cookie<'static>> {
        resp.response()
            .cookies()
            .map(|cookie| (cookie.name().to_owned(), cookie.into_owned()))
            .collect()
    }

    fn refresh_expiration(cookie: &Cookie) -> i64 {
        let jwt_secret = std::env::var("JWT_SECRET").unwrap();
        extract_token(cookie.value().to_owned(), &jwt_secret)
            .unwrap()
            .1 as i64
    }

    #[actix_web::test]
    async fn account_sessions_are_bound_to_their_account_path() {
        let (mut first, _) = TestUser::random().await;
        let (second, _) = TestUser::random().await;
        let legacy_token = first.login().await.to_owned();
        let app = test::init_service(
            App::new()
                .service(web::scope("/api").configure(super::configure))
                .configure(configure_test_state),
        )
        .await;

        let (first_id, cookies) = account_login!(&app, first);
        let (second_id, _) = account_login!(&app, second);
        assert_ne!(first_id, second_id);
        let first_path = format!("/api/accounts/{first_id}");
        for cookie in cookies.values() {
            assert_eq!(cookie.path(), Some(first_path.as_str()));
        }
        let access_token = cookies["account_access_token"].value().to_owned();
        let refresh_token = cookies["account_refresh_token"].value().to_owned();

        let me = |account_id: &str, cookie: Cookie<'static>| {
            test::TestRequest::get()
                .uri(&format!("/api/accounts/{account_id}/user/me"))
                .cookie(cookie)
                .to_request()
        };

        let resp = call_service(
            &app,
            me(
                &first_id,
                Cookie::new("account_access_token", access_token.clone()),
            ),
        )
        .await;
        assert_eq!(resp.status(), 200);
        let info: UserInfo = test::read_body_json(resp).await;
        assert_eq!(info.email, first.mail);

        let resp = call_service(
            &app,
            me(
                &second_id,
                Cookie::new("account_access_token", access_token.clone()),
            ),
        )
        .await;
        assert_eq!(resp.status(), 401);

        let resp = call_service(
            &app,
            me(&first_id, Cookie::new("access_token", legacy_token)),
        )
        .await;
        assert_eq!(resp.status(), 401);

        let refresh = |account_id: &str, token: &str| {
            test::TestRequest::get()
                .uri(&format!("/api/accounts/{account_id}/auth/jwt_refresh"))
                .cookie(Cookie::new("account_refresh_token", token.to_owned()))
                .to_request()
        };

        // A session presented for another account is rejected without being consumed.
        let resp = call_service(&app, refresh(&second_id, &refresh_token)).await;
        assert_eq!(resp.status(), 401);

        let resp = call_service(&app, refresh(&first_id, &refresh_token)).await;
        assert_eq!(resp.status(), 200);
        let cookies = session_cookies(&resp);
        for name in ["account_access_token", "account_refresh_token"] {
            assert_eq!(cookies[name].path(), Some(first_path.as_str()));
        }
        let body: RefreshResponse = test::read_body_json(resp).await;
        assert_eq!(
            body.refresh_expires_at,
            refresh_expiration(&cookies["account_refresh_token"])
        );
        let access_token = cookies["account_access_token"].value().to_owned();
        let refresh_token = cookies["account_refresh_token"].value().to_owned();

        let req = test::TestRequest::get()
            .uri(&format!(
                "/api/accounts/{first_id}/user/logout?logout_all=false"
            ))
            .cookie(Cookie::new("account_access_token", access_token))
            .cookie(Cookie::new("account_refresh_token", refresh_token.clone()))
            .to_request();
        let resp = call_service(&app, req).await;
        assert_eq!(resp.status(), 200);
        let cookies = session_cookies(&resp);
        for name in ["account_access_token", "account_refresh_token"] {
            assert_eq!(cookies[name].value(), "");
            assert_eq!(cookies[name].path(), Some(first_path.as_str()));
        }

        let resp = call_service(&app, refresh(&first_id, &refresh_token)).await;
        assert_eq!(resp.status(), 401);
    }
}

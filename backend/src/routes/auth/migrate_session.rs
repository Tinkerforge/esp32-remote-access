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

use actix_web::{post, HttpRequest, HttpResponse};

use crate::{
    models::session_scope::{response_with_cookies, SessionScope},
    routes::auth::{
        jwt_refresh::{clear_session, rotate_session},
        login::AccountSessionResponse,
    },
};

// TODO: Remove after 2027-03-21. Only sessions created by frontends from before multi-account support are migrated.
/// Exchange a site-wide session for a session scoped to `/accounts/{id}`.
/// The site-wide session is consumed and its cookies are removed.
#[utoipa::path(
    context_path = "/auth",
    responses(
        (status = 200, description = "Session was migrated", body = AccountSessionResponse),
        (status = 401, description = "The refresh token was invalid", body = String)
    ),
    security(
        ("refresh" = [])
    )
)]
#[post("/migrate_session")]
pub async fn migrate_session(req: HttpRequest) -> actix_web::Result<HttpResponse> {
    let (user_id, session) =
        match rotate_session(&req, SessionScope::Legacy, SessionScope::Account).await {
            Ok(v) => v,
            Err(err) => return clear_session(err, SessionScope::Legacy),
        };

    Ok(response_with_cookies(
        session
            .cookies
            .into_iter()
            .chain(SessionScope::Legacy.removal_cookies()),
    )
    .json(AccountSessionResponse {
        id: user_id.to_string(),
        refresh_expires_at: session.refresh_expires_at,
    }))
}

#[cfg(test)]
mod tests {
    use actix_web::{cookie::Cookie, test, App};

    use super::*;
    use crate::{
        routes::{
            auth::jwt_refresh::extract_token,
            user::tests::{get_test_uuid, TestUser},
        },
        tests::configure,
    };

    #[actix_web::test]
    async fn migrates_legacy_session_to_account_session() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let legacy_refresh_token = user.get_refresh_token().to_owned();
        let uid = get_test_uuid(&mail).await.unwrap();

        let app =
            test::init_service(App::new().configure(configure).service(migrate_session)).await;

        let req = test::TestRequest::post()
            .uri("/migrate_session")
            .cookie(Cookie::new("refresh_token", legacy_refresh_token.clone()))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);

        let cookies: Vec<_> = resp.response().cookies().map(|c| c.into_owned()).collect();
        let account_path = format!("/api/accounts/{uid}");
        for name in ["account_access_token", "account_refresh_token"] {
            let cookie = cookies.iter().find(|c| c.name() == name).unwrap();
            assert!(!cookie.value().is_empty());
            assert_eq!(cookie.path(), Some(account_path.as_str()));
        }
        for name in ["access_token", "refresh_token"] {
            let cookie = cookies.iter().find(|c| c.name() == name).unwrap();
            assert!(cookie.value().is_empty());
            assert_eq!(cookie.path(), Some("/"));
        }

        let body: AccountSessionResponse = test::read_body_json(resp).await;
        assert_eq!(body.id, uid.to_string());
        let refresh_cookie = cookies
            .iter()
            .find(|c| c.name() == "account_refresh_token")
            .unwrap();
        let jwt_secret = std::env::var("JWT_SECRET").unwrap();
        let (_, exp) = extract_token(refresh_cookie.value().to_owned(), &jwt_secret).unwrap();
        assert_eq!(body.refresh_expires_at, exp as i64);

        // The legacy session can not be used again.
        let req = test::TestRequest::post()
            .uri("/migrate_session")
            .cookie(Cookie::new("refresh_token", legacy_refresh_token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 401);
    }

    #[actix_web::test]
    async fn rejects_missing_session() {
        let app =
            test::init_service(App::new().configure(configure).service(migrate_session)).await;

        let req = test::TestRequest::post()
            .uri("/migrate_session")
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 401);
    }
}

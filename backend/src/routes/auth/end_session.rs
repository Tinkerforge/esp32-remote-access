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

use actix_web::{post, web, HttpRequest, HttpResponse};
use diesel::{ExpressionMethods, QueryDsl};
use diesel_async::RunQueryDsl as _;

use crate::{
    error::Error,
    middleware::get_token,
    models::session_scope::{response_with_cookies, SessionScope},
    routes::auth::jwt_refresh::extract_token,
    utils::get_connection,
    AppState,
};

/// End the refresh session of this browser and remove its cookies.
/// Only the refresh cookie is used, so a session with an expired access token
/// can be ended without issuing a new one. Unknown, invalid or expired refresh
/// tokens have no session left to end and also succeed.
#[utoipa::path(
    context_path = "/auth",
    responses(
        (status = 200, description = "The session was ended"),
        (status = 500, description = "The session could not be ended", body = String)
    ),
    security(
        ("refresh" = [])
    )
)]
#[post("/end_session")]
pub async fn end_session(
    req: HttpRequest,
    state: web::Data<AppState>,
) -> actix_web::Result<HttpResponse> {
    let scope = SessionScope::from_request(&req)?;
    let token_id = get_token(&req, scope.refresh_cookie_name())
        .and_then(|token| extract_token(token, &state.jwt_secret).ok())
        .map(|(token_id, _)| token_id);

    if let Some(token_id) = token_id {
        use db_connector::schema::refresh_tokens::dsl::*;

        let mut conn = get_connection(&state).await?;
        let deleted = match scope {
            SessionScope::Account(account_id) => {
                diesel::delete(refresh_tokens.find(token_id).filter(user_id.eq(account_id)))
                    .execute(&mut conn)
                    .await
            }
            SessionScope::Legacy => {
                diesel::delete(refresh_tokens.find(token_id))
                    .execute(&mut conn)
                    .await
            }
        };
        if deleted.is_err() {
            return Err(Error::InternalError.into());
        }
    }

    Ok(response_with_cookies(scope.removal_cookies()).finish())
}

#[cfg(test)]
mod tests {
    use actix_web::{cookie::Cookie, test, web, App};

    use super::*;
    use crate::{
        models::session_scope::ACCOUNT_SCOPE,
        routes::{
            auth::jwt_refresh::account_jwt_refresh,
            user::tests::{get_test_uuid, TestUser},
        },
        tests::configure,
    };

    macro_rules! app {
        () => {
            test::init_service(
                App::new().configure(configure).service(
                    web::scope(ACCOUNT_SCOPE)
                        .service(end_session)
                        .service(account_jwt_refresh),
                ),
            )
            .await
        };
    }

    fn end_session_request(account_id: uuid::Uuid, token: Option<&str>) -> test::TestRequest {
        let req = test::TestRequest::post().uri(&format!("/accounts/{account_id}/end_session"));
        match token {
            Some(token) => req.cookie(Cookie::new("account_refresh_token", token.to_owned())),
            None => req,
        }
    }

    fn refresh_request(account_id: uuid::Uuid, token: &str) -> test::TestRequest {
        test::TestRequest::get()
            .uri(&format!("/accounts/{account_id}/jwt_refresh"))
            .cookie(Cookie::new("account_refresh_token", token.to_owned()))
    }

    #[actix_web::test]
    async fn ends_session_without_access_token() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let refresh_token = user.get_refresh_token().to_owned();
        let account_id = get_test_uuid(&mail).await.unwrap();
        let app = app!();

        let resp = test::call_service(
            &app,
            end_session_request(account_id, Some(&refresh_token)).to_request(),
        )
        .await;
        assert_eq!(resp.status(), 200);
        let account_path = format!("/api/accounts/{account_id}");
        let cookies: Vec<_> = resp.response().cookies().map(|c| c.into_owned()).collect();
        for name in ["account_access_token", "account_refresh_token"] {
            let cookie = cookies.iter().find(|c| c.name() == name).unwrap();
            assert!(cookie.value().is_empty());
            assert_eq!(cookie.path(), Some(account_path.as_str()));
        }

        let resp = test::call_service(
            &app,
            refresh_request(account_id, &refresh_token).to_request(),
        )
        .await;
        assert_eq!(resp.status(), 401);
    }

    #[actix_web::test]
    async fn keeps_session_of_another_account() {
        let (mut user, mail) = TestUser::random().await;
        let (_other, other_mail) = TestUser::random().await;
        user.login().await;
        let refresh_token = user.get_refresh_token().to_owned();
        let account_id = get_test_uuid(&mail).await.unwrap();
        let other_id = get_test_uuid(&other_mail).await.unwrap();
        let app = app!();

        let resp = test::call_service(
            &app,
            end_session_request(other_id, Some(&refresh_token)).to_request(),
        )
        .await;
        assert_eq!(resp.status(), 200);

        let resp = test::call_service(
            &app,
            refresh_request(account_id, &refresh_token).to_request(),
        )
        .await;
        assert_eq!(resp.status(), 200);
    }

    #[actix_web::test]
    async fn succeeds_without_session() {
        let app = app!();

        let resp = test::call_service(
            &app,
            end_session_request(uuid::Uuid::new_v4(), None).to_request(),
        )
        .await;
        assert_eq!(resp.status(), 200);

        let resp = test::call_service(
            &app,
            end_session_request(uuid::Uuid::new_v4(), Some("invalid")).to_request(),
        )
        .await;
        assert_eq!(resp.status(), 200);
    }
}

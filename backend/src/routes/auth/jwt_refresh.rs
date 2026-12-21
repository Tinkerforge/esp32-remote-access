use std::str::FromStr;

use actix_web::{
    error::ErrorUnauthorized,
    get,
    http::header::{HeaderValue, SET_COOKIE},
    web, HttpRequest, HttpResponse,
};
use chrono::Utc;
use db_connector::models::refresh_tokens::RefreshToken;
use diesel::{result::Error::NotFound, QueryDsl};
use diesel_async::RunQueryDsl as _;
use jsonwebtoken::{decode, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    error::Error,
    middleware::get_token,
    models::{
        session_scope::{response_with_cookies, SessionScope},
        token_claims::TokenClaims,
    },
    routes::auth::login::{create_session_cookies, SessionCheck, SessionCookies},
    utils::get_connection,
    AppState,
};

pub fn extract_token(token: String, jwt_secret: &str) -> actix_web::Result<(uuid::Uuid, usize)> {
    let claims = match decode::<TokenClaims>(
        &token,
        &DecodingKey::from_secret(jwt_secret.as_bytes()),
        &Validation::default(),
    ) {
        Ok(claims) => claims.claims,
        Err(_err) => {
            return Err(ErrorUnauthorized("Invalid jwt token"));
        }
    };

    let session_id = match uuid::Uuid::from_str(&claims.sub) {
        Ok(id) => id,
        Err(_err) => return Err(ErrorUnauthorized("Invalid session id")),
    };

    Ok((session_id, claims.exp))
}

/// Validate the refresh token of `scope`. Returns the token id and its user.
/// The token is consumed by `create_session_cookies` with `SessionCheck::Rotate`.
pub(crate) async fn validate_token(
    req: &HttpRequest,
    scope: SessionScope,
) -> actix_web::Result<(uuid::Uuid, uuid::Uuid)> {
    let token = match get_token(req, scope.refresh_cookie_name()) {
        Some(token) => token,
        None => return Err(ErrorUnauthorized("Refresh-Token is missing")),
    };

    let state = req.app_data::<web::Data<AppState>>().unwrap();

    let (token_id, exp) = extract_token(token, &state.jwt_secret)?;

    // Check expiration BEFORE doing any database operations
    if exp < Utc::now().timestamp() as usize {
        return Err(ErrorUnauthorized("Session expired"));
    }

    let refresh_token: RefreshToken = {
        let mut conn = get_connection(state).await?;
        use db_connector::schema::refresh_tokens::dsl::*;

        match refresh_tokens.find(&token_id).get_result(&mut conn).await {
            Ok(session) => session,
            Err(NotFound) => return Err(Error::SessionDoesNotExist.into()),
            Err(_err) => return Err(Error::InternalError.into()),
        }
    };

    if !scope.permits(refresh_token.user_id) {
        return Err(ErrorUnauthorized("Session belongs to another account"));
    }

    Ok((token_id, refresh_token.user_id))
}

/// Consume the refresh token of `scope` and issue a new session in `new_scope`.
pub(crate) async fn rotate_session(
    req: &HttpRequest,
    scope: SessionScope,
    new_scope: impl FnOnce(uuid::Uuid) -> SessionScope,
) -> actix_web::Result<(uuid::Uuid, SessionCookies)> {
    let state = req.app_data::<web::Data<AppState>>().unwrap();
    let (token_id, user_id) = validate_token(req, scope).await?;
    let session = create_session_cookies(
        state,
        user_id,
        new_scope(user_id),
        SessionCheck::Rotate(token_id),
    )
    .await?;
    Ok((user_id, session))
}

pub async fn delete_refresh_token(
    token_id: uuid::Uuid,
    state: &web::Data<AppState>,
) -> actix_web::Result<()> {
    let mut conn = get_connection(state).await?;

    use db_connector::schema::refresh_tokens::dsl::*;

    match diesel::delete(refresh_tokens.find(token_id))
        .execute(&mut conn)
        .await
    {
        Ok(_) => {}
        Err(_err) => return Err(Error::InternalError.into()),
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Debug, ToSchema)]
pub struct RefreshResponse {
    /// Unix timestamp in seconds after which the new refresh session can no longer be used.
    pub refresh_expires_at: i64,
}

// TODO: Remove after 2027-03-21. Only frontends from before multi-account support use this route.
/// Rotate a site-wide session using its refresh token.
#[utoipa::path(
    context_path = "/auth",
    responses(
        (status = 200, description = "New site-wide session cookies with an empty response body"),
        (status = 401, description = "The refresh token was invalid", body = String)
    ),
    security(
        ("refresh" = [])
    )
)]
#[get("/jwt_refresh")]
pub async fn jwt_refresh(req: HttpRequest) -> actix_web::Result<HttpResponse> {
    refresh_session(req).await
}

/// Rotate the refresh session of the account in the path.
#[utoipa::path(
    context_path = "/accounts/{account_id}/auth",
    params(
        ("account_id" = String, Path, format = "uuid", description = "Account UUID")
    ),
    responses(
        (status = 200, description = "New account session cookies and refresh expiration", body = RefreshResponse),
        (status = 401, description = "The refresh token was invalid", body = String)
    ),
    security(
        ("refresh" = [])
    )
)]
#[get("/jwt_refresh")]
pub async fn account_jwt_refresh(req: HttpRequest) -> actix_web::Result<HttpResponse> {
    refresh_session(req).await
}

async fn refresh_session(req: HttpRequest) -> actix_web::Result<HttpResponse> {
    let scope = SessionScope::from_request(&req)?;
    let session = match rotate_session(&req, scope, |_| scope).await {
        Ok((_, session)) => session,
        Err(err) => {
            log::error!("JWT-Refresh failed: {err}");
            return clear_session(err, scope);
        }
    };

    let mut response = response_with_cookies(session.cookies);
    Ok(match scope {
        // TODO: Remove after 2027-03-21 together with the site-wide jwt_refresh route.
        SessionScope::Legacy => response.body(""),
        SessionScope::Account(_) => response.json(RefreshResponse {
            refresh_expires_at: session.refresh_expires_at,
        }),
    })
}

/// Turn `err` into a response that also removes the session cookies of `scope`.
/// Server errors keep the cookies, so the session can be refreshed again once the error is resolved.
pub(crate) fn clear_session(
    err: actix_web::Error,
    scope: SessionScope,
) -> actix_web::Result<HttpResponse> {
    let mut response = err.error_response();
    if response.status().is_server_error() {
        return Ok(response);
    }
    for cookie in scope.removal_cookies() {
        response
            .headers_mut()
            .append(SET_COOKIE, HeaderValue::from_str(&cookie)?);
    }

    Ok(response)
}

#[cfg(test)]
mod tests {
    use actix_web::{
        cookie::Cookie,
        test::{self, TestRequest},
        App,
    };
    use chrono::{Duration, Utc};
    use jsonwebtoken::{decode, encode, Validation};
    use rand::{distr::Alphanumeric, RngExt};

    use crate::{
        models::token_claims::TokenClaims, routes::user::tests::TestUser, tests::configure,
    };

    use super::*;

    #[actix_web::test]
    async fn request_new_token() {
        let app = App::new().configure(configure).service(jwt_refresh);
        let app = test::init_service(app).await;

        let (mut user, _) = TestUser::random().await;
        user.login().await;
        let token = user.get_refresh_token();

        let req = TestRequest::get()
            .uri("/jwt_refresh")
            .cookie(Cookie::new("refresh_token", token))
            .to_request();

        let resp = test::call_service(&app, req).await;
        println!("{:?}", resp.response().body());
        assert_eq!(resp.status(), 200);

        let cookies = resp.response().cookies();
        let mut bitmap = 0;
        for cookie in cookies {
            if cookie.name() == "access_token" {
                bitmap |= 1;
            }
            if cookie.name() == "refresh_token" {
                bitmap |= 2;
            }
        }
        assert_eq!(bitmap, 3);

        // Older clients expect the empty body of the site-wide session.
        assert!(test::read_body(resp).await.is_empty());
    }

    #[actix_web::test]
    async fn no_refresh_token() {
        let app = App::new().configure(configure).service(jwt_refresh);
        let app = test::init_service(app).await;

        let (mut user, _) = TestUser::random().await;
        user.login().await;

        let req = TestRequest::get().uri("/jwt_refresh").to_request();

        let resp = test::call_service(&app, req).await;
        println!("{:?}", resp.response().body());
        assert_eq!(resp.status(), 401);
    }

    #[actix_web::test]
    async fn garbage_token() {
        let (mut user, _) = TestUser::random().await;
        user.login().await;

        let app = App::new().configure(configure).service(jwt_refresh);
        let app = test::init_service(app).await;

        let token: String = rand::rng()
            .sample_iter(&Alphanumeric)
            .take(1024)
            .map(char::from)
            .collect();

        let req = test::TestRequest::get()
            .uri("/jwt_refresh")
            .cookie(Cookie::new("refresh_token", token))
            .to_request();

        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 401);
    }

    #[actix_web::test]
    async fn fake_token() {
        let (mut user, _) = TestUser::random().await;
        user.login().await;

        let app = App::new().configure(configure).service(jwt_refresh);
        let app = test::init_service(app).await;

        let id = uuid::Uuid::new_v4();
        let now = Utc::now();
        let iat = now.timestamp() as usize;
        let exp = (now + Duration::minutes(60)).timestamp() as usize;
        let claims = TokenClaims {
            iat,
            exp,
            sub: id.to_string(),
        };

        let jwt_secret: String = rand::rng()
            .sample_iter(&Alphanumeric)
            .take(1024)
            .map(char::from)
            .collect();

        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(jwt_secret.as_ref()),
        )
        .unwrap();

        let req = test::TestRequest::get()
            .uri("/jwt_refresh")
            .cookie(Cookie::new("refresh_token", token))
            .to_request();

        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 401);
    }

    #[actix_web::test]
    async fn expired_session() {
        let (mut user, _) = TestUser::random().await;
        user.login().await;
        let token = user.get_refresh_token();
        let claims = decode::<TokenClaims>(
            token,
            &jsonwebtoken::DecodingKey::from_secret(
                std::env::var("JWT_SECRET").unwrap().as_bytes(),
            ),
            &Validation::default(),
        )
        .unwrap();

        let now = Utc::now();
        let iat = (now.timestamp() as usize) - 120;
        let exp = ((now + Duration::minutes(1)).timestamp() as usize) - 120;
        let claims = TokenClaims {
            iat,
            exp,
            sub: claims.claims.sub,
        };

        let token = encode(
            &jsonwebtoken::Header::default(),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(
                std::env::var("JWT_SECRET").unwrap().as_bytes(),
            ),
        )
        .unwrap();

        let app = App::new().configure(configure).service(jwt_refresh);
        let app = test::init_service(app).await;

        let req = TestRequest::get()
            .uri("/jwt_refresh")
            .cookie(Cookie::new("refresh_token", token))
            .to_request();

        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 401);
    }

    #[actix_web::test]
    async fn concurrent_refreshes_consume_token_once() {
        let app = App::new().configure(configure).service(jwt_refresh);
        let app = test::init_service(app).await;

        let (mut user, _) = TestUser::random().await;
        user.login().await;
        let token = user.get_refresh_token().to_owned();

        let responses = futures_util::future::join_all((0..5).map(|_| {
            let req = TestRequest::get()
                .uri("/jwt_refresh")
                .cookie(Cookie::new("refresh_token", token.clone()))
                .to_request();
            test::call_service(&app, req)
        }))
        .await;
        let succeeded = responses
            .iter()
            .filter(|resp| resp.status().is_success())
            .count();
        assert_eq!(succeeded, 1);
    }

    #[test]
    fn clear_session_keeps_cookies_on_server_errors() {
        let scope = SessionScope::Account(uuid::Uuid::new_v4());

        let response = clear_session(ErrorUnauthorized("Session expired"), scope).unwrap();
        assert_eq!(response.status(), 401);
        assert_eq!(response.headers().get_all(SET_COOKIE).count(), 2);

        let response = clear_session(Error::InternalError.into(), scope).unwrap();
        assert_eq!(response.status(), 500);
        assert_eq!(response.headers().get_all(SET_COOKIE).count(), 0);
    }
}

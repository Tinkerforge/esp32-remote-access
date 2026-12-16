use std::str::FromStr;

use actix_web::{
    error::ErrorUnauthorized,
    get,
    http::header::{HeaderValue, SET_COOKIE},
    web, HttpRequest, HttpResponse, Responder,
};
use chrono::Utc;
use db_connector::models::{refresh_tokens::RefreshToken, users::User};
use diesel::{result::Error::NotFound, QueryDsl};
use diesel_async::RunQueryDsl as _;
use jsonwebtoken::{decode, DecodingKey, Validation};

use crate::{
    error::Error,
    middleware::get_token,
    models::{
        session_scope::{response_with_cookies, SessionScope},
        token_claims::TokenClaims,
    },
    routes::auth::login::create_session_cookies,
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

/// Validate the refresh token of `scope` and consume it.
pub(crate) async fn validate_token(
    req: &HttpRequest,
    scope: SessionScope,
) -> actix_web::Result<User> {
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

    // Only delete the token after we've confirmed it exists and is valid.
    // `delete_refresh_token` acquires its own connection internally, so we
    // explicitly drop the lookup connection above before crossing this
    // await boundary.
    delete_refresh_token(token_id, state).await?;

    let mut conn = get_connection(state).await?;
    use db_connector::schema::users::dsl::*;

    let user: User = match users
        .find(refresh_token.user_id)
        .get_result(&mut conn)
        .await
    {
        Ok(user) => user,
        Err(NotFound) => return Err(Error::UserDoesNotExist.into()),
        Err(_err) => return Err(Error::InternalError.into()),
    };

    Ok(user)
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

/// Refresh the jwt-token. A valid refresh-token is needed.
#[utoipa::path(
    context_path = "/auth",
    responses(
        (status = 200),
        (status = 401, description = "The refresh token was invalid", body = String)
    ),
    security(
        ("refresh" = [])
    )
)]
#[get("/jwt_refresh")]
pub async fn jwt_refresh(
    req: HttpRequest,
    state: web::Data<AppState>,
) -> actix_web::Result<impl Responder> {
    let scope = SessionScope::from_request(&req)?;
    let user = match validate_token(&req, scope).await {
        Ok(u) => u,
        Err(err) => {
            log::error!("JWT-Refresh failed: {err}");
            return clear_session(err, scope);
        }
    };

    let cookies = create_session_cookies(&state, user.id, scope).await?;

    Ok(response_with_cookies(cookies).body(""))
}

/// Turn `err` into a response that also removes the session cookies of `scope`.
pub(crate) fn clear_session(
    err: actix_web::Error,
    scope: SessionScope,
) -> actix_web::Result<HttpResponse> {
    let mut response = err.error_response();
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

    use super::jwt_refresh;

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
}

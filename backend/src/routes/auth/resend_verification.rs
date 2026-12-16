use actix_web::{post, web, HttpRequest, HttpResponse, Responder};
use askama::Template;
use chrono::Days;
use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
use diesel_async::{AsyncConnection, RunQueryDsl as _};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    branding, error::Error, rate_limit::LoginRateLimiter,
    routes::auth::VERIFICATION_EXPIRATION_DAYS, utils::get_connection, AppState,
};

use db_connector::models::{users::User, verification::Verification};

#[derive(Template)]
#[template(path = "email_verification_en.html")]
pub struct VerifyEmailENTemplate<'a> {
    pub name: &'a str,
    pub link: &'a str,
    pub brand: branding::Brand,
}

#[derive(Template)]
#[template(path = "email_verification_de.html")]
pub struct VerifyEmailDETemplate<'a> {
    pub name: &'a str,
    pub link: &'a str,
    pub brand: branding::Brand,
}

#[derive(Deserialize, ToSchema, Serialize)]
pub struct ResendSchema {
    pub email: String,
}

#[allow(unused)]
fn send_verification_mail(
    name: String,
    id: Verification,
    email: String,
    state: web::Data<AppState>,
    lang: String,
) -> Result<(), actix_web::Error> {
    let link = format!("{}/api/auth/verify?id={}", state.frontend_url, id.id);

    let (body, subject) = match lang.as_str() {
        "de" | "de-DE" => {
            let template = VerifyEmailDETemplate {
                name: &name,
                link: &link,
                brand: state.brand,
            };
            match template.render() {
                Ok(body) => (body, "Email verifizieren"),
                Err(e) => {
                    log::error!("Failed to render German verification email template for user '{name}': {e}");
                    return Err(Error::InternalError.into());
                }
            }
        }
        _ => {
            let template = VerifyEmailENTemplate {
                name: &name,
                link: &link,
                brand: state.brand,
            };
            match template.render() {
                Ok(body) => (body, "Verify email"),
                Err(e) => {
                    log::error!("Failed to render English verification email template for user '{name}': {e}");
                    return Err(Error::InternalError.into());
                }
            }
        }
    };

    crate::utils::send_email(&email, subject, body, &state);
    Ok(())
}

/// Resend a verification email if user exists and not verified yet.
#[utoipa::path(
    context_path = "/auth",
    responses(
        (status = 200, description = "Verification email resent (or already verified but hidden)."),
        (status = 400, description = "User not found"),
        (status = 429, description = "Rate limit exceeded")
    )
)]
#[post("/resend_verification")]
pub async fn resend_verification(
    state: web::Data<AppState>,
    data: web::Json<ResendSchema>,
    rate_limiter: web::Data<LoginRateLimiter>,
    req: HttpRequest,
    #[cfg(not(test))] lang: crate::models::lang::Lang,
) -> actix_web::Result<impl Responder> {
    use db_connector::schema::users::dsl as u_dsl;

    rate_limiter.check(data.email.to_lowercase(), &req)?;

    let user_email = data.email.to_lowercase();

    let exp = chrono::Utc::now()
        .checked_add_days(Days::new(VERIFICATION_EXPIRATION_DAYS))
        .ok_or(Error::InternalError)?;

    // Lock the user so concurrent resends, verification and cleanup see exactly
    // one current token.
    let mut conn = get_connection(&state).await?;
    let resent = conn
        .transaction::<_, Error, _>(async |conn| {
            use db_connector::schema::verification::dsl::*;

            let db_user: User = u_dsl::users
                .filter(u_dsl::email.eq(&user_email))
                .select(User::as_select())
                .for_update()
                .get_result(conn)
                .await
                .map_err(|err| match err {
                    diesel::result::Error::NotFound => Error::UserDoesNotExist,
                    err => err.into(),
                })?;
            if db_user.email_verified {
                return Ok(None);
            }

            let verify = Verification {
                id: uuid::Uuid::new_v4(),
                user: db_user.id,
                expiration: exp.naive_utc(),
            };
            diesel::delete(verification.filter(user.eq(db_user.id)))
                .execute(conn)
                .await?;
            diesel::insert_into(verification)
                .values(&verify)
                .execute(conn)
                .await?;
            Ok(Some((db_user, verify)))
        })
        .await?;
    drop(conn);

    // silently return success for verified accounts
    #[allow(unused)]
    let Some((db_user, verify)) = resent
    else {
        return Ok(HttpResponse::Ok());
    };

    #[cfg(not(test))]
    {
        let user_name = db_user.name.clone();
        let lang: String = lang.into();
        let state_cpy = state.clone();
        let email_cpy = data.email.clone();
        drop(tokio::task::spawn_blocking(move || {
            if let Err(e) = send_verification_mail(user_name, verify, email_cpy, state_cpy, lang) {
                log::error!("Failed to resend verification mail: {e:?}");
            }
        }));
    }
    #[cfg(test)]
    let _ = verify;

    Ok(HttpResponse::Ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routes::auth::register::tests::{create_user, delete_user};
    use crate::routes::auth::verify::tests::fast_verify;
    use crate::tests::configure;
    use actix_web::{test, App};
    use diesel_async::SimpleAsyncConnection;

    #[actix_web::test]
    async fn test_resend_after_verification_expired() {
        use crate::routes::check_expiration::{
            check_expiration, CheckExpirationRequest, TokenType,
        };
        use db_connector::schema::verification::dsl::*;

        let mail = "resend_expired@test.invalid";
        create_user(mail).await;
        crate::defer_async!(delete_user(mail));

        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let uid = crate::routes::user::tests::get_test_uuid(mail)
            .await
            .unwrap();
        let expired: Verification = diesel::update(verification.filter(user.eq(uid)))
            .set(expiration.eq(chrono::Utc::now().naive_utc() - chrono::TimeDelta::days(1)))
            .get_result(&mut conn)
            .await
            .unwrap();

        // Cleanup runs on temporary copies so it cannot affect parallel tests.
        let mut cleanup_conn =
            crate::tests::cleanup_test_connection(&["users", "verification"]).await;
        cleanup_conn
            .batch_execute(&format!(
                "INSERT INTO pg_temp.users SELECT * FROM public.users WHERE id = '{uid}';
                 INSERT INTO pg_temp.verification SELECT * FROM public.verification WHERE id = '{}';",
                expired.id
            ))
            .await
            .unwrap();
        crate::clean_verification_tokens(&mut cleanup_conn).await;
        assert!(verification
            .find(expired.id)
            .first::<Verification>(&mut cleanup_conn)
            .await
            .is_ok());
        assert!(db_connector::schema::users::table
            .find(uid)
            .select(User::as_select())
            .first(&mut cleanup_conn)
            .await
            .is_ok());

        let app = test::init_service(
            App::new()
                .configure(configure)
                .service(resend_verification)
                .service(crate::routes::auth::verify::verify)
                .service(check_expiration),
        )
        .await;

        let req = test::TestRequest::post()
            .uri("/check_expiration")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .set_json(CheckExpirationRequest {
                token_type: TokenType::Verification,
                token: expired.id.to_string(),
            })
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());
        assert!(!test::read_body_json::<bool, _>(resp).await);

        let req = test::TestRequest::get()
            .uri(&format!("/verify?id={}", expired.id))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), actix_web::http::StatusCode::BAD_REQUEST);
        assert!(
            !crate::routes::user::me::tests::get_test_user(mail)
                .await
                .email_verified
        );

        let req = test::TestRequest::post()
            .uri("/resend_verification")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .set_json(ResendSchema {
                email: mail.to_string(),
            })
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        let renewed = verification
            .filter(user.eq(uid))
            .get_result::<Verification>(&mut conn)
            .await
            .unwrap();
        assert_ne!(renewed.id, expired.id);
        assert!(renewed.expiration > chrono::Utc::now().naive_utc());
        assert!(
            renewed.expiration
                <= chrono::Utc::now().naive_utc()
                    + chrono::TimeDelta::days(VERIFICATION_EXPIRATION_DAYS as i64)
        );

        let req = test::TestRequest::get()
            .uri(&format!("/verify?id={}", renewed.id))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_redirection());
        assert!(
            crate::routes::user::me::tests::get_test_user(mail)
                .await
                .email_verified
        );
    }

    #[actix_web::test]
    async fn test_resend_unverified() {
        let mail = "resend_unverified@test.invalid";
        create_user(mail).await;
        let app = App::new().configure(configure).service(resend_verification);
        let app = test::init_service(app).await;
        let req = test::TestRequest::post()
            .uri("/resend_verification")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .set_json(&ResendSchema {
                email: mail.to_string(),
            })
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());
        delete_user(mail).await;
    }

    #[actix_web::test]
    async fn test_resend_verified() {
        let mail = "resend_verified@test.invalid";
        create_user(mail).await;
        fast_verify(mail).await;
        let app = App::new().configure(configure).service(resend_verification);
        let app = test::init_service(app).await;
        let req = test::TestRequest::post()
            .uri("/resend_verification")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .set_json(&ResendSchema {
                email: mail.to_string(),
            })
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());
        delete_user(mail).await;
    }

    #[actix_web::test]
    async fn test_resend_missing() {
        let mail = "resend_missing@test.invalid";
        let app = App::new().configure(configure).service(resend_verification);
        let app = test::init_service(app).await;
        let req = test::TestRequest::post()
            .uri("/resend_verification")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .set_json(&ResendSchema {
                email: mail.to_string(),
            })
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status().as_u16(), 400); // mapped from UserDoesNotExist
    }

    #[actix_web::test]
    async fn test_resend_verification_rate_limited() {
        let mail = "resend_rate_limit@test.invalid";
        create_user(mail).await;
        let app = App::new().configure(configure).service(resend_verification);
        let app = test::init_service(app).await;

        let ip = "10.98.98.1";

        // Exhaust the rate limit burst (5 in test mode)
        for _ in 0..5 {
            let req = test::TestRequest::post()
                .uri("/resend_verification")
                .insert_header(("X-Forwarded-For", ip))
                .set_json(&ResendSchema {
                    email: mail.to_string(),
                })
                .to_request();
            let resp = test::call_service(&app, req).await;
            assert!(resp.status().is_success());
        }

        // Next request with same email+IP should be rate limited
        let req = test::TestRequest::post()
            .uri("/resend_verification")
            .insert_header(("X-Forwarded-For", ip))
            .set_json(&ResendSchema {
                email: mail.to_string(),
            })
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status().as_u16(), 429);

        // Different IP should still work
        let req = test::TestRequest::post()
            .uri("/resend_verification")
            .insert_header(("X-Forwarded-For", "10.98.98.2"))
            .set_json(&ResendSchema {
                email: mail.to_string(),
            })
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        delete_user(mail).await;
    }
}

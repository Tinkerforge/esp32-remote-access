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

use actix_web::{post, web, HttpRequest, HttpResponse, Responder};
use actix_web_validator::Json;
use argon2::password_hash::phc::Salt;
use askama::Template;
use chrono::Days;
use db_connector::models::{users::User, verification::Verification};
use diesel::{result::Error::NotFound, ExpressionMethods, QueryDsl, SelectableHelper};
use diesel_async::{AsyncConnection, RunQueryDsl as _};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use validator::Validate;

use crate::{
    branding,
    error::Error,
    models::lang::Lang,
    rate_limit::{AccountMail, AccountMailLimiter, RegisterRateLimiter},
    routes::auth::VERIFICATION_EXPIRATION_DAYS,
    utils::{check_new_email, check_new_name, email_in_use, get_connection, lock_email, MailSlot},
    AppState,
};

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

#[derive(Debug, Deserialize, Serialize, Validate, Clone, ToSchema)]
pub struct RegisterSchema {
    #[validate(length(min = 3))]
    pub name: String,
    #[validate(email)]
    pub email: String,
    #[schema(value_type = Vec<u32>)]
    pub login_key: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    pub login_salt: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    pub secret: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    pub secret_nonce: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    pub secret_salt: Vec<u8>,
}

pub async fn hash_key(
    key: Vec<u8>,
    hasher: &crate::hasher::HasherManager,
) -> Result<String, String> {
    let salt = Salt::generate();
    let hashed_password = match hasher.hash_password(key, salt).await {
        Ok(hash) => hash.to_string(),
        Err(err) => return Err(err.to_string()),
    };

    Ok(hashed_password)
}

pub fn send_verification_mail(
    slot: MailSlot,
    name: &str,
    id: uuid::Uuid,
    email: String,
    state: &web::Data<AppState>,
    lang: Lang,
) {
    let link = format!("{}/api/auth/verify?id={id}", state.frontend_url);
    let brand = state.brand;

    let (body, subject) = match String::from(lang).as_str() {
        "de" | "de-DE" => (
            VerifyEmailDETemplate {
                name,
                link: &link,
                brand,
            }
            .render(),
            "Email verifizieren",
        ),
        _ => (
            VerifyEmailENTemplate {
                name,
                link: &link,
                brand,
            }
            .render(),
            "Verify email",
        ),
    };

    match body {
        Ok(body) => slot.send(email, subject, body, state.clone()),
        Err(e) => log::error!("Failed to render verification email template: {e}"),
    }
}

/// Register a new user
#[utoipa::path(
    context_path = "/auth",
    responses(
        (status = 201, description = "Registration was successful"),
        (status = 400, description = "The request contains invalid data"),
        (status = 409, description = "A user with this email already exists"),
        (status = 429, description = "Too many registrations or too many emails to this address"),
        (status = 503, description = "The mail queue is full")
    )
)]
#[post("/register")]
pub async fn register(
    state: web::Data<AppState>,
    data: Json<RegisterSchema>,
    rate_limiter: web::Data<RegisterRateLimiter>,
    mail_limiter: web::Data<AccountMailLimiter>,
    req: HttpRequest,
    lang: Lang,
) -> Result<impl Responder, actix_web::Error> {
    check_new_name(&data.name)?;
    check_new_email(&data.email)?;
    rate_limiter.check(&req)?;

    let user_mail = data.email.to_lowercase();
    let mail_cpy = user_mail.clone();

    // Check for an existing user before doing any expensive work. Hold the
    // connection only for the duration of this query so that we don't tie
    // up a pool slot while we await the argon2 hash below.
    {
        let mut conn = get_connection(&state).await?;
        use db_connector::schema::users::dsl::*;

        match users
            .filter(email.eq(mail_cpy))
            .select(User::as_select())
            .get_result::<User>(&mut conn)
            .await
        {
            Ok(_) => return Err(Error::UserAlreadyExists.into()),
            Err(NotFound) => {}
            Err(_err) => return Err(Error::InternalError.into()),
        }
    }

    let key_hash = match hash_key(data.login_key.clone(), &state.hasher).await {
        Ok(hash) => hash,
        Err(_) => return Err(Error::InternalError.into()),
    };

    let user_insert = User {
        id: uuid::Uuid::new_v4(),
        name: data.name.clone(),
        login_key: key_hash,
        email: user_mail,
        email_verified: false,
        secret: data.secret.clone(),
        secret_nonce: data.secret_nonce.clone(),
        login_salt: data.login_salt.clone(),
        secret_salt: data.secret_salt.clone(),
        delivery_email: Some(data.email.clone()),
        old_delivery_email: None,
        old_email: None,
    };

    let exp = if let Some(expiration) =
        chrono::Utc::now().checked_add_days(Days::new(VERIFICATION_EXPIRATION_DAYS))
    {
        expiration.naive_utc()
    } else {
        return Err(Error::InternalError.into());
    };

    let verify = Verification {
        id: uuid::Uuid::new_v4(),
        user: user_insert.id,
        expiration: exp,
    };

    let mail_slot = {
        let mut conn = get_connection(&state).await?;
        use db_connector::schema::users::dsl::*;
        use db_connector::schema::verification::dsl::*;

        conn.transaction::<_, Error, _>(async |conn| {
            lock_email(conn, &user_insert.email).await?;
            if email_in_use(conn, &user_insert.email, None).await? {
                return Err(Error::UserAlreadyExists);
            }
            let mail_slot = state.mail_queue.reserve()?;
            if !mail_limiter.allow(AccountMail::Verification, &user_insert.email) {
                return Err(Error::TooManyMails);
            }
            diesel::insert_into(users)
                .values(&user_insert)
                .execute(conn)
                .await?;
            diesel::insert_into(verification)
                .values(&verify)
                .execute(conn)
                .await?;
            Ok(mail_slot)
        })
        .await?
    };

    send_verification_mail(
        mail_slot,
        &data.name,
        verify.id,
        data.email.clone(),
        &state,
        lang,
    );

    Ok(HttpResponse::Created())
}

#[cfg(test)]
pub(crate) mod tests {
    use crate::{
        defer_async,
        tests::configure,
        utils::{self, generate_random_bytes},
    };
    use actix_web::{http::header::ContentType, test, App};
    use db_connector::test_connection_pool;
    use rand::RngExt;

    use super::*;

    pub async fn create_user(mail: &str) -> Vec<u8> {
        // test with valid syntax

        let mut rng = rand::rng();
        let login_key: Vec<u8> = (0..24).map(|_| rng.random_range(0..255)).collect();
        let app = App::new().configure(configure).service(register);
        let app = test::init_service(app).await;
        let user = RegisterSchema {
            name: mail.to_string(),
            email: mail.to_string(),
            login_key: login_key.clone(),
            login_salt: (0..24).map(|_| rng.random_range(0..255)).collect(),
            secret: (0..24).map(|_| rng.random_range(0..255)).collect(),
            secret_nonce: (0..16).map(|_| rng.random_range(0..255)).collect(),
            secret_salt: (0..24).map(|_| rng.random_range(0..255)).collect(),
        };
        let req = test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .insert_header(ContentType::json())
            .set_json(user)
            .to_request();
        let resp = test::call_service(&app, req).await;
        println!("{}", resp.status());
        assert!(resp.status().is_success());
        println!("Created user");

        login_key
    }

    pub async fn delete_user(mail: &str) {
        use db_connector::schema::allowed_users::dsl as allowed_users;
        use db_connector::schema::refresh_tokens::dsl::*;
        use db_connector::schema::users::dsl::*;
        use db_connector::schema::verification::dsl::*;
        use db_connector::schema::wg_keys::dsl as wg_keys;
        use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
        use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;

        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.expect("Failed to get db connection");
        let mail = mail.to_lowercase();
        let u: User = match users
            .filter(email.eq(mail.clone()))
            .select(User::as_select())
            .get_result(&mut conn)
            .await
        {
            Ok(u) => u,
            Err(_) => return,
        };

        diesel::delete(refresh_tokens.filter(user_id.eq(u.id)))
            .execute(&mut conn)
            .await
            .expect("Error deleting sessions");
        diesel::delete(verification.filter(user.eq(u.id)))
            .execute(&mut conn)
            .await
            .expect("Error deleting verification");
        diesel::delete(wg_keys::wg_keys.filter(wg_keys::user_id.eq(u.id)))
            .execute(&mut conn)
            .await
            .expect("Error deleting wg keys");
        diesel::delete(allowed_users::allowed_users.filter(allowed_users::user_id.eq(u.id)))
            .execute(&mut conn)
            .await
            .expect("Error deleting allowed user object");
        diesel::delete(users.filter(email.eq(mail.to_lowercase())))
            .execute(&mut conn)
            .await
            .expect("Error deleting test user");
    }

    async fn user_exists(mail: &str) -> bool {
        use db_connector::schema::users::dsl::*;
        use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
        use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;

        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.expect("Failed to get db connection");
        let mail_owned = mail.to_string();
        match users
            .filter(email.eq(mail_owned))
            .select(User::as_select())
            .get_result::<User>(&mut conn)
            .await
        {
            Ok(_) => true,
            Err(NotFound) => false,
            Err(err) => panic!("Something went wrong: {err}"),
        }
    }

    #[actix_web::test]
    async fn concurrent_registrations_create_one_account() {
        use db_connector::schema::users::dsl::*;
        use diesel::{ExpressionMethods, QueryDsl};
        use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;

        let mail = format!("concurrent_register_{}@test.invalid", uuid::Uuid::new_v4());
        let cleanup_mail = mail.clone();
        defer_async!(async move { delete_user(&cleanup_mail).await });
        let app = test::init_service(App::new().configure(configure).service(register)).await;

        let responses = futures_util::future::join_all((0..4).map(|_| {
            let schema = RegisterSchema {
                name: "Test".to_string(),
                email: mail.clone(),
                login_key: generate_random_bytes(),
                login_salt: generate_random_bytes(),
                secret: generate_random_bytes(),
                secret_nonce: generate_random_bytes(),
                secret_salt: generate_random_bytes(),
            };
            let req = test::TestRequest::post()
                .uri("/register")
                .insert_header(("X-Forwarded-For", "123.123.123.2"))
                .insert_header(ContentType::json())
                .set_json(schema)
                .to_request();
            test::call_service(&app, req)
        }))
        .await;
        let succeeded = responses
            .iter()
            .filter(|resp| resp.status().is_success())
            .count();
        assert_eq!(succeeded, 1);

        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let accounts: i64 = users
            .filter(email.eq(&mail))
            .count()
            .get_result(&mut conn)
            .await
            .unwrap();
        assert_eq!(accounts, 1);
    }

    fn register_request(name: &str, mail: &str) -> test::TestRequest {
        test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .insert_header(("X-Lang", "de"))
            .set_json(RegisterSchema {
                name: name.to_string(),
                email: mail.to_string(),
                login_key: generate_random_bytes(),
                login_salt: generate_random_bytes(),
                secret: generate_random_bytes(),
                secret_nonce: generate_random_bytes(),
                secret_salt: generate_random_bytes(),
            })
    }

    macro_rules! try_register {
        ($app:expr, $name:expr, $mail:expr) => {
            test::call_service($app, register_request($name, $mail).to_request())
                .await
                .status()
        };
    }

    #[actix_web::test]
    async fn verification_mail_uses_the_requested_language() {
        let mail = format!("{}@test.invalid", uuid::Uuid::new_v4());
        let cleanup_mail = mail.clone();
        defer_async!(async move { delete_user(&cleanup_mail).await });
        let app = test::init_service(App::new().configure(configure).service(register)).await;

        assert_eq!(try_register!(&app, "Test User", &mail), 201);
        let mails = utils::sent_mails(&mail);
        assert_eq!(mails.len(), 1);
        assert!(mails[0].contains("Hallo Test User,"));
        assert!(mails[0].contains("/api/auth/verify?id="));
    }

    #[actix_web::test]
    async fn unusable_names_and_addresses_are_rejected() {
        let app = test::init_service(App::new().configure(configure).service(register)).await;
        let id = uuid::Uuid::new_v4();
        let mail = format!("{id}@test.invalid");
        let cleanup_mail = mail.clone();
        defer_async!(async move { delete_user(&cleanup_mail).await });

        assert_eq!(try_register!(&app, &"ü".repeat(65), &mail), 400);
        assert_eq!(try_register!(&app, "Te\nst", &mail), 400);
        for unusable in [
            format!("a..{id}@test.invalid"),
            format!(".{id}@test.invalid"),
            format!("{id}.@test.invalid"),
        ] {
            assert_eq!(try_register!(&app, "Test", &unusable), 400);
            assert!(!user_exists(&unusable).await);
        }
        assert_eq!(try_register!(&app, &"ü".repeat(64), &mail), 201);
    }

    #[actix_web::test]
    async fn registrations_are_rate_limited() {
        let app = test::init_service(App::new().configure(configure).service(register)).await;
        let mail = format!("{}@test.invalid", uuid::Uuid::new_v4());
        let cleanup_mail = mail.clone();
        defer_async!(async move { delete_user(&cleanup_mail).await });

        assert_eq!(try_register!(&app, "Test", &mail), 201);
        for _ in 0..9 {
            assert_eq!(try_register!(&app, "Test", &mail), 409);
        }
        assert_eq!(try_register!(&app, "Test", &mail), 429);
    }

    #[actix_web::test]
    async fn full_mail_queue_prevents_registration() {
        let state = crate::tests::create_test_state(None);
        let slots = utils::fill_mail_queue(&state);
        let app = test::init_service(
            App::new()
                .configure(configure)
                .app_data(state)
                .service(register),
        )
        .await;
        let mail = format!("{}@test.invalid", uuid::Uuid::new_v4());
        let cleanup_mail = mail.clone();
        defer_async!(async move { delete_user(&cleanup_mail).await });

        assert_eq!(try_register!(&app, "Test", &mail), 503);
        assert!(!user_exists(&mail).await);
        drop(slots);
        assert_eq!(try_register!(&app, "Test", &mail), 201);
    }

    #[actix_web::test]
    async fn test_no_data() {
        // Test without data
        let app = App::new().configure(configure).service(register);
        let app = test::init_service(app).await;
        let req = test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .insert_header(ContentType::json())
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_client_error());
    }

    #[actix_web::test]
    async fn test_invalid_email() {
        // test with invalid email
        let app = App::new().configure(configure).service(register);
        let app = test::init_service(app).await;

        let mail = "Testtest.de";
        let user = RegisterSchema {
            name: "Test".to_string(),
            email: mail.to_string(),
            login_key: generate_random_bytes(),
            login_salt: generate_random_bytes(),
            secret: generate_random_bytes(),
            secret_nonce: generate_random_bytes(),
            secret_salt: generate_random_bytes(),
        };
        let req = test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .insert_header(ContentType::json())
            .set_json(user)
            .to_request();
        let resp = test::call_service(&app, req).await;

        assert!(resp.status().is_client_error());
        assert!(!user_exists(mail).await);
    }

    #[actix_web::test]
    async fn test_short_username() {
        // test with too short username
        let app = App::new().configure(configure).service(register);
        let app = test::init_service(app).await;

        let mail = "Test@test.invalid";
        let user = RegisterSchema {
            name: "Te".to_string(),
            email: mail.to_string(),
            login_key: generate_random_bytes(),
            login_salt: generate_random_bytes(),
            secret: generate_random_bytes(),
            secret_nonce: generate_random_bytes(),
            secret_salt: generate_random_bytes(),
        };
        let req = test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .insert_header(ContentType::json())
            .set_json(user)
            .to_request();
        let resp = test::call_service(&app, req).await;

        assert!(resp.status().is_client_error());
        assert!(!user_exists(mail).await);
    }

    #[actix_web::test]
    async fn test_valid_request() {
        // test with valid syntax
        let app = App::new().configure(configure).service(register);
        let app = test::init_service(app).await;
        let mail = "valid_request@test.invalid";
        let user = RegisterSchema {
            name: "Test".to_string(),
            email: mail.to_string(),
            login_key: generate_random_bytes(),
            login_salt: generate_random_bytes(),
            secret: generate_random_bytes(),
            secret_nonce: generate_random_bytes(),
            secret_salt: generate_random_bytes(),
        };
        let req = test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .insert_header(ContentType::json())
            .set_json(user)
            .to_request();
        let resp = test::call_service(&app, req).await;
        println!("{}", resp.status());

        assert!(resp.status().is_success());
        assert!(user_exists(mail).await);
        delete_user("valid_request@test.invalid").await;
    }

    #[actix_web::test]
    async fn test_existing_user() {
        let app = App::new().configure(configure).service(register);
        let app = test::init_service(app).await;
        let mail = "existing_user@test.invalid".to_string();
        defer_async!({
            let inner_mail = mail.clone();
            async move { delete_user(&inner_mail).await }
        });
        let user = RegisterSchema {
            name: "Test".to_string(),
            email: mail.to_string(),
            login_key: generate_random_bytes(),
            login_salt: generate_random_bytes(),
            secret: generate_random_bytes(),
            secret_nonce: generate_random_bytes(),
            secret_salt: generate_random_bytes(),
        };
        let req = test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .insert_header(ContentType::json())
            .set_json(user.clone())
            .to_request();
        let resp = test::call_service(&app, req).await;
        println!("{}", resp.status());
        assert!(resp.status().is_success());

        let req = test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .insert_header(ContentType::json())
            .set_json(user)
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status().as_u16(), 409); // Conflict - user already exists

        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let mail = mail.to_lowercase();
        use db_connector::schema::users::dsl::*;
        use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
        use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;

        let u: Vec<User> = users
            .filter(email.eq(mail))
            .select(User::as_select())
            .load(&mut conn)
            .await
            .expect("load users");

        if u.len() > 1 {
            panic!("User was created twice");
        }
    }
}

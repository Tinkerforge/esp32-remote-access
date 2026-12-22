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

use crate::{
    branding,
    error::Error,
    models::lang::Lang,
    rate_limit::{AccountMail, AccountMailLimiter},
    routes::auth::{
        login::{validate_password, FindBy},
        register::send_verification_mail,
        VERIFICATION_EXPIRATION_DAYS,
    },
    utils::{
        check_new_email, check_new_name, email_in_use, get_connection, lock_email, lock_user,
        MailSlot,
    },
    AppState,
};
use actix_web::{put, web, HttpResponse, Responder};
use askama::Template;
use db_connector::models::users::User;
use diesel::{ExpressionMethods, OptionalExtension, QueryDsl};
use diesel_async::{AsyncConnection, RunQueryDsl as _};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use validator::Validate;

#[derive(Template)]
#[template(path = "email_change_notification_en.html")]
struct EmailChangeNotificationEn {
    name: String,
    sender_email: String,
    link: String,
    lifetime_days: i64,
    brand: branding::Brand,
}

#[derive(Template)]
#[template(path = "email_change_notification_de.html")]
struct EmailChangeNotificationDe {
    name: String,
    sender_email: String,
    link: String,
    lifetime_days: i64,
    brand: branding::Brand,
}

fn send_email_change_notification(
    slot: MailSlot,
    old_user: User,
    lang: Lang,
    state: &web::Data<AppState>,
    revert_id: uuid::Uuid,
) {
    // The fragment is not sent to the server, so the token stays out of the access log.
    let link = format!("{}/revert_email#token={revert_id}", state.frontend_url);
    let name = old_user.name;
    let sender_email = state.sender_email.clone();
    let lifetime_days = crate::EMAIL_REVERT_LIFETIME_DAYS;
    let brand = state.brand;

    let (body, subject) = match String::from(lang).as_str() {
        "de" | "de-DE" => (
            EmailChangeNotificationDe {
                name,
                sender_email,
                link,
                lifetime_days,
                brand,
            }
            .render(),
            "E-Mail-Adresse geändert",
        ),
        _ => (
            EmailChangeNotificationEn {
                name,
                sender_email,
                link,
                lifetime_days,
                brand,
            }
            .render(),
            "Email address changed",
        ),
    };

    let recipient = old_user.delivery_email.unwrap_or(old_user.email);
    match body {
        Ok(body) => slot.send(recipient, subject, body, state.clone()),
        Err(e) => log::error!("Failed to render email change notification template: {e}"),
    }
}

#[derive(Serialize, Deserialize, ToSchema, Validate, Clone)]
pub struct UpdateUserSchema {
    #[validate(length(min = 3))]
    pub name: String,
    #[validate(email)]
    pub email: String,
    /// Current login key. Required to change the email address.
    #[schema(value_type = Option<Vec<u32>>)]
    pub login_key: Option<Vec<u8>>,
}

/// Update basic user information.
#[utoipa::path(
    context_path = "/user",
    request_body = UpdateUserSchema,
    responses(
        (status = 200, description = "Update was successful."),
        (status = 400, description = "The name or email address is invalid, or the email address changed, but the login key is missing."),
        (status = 401, description = "Access JWT is missing/invalid or the login key is incorrect."),
        (status = 409, description = "The email address is in use or another email change is pending."),
        (status = 429, description = "Too many emails were sent to the new address."),
        (status = 503, description = "The mail queue is full.")
    ),
    security(
        ("jwt" = [])
    )
)]
#[put("/update_user")]
pub async fn update_user(
    state: web::Data<AppState>,
    new_user: actix_web_validator::Json<UpdateUserSchema>,
    uid: crate::models::uuid::Uuid,
    mail_limiter: web::Data<AccountMailLimiter>,
    lang: Lang,
) -> Result<impl Responder, actix_web::Error> {
    use db_connector::schema::users::dsl::*;

    let uid: uuid::Uuid = uid.into();
    let normalized_email = new_user.email.to_lowercase();
    let exp = chrono::Utc::now()
        .checked_add_days(chrono::Days::new(VERIFICATION_EXPIRATION_DAYS))
        .ok_or(Error::InternalError)?
        .naive_utc();

    let (current_name, current_email, pending_email): (String, String, Option<String>) = {
        let mut conn = get_connection(&state).await?;
        users
            .find(uid)
            .select((name, email, old_email))
            .first(&mut conn)
            .await
            .optional()
            .map_err(Error::from)?
            .ok_or(Error::Unauthorized)?
    };
    if new_user.name != current_name {
        check_new_name(&new_user.name)?;
    }
    let validated = if normalized_email == current_email {
        None
    } else if pending_email.is_some() {
        return Err(Error::EmailChangePending.into());
    } else {
        check_new_email(&new_user.email)?;
        let key = new_user.login_key.as_ref().ok_or(Error::PasswordRequired)?;
        Some(validate_password(key, FindBy::Uuid(uid), &state).await?)
    };

    let mut conn = get_connection(&state).await?;
    let (old_user, change) = conn
        .transaction::<_, Error, _>(async |conn| {
            let old_user = lock_user(conn, uid).await.map_err(|err| match err {
                Error::UserDoesNotExist => Error::Unauthorized,
                err => err,
            })?;

            // Only set up verification if the normalized email changed.
            let email_changed = normalized_email != old_user.email;
            let change = if email_changed {
                // Reject the change if the password changed since it was validated.
                match &validated {
                    None => return Err(Error::PasswordRequired),
                    Some(validated) if validated.login_key != old_user.login_key => {
                        return Err(Error::WrongCredentials);
                    }
                    Some(_) => {}
                }
                if old_user.old_email.is_some() {
                    return Err(Error::EmailChangePending);
                }
                lock_email(conn, &normalized_email).await?;
                if email_in_use(conn, &normalized_email, Some(uid)).await? {
                    return Err(Error::UserAlreadyExists);
                }
                let verification_slot = state.mail_queue.reserve()?;
                let notification_slot = state.mail_queue.reserve()?;
                if !mail_limiter.allow(AccountMail::Verification, &normalized_email) {
                    return Err(Error::TooManyMails);
                }

                // Older tokens could confirm the new address or recover the
                // account through the previous one.
                diesel::delete(
                    db_connector::schema::verification::table
                        .filter(db_connector::schema::verification::user.eq(uid)),
                )
                .execute(conn)
                .await?;
                diesel::delete(
                    db_connector::schema::recovery_tokens::table
                        .filter(db_connector::schema::recovery_tokens::user_id.eq(uid)),
                )
                .execute(conn)
                .await?;

                Some((
                    db_connector::models::verification::Verification {
                        id: uuid::Uuid::new_v4(),
                        user: uid,
                        expiration: exp,
                    },
                    db_connector::models::email_reverts::EmailRevert {
                        id: uuid::Uuid::new_v4(),
                        user_id: uid,
                        email: old_user.email.clone(),
                        delivery_email: old_user.delivery_email.clone(),
                        created: chrono::Utc::now().naive_utc(),
                    },
                    verification_slot,
                    notification_slot,
                ))
            } else {
                None
            };

            diesel::update(users.find::<uuid::Uuid>(uid))
                .set((
                    name.eq(&new_user.name),
                    email.eq(&normalized_email),
                    delivery_email.eq(&new_user.email),
                    email_verified.eq(!email_changed && old_user.email_verified),
                    old_email.eq(if email_changed {
                        Some(&old_user.email)
                    } else {
                        old_user.old_email.as_ref()
                    }),
                    old_delivery_email.eq(if email_changed {
                        old_user.delivery_email.as_ref()
                    } else {
                        old_user.old_delivery_email.as_ref()
                    }),
                ))
                .execute(conn)
                .await?;
            if let Some((verify, revert, _, _)) = &change {
                diesel::insert_into(db_connector::schema::verification::table)
                    .values(verify)
                    .execute(conn)
                    .await?;
                diesel::insert_into(db_connector::schema::email_reverts::table)
                    .values(revert)
                    .execute(conn)
                    .await?;
            }
            Ok((old_user, change))
        })
        .await?;
    drop(conn);

    if let Some((verify, revert, verification_slot, notification_slot)) = change {
        send_verification_mail(
            verification_slot,
            &new_user.name,
            verify.id,
            new_user.email.clone(),
            &state,
            lang.clone(),
        );
        send_email_change_notification(notification_slot, old_user, lang, &state, revert.id);
    }

    Ok(HttpResponse::Ok())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::{
        defer_async,
        routes::{
            auth::{
                login::tests::verify_and_login_user,
                register::tests::{create_user, delete_user},
            },
            user::{me::tests::get_test_user, tests::TestUser},
        },
        tests::configure,
    };
    use actix_web::{cookie::Cookie, test, App};
    use db_connector::test_connection_pool;
    use diesel::SelectableHelper;
    use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;

    async fn send_update(token: &str, update: &serde_json::Value) -> u16 {
        let app = App::new()
            .configure(configure)
            .service(update_user)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(update)
            .cookie(Cookie::new("access_token", token))
            .to_request();

        test::call_service(&app, req).await.status().as_u16()
    }

    /// Change the address of a logged in user that still has the password from
    /// its creation. The address in `user` can be outdated.
    pub async fn change_test_email(user: &TestUser, uid: uuid::Uuid, new_email: &str) -> u16 {
        use db_connector::schema::users::dsl::*;

        let token = user.get_access_token();
        let mut conn = test_connection_pool().get().await.unwrap();
        let (user_name, salt): (String, Vec<u8>) = users
            .find(uid)
            .select((name, login_salt))
            .get_result(&mut conn)
            .await
            .unwrap();
        let key = crate::routes::user::tests::hash_test_key(&user.password, &salt, None);
        send_update(
            token,
            &serde_json::json!({"name": user_name, "email": new_email, "login_key": key}),
        )
        .await
    }

    #[actix_web::test]
    async fn email_change_requires_password() {
        let (mut user, mail) = TestUser::random().await;
        let token = user.login().await.to_string();
        let key = user.get_login_key().await;
        let before = get_test_user(&mail).await;
        let new_mail = format!("changed_{mail}");
        defer_async!({
            let inner_mail = new_mail.clone();
            async move { delete_user(&inner_mail).await }
        });

        // The request of an older frontend without the key.
        let mut update = serde_json::json!({"name": before.name, "email": new_mail});
        assert_eq!(send_update(&token, &update).await, 400);
        update["login_key"] = serde_json::json!(vec![1u8; key.len()]);
        assert_eq!(send_update(&token, &update).await, 401);
        assert_eq!(get_test_user(&mail).await, before);

        update["login_key"] = serde_json::json!(key);
        assert_eq!(send_update(&token, &update).await, 200);
        assert_eq!(get_test_user(&new_mail).await.id, before.id);
    }

    #[actix_web::test]
    async fn only_changed_names_are_checked() {
        use db_connector::schema::users::dsl::*;

        let (mut user, mail) = TestUser::random().await;
        let token = user.login().await.to_string();
        let key = user.get_login_key().await;
        let long_name = "a".repeat(200);
        let mut conn = test_connection_pool().get().await.unwrap();
        diesel::update(users.filter(email.eq(&mail)))
            .set(name.eq(&long_name))
            .execute(&mut conn)
            .await
            .unwrap();
        let new_mail = format!("changed_{mail}");
        defer_async!({
            let inner_mail = new_mail.clone();
            async move { delete_user(&inner_mail).await }
        });

        for new_name in ["b".repeat(65), "Te\nst".to_string()] {
            let update = serde_json::json!({"name": new_name, "email": mail});
            assert_eq!(send_update(&token, &update).await, 400);
        }
        let update =
            serde_json::json!({"name": long_name, "email": format!("a..{mail}"), "login_key": key});
        assert_eq!(send_update(&token, &update).await, 400);
        assert_eq!(get_test_user(&mail).await.name, long_name);

        let update = serde_json::json!({"name": long_name, "email": new_mail, "login_key": key});
        assert_eq!(send_update(&token, &update).await, 200);

        let verification_mail = crate::utils::sent_mails(&new_mail).pop().unwrap();
        assert!(verification_mail.contains("/api/auth/verify?id="));
        let notification = crate::utils::sent_mails(&mail).pop().unwrap();
        assert!(notification.contains("/revert_email#token="));
        assert!(notification.contains(&long_name));
    }

    #[actix_web::test]
    async fn email_change_is_refused_when_the_mail_limit_is_reached() {
        let (mut user, mail) = TestUser::random().await;
        let token = user.login().await.to_string();
        let key = user.get_login_key().await;
        let before = get_test_user(&mail).await;
        let new_mail = format!("changed_{mail}");

        let limiter = web::Data::new(AccountMailLimiter::new());
        while limiter.allow(AccountMail::Verification, &new_mail) {}
        let app = App::new()
            .configure(configure)
            .app_data(limiter)
            .service(update_user)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;
        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(serde_json::json!({
                "name": before.name, "email": new_mail, "login_key": key
            }))
            .cookie(Cookie::new("access_token", token))
            .to_request();
        assert_eq!(test::call_service(&app, req).await.status(), 429);
        assert_eq!(get_test_user(&mail).await, before);
    }

    #[actix_web::test]
    async fn test_update_email() {
        let mail = "update_mail@test.invalid";
        let mail_owned = mail.to_string();
        let key = create_user(mail).await;
        defer_async!({
            let inner_mail = mail_owned.clone();
            async move { delete_user(&inner_mail).await }
        });
        let update_mail = format!("t{mail}");
        defer_async!({
            let inner_mail = update_mail.clone();
            async move { delete_user(&inner_mail).await }
        });

        let app = App::new()
            .configure(configure)
            .service(update_user)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        let user = get_test_user(mail).await;
        let old_user = user.clone();
        let new_email = update_mail.clone();
        let user_schema = UpdateUserSchema {
            name: user.name.clone(),
            email: new_email.clone(),
            login_key: Some(key.clone()),
        };

        let (token, _) = verify_and_login_user(mail, key).await;
        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(user_schema)
            .cookie(Cookie::new("access_token", &token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        // Check that email_verified is false after email change
        let updated_user = get_test_user(&update_mail).await;
        assert!(!updated_user.email_verified);
        assert_eq!(old_user.email, updated_user.old_email.unwrap());
        assert_eq!(old_user.delivery_email, updated_user.old_delivery_email);

        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let user_id = updated_user.id;
        // Check that verification record was created
        use db_connector::schema::verification::dsl as verification_dsl;
        let verify_record = verification_dsl::verification
            .filter(verification_dsl::user.eq(user_id))
            .select(db_connector::models::verification::Verification::as_select())
            .get_result::<db_connector::models::verification::Verification>(&mut conn)
            .await
            .unwrap();
        assert!(verify_record.expiration > chrono::Utc::now().naive_utc());
    }

    #[actix_web::test]
    async fn test_existing_email() {
        let (mut user, mail) = TestUser::random().await;
        let (_user2, mail2) = TestUser::random().await;
        let token = user.login().await.to_string();
        let login_key = Some(user.get_login_key().await);
        let app = App::new()
            .configure(configure)
            .service(update_user)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        let user = get_test_user(&mail).await;
        let mut user = user;
        user.email = mail2;
        let user = UpdateUserSchema {
            name: user.name,
            email: user.email,
            login_key,
        };

        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(user)
            .cookie(Cookie::new("access_token", &token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status().as_u16(), 409);
    }

    #[actix_web::test]
    async fn test_update_name_keeps_verification() {
        let (mut user, mail) = TestUser::random().await;
        let token = user.login().await.to_string();
        let login_key = user.get_login_key().await;

        let app = App::new()
            .configure(configure)
            .service(update_user)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        // Get current user and change only name
        let db_user = get_test_user(&mail).await;
        let update = UpdateUserSchema {
            name: "New Name".to_string(),
            email: db_user.email.clone(),
            login_key: None,
        };

        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(update)
            .cookie(Cookie::new("access_token", &token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        // Check that email_verified is still true
        let updated_user = get_test_user(&mail).await;
        assert!(updated_user.email_verified);
        assert_eq!(updated_user.old_email, db_user.old_email);
        assert_eq!(updated_user.old_delivery_email, db_user.old_delivery_email);

        // Email addresses are stored lowercase; a case-only edit is not a
        // change of address and must not require verification either.
        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(UpdateUserSchema {
                name: updated_user.name.clone(),
                email: mail.to_uppercase(),
                login_key: None,
            })
            .cookie(Cookie::new("access_token", &token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status().as_u16(), 200);
        let updated_user = get_test_user(&mail).await;
        assert!(updated_user.email_verified);
        assert_eq!(updated_user.old_email, db_user.old_email);
        assert_eq!(updated_user.old_delivery_email, db_user.old_delivery_email);

        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let user_id = updated_user.id;
        // Verify no verification record was created
        use db_connector::schema::verification::dsl as verification_dsl;
        let verify_records = verification_dsl::verification
            .filter(verification_dsl::user.eq(user_id))
            .select(db_connector::models::verification::Verification::as_select())
            .load::<db_connector::models::verification::Verification>(&mut conn)
            .await
            .unwrap();
        assert!(verify_records.is_empty());

        // A name-only save must not block a later email change.
        let new_email = format!("changed_{mail}");
        defer_async!({
            let inner_email = new_email.clone();
            async move { delete_user(&inner_email).await }
        });
        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(UpdateUserSchema {
                name: updated_user.name,
                email: new_email.clone(),
                login_key: Some(login_key),
            })
            .cookie(Cookie::new("access_token", &token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status().as_u16(), 200);
    }

    #[actix_web::test]
    async fn test_pending_email_change() {
        let (mut user, mail) = TestUser::random().await;
        let token = user.login().await.to_string();
        let login_key = user.get_login_key().await;

        let app = App::new()
            .configure(configure)
            .service(update_user)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        // Get current user and change email first time
        let db_user = get_test_user(&mail).await;
        let new_email = format!("changed_{mail}");
        let update = UpdateUserSchema {
            name: db_user.name.clone(),
            email: new_email.clone(),
            login_key: Some(login_key.clone()),
        };

        defer_async!({
            let inner_email = new_email.clone();
            async move { delete_user(&inner_email).await }
        });

        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(update)
            .cookie(Cookie::new("access_token", &token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        // Editing the name while verification is pending must preserve the
        // original address and must not verify the new address implicitly.
        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(UpdateUserSchema {
                name: "Updated Name".to_string(),
                email: new_email.clone(),
                login_key: None,
            })
            .cookie(Cookie::new("access_token", &token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status().as_u16(), 200);
        let updated_user = get_test_user(&new_email).await;
        assert_eq!(updated_user.name, "Updated Name");
        assert!(!updated_user.email_verified);
        assert_eq!(updated_user.old_email.as_ref(), Some(&db_user.email));
        assert_eq!(updated_user.old_delivery_email, db_user.delivery_email);

        // Attempt second email change while first is pending
        let another_email = format!("another_{mail}");
        let update = UpdateUserSchema {
            name: db_user.name,
            email: another_email,
            login_key: Some(login_key),
        };

        let req = test::TestRequest::put()
            .uri("/update_user")
            .set_json(update)
            .cookie(Cookie::new("access_token", &token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status().as_u16(), 409); // Conflict status code
    }
}

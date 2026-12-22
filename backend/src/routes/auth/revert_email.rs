use std::str::FromStr;

use actix_web::{post, web, HttpResponse, Responder};
use db_connector::models::email_reverts::EmailRevert;
use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, SelectableHelper};
use diesel_async::{AsyncConnection, RunQueryDsl as _};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    email_revert_cutoff,
    error::Error,
    utils::{email_in_use, get_connection, lock_email, lock_user},
    AppState,
};

#[derive(Deserialize, Serialize, ToSchema)]
pub struct RevertEmailSchema {
    /// Token from the link that was sent to the previous address.
    pub token: String,
}

/// Undo an email change and end all sessions of the account.
#[utoipa::path(
    context_path = "/auth",
    request_body = RevertEmailSchema,
    responses(
        (status = 200, description = "The previous address is active again."),
        (status = 400, description = "The link is invalid, expired or already used."),
        (status = 409, description = "The previous address is used by another account.")
    )
)]
#[post("/revert_email")]
pub async fn revert_email(
    state: web::Data<AppState>,
    data: web::Json<RevertEmailSchema>,
) -> actix_web::Result<impl Responder> {
    use db_connector::schema::{
        email_reverts::dsl as reverts, recovery_tokens::dsl as recovery_tokens,
        refresh_tokens::dsl as refresh_tokens, users::dsl::*, verification::dsl as verification,
    };

    let token = uuid::Uuid::from_str(&data.token).map_err(|_| Error::InvalidEmailRevert)?;

    let mut conn = get_connection(&state).await?;
    conn.transaction::<_, Error, _>(async |conn| {
        let uid: uuid::Uuid = reverts::email_reverts
            .find(token)
            .select(reverts::user_id)
            .first(conn)
            .await
            .optional()?
            .ok_or(Error::InvalidEmailRevert)?;
        lock_user(conn, uid).await?;

        let revert: EmailRevert = diesel::delete(
            reverts::email_reverts
                .find(token)
                .filter(reverts::created.ge(email_revert_cutoff())),
        )
        .returning(EmailRevert::as_returning())
        .get_result(conn)
        .await
        .optional()?
        .ok_or(Error::InvalidEmailRevert)?;
        // Links of later changes went to addresses that are dropped here.
        // Earlier links stay valid, so a later address can not block them.
        diesel::delete(
            reverts::email_reverts
                .filter(reverts::user_id.eq(uid))
                .filter(reverts::created.ge(revert.created)),
        )
        .execute(conn)
        .await?;

        lock_email(conn, &revert.email).await?;
        if email_in_use(conn, &revert.email, Some(uid)).await? {
            return Err(Error::UserAlreadyExists);
        }

        diesel::delete(verification::verification.filter(verification::user.eq(uid)))
            .execute(conn)
            .await?;
        diesel::delete(recovery_tokens::recovery_tokens.filter(recovery_tokens::user_id.eq(uid)))
            .execute(conn)
            .await?;
        diesel::delete(refresh_tokens::refresh_tokens.filter(refresh_tokens::user_id.eq(uid)))
            .execute(conn)
            .await?;
        diesel::update(users.find(uid))
            .set((
                email.eq(&revert.email),
                delivery_email.eq(&revert.delivery_email),
                email_verified.eq(true),
                old_email.eq::<Option<String>>(None),
                old_delivery_email.eq::<Option<String>>(None),
            ))
            .execute(conn)
            .await?;
        Ok(())
    })
    .await?;

    Ok(HttpResponse::Ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        routes::{
            auth::{
                jwt_refresh::jwt_refresh,
                register::{register, RegisterSchema},
            },
            user::{
                me::tests::get_test_user,
                tests::{generate_random_bytes_len, TestUser},
                update_user::tests::change_test_email,
            },
        },
        tests::configure,
    };
    use actix_web::{cookie::Cookie, test, App};
    use db_connector::{models::users::User, test_connection_pool};

    async fn revert_token(uid: uuid::Uuid, previous: &str) -> uuid::Uuid {
        use db_connector::schema::email_reverts::dsl::*;

        let mut conn = test_connection_pool().get().await.unwrap();
        email_reverts
            .filter(user_id.eq(uid))
            .filter(email.eq(previous))
            .select(id)
            .get_result(&mut conn)
            .await
            .unwrap()
    }

    async fn send_revert(token: uuid::Uuid) -> u16 {
        let app = App::new().configure(configure).service(revert_email);
        let app = test::init_service(app).await;
        let req = test::TestRequest::post()
            .uri("/revert_email")
            .set_json(RevertEmailSchema {
                token: token.to_string(),
            })
            .to_request();
        test::call_service(&app, req).await.status().as_u16()
    }

    fn assert_restored(user: &User, before: &User) {
        assert_eq!(user, before);
        assert!(user.email_verified);
        assert_eq!(user.old_email, None);
    }

    #[actix_web::test]
    async fn revert_restores_address_and_ends_sessions() {
        for confirmed in [false, true] {
            let (mut user, mail) = TestUser::random().await;
            user.login().await;
            let before = get_test_user(&mail).await;
            let new_mail = format!("changed_{mail}");
            assert_eq!(change_test_email(&user, before.id, &new_mail).await, 200);
            if confirmed {
                confirm_change(before.id).await;
            }

            let token = revert_token(before.id, &mail).await;
            assert_eq!(send_revert(token).await, 200);
            assert_restored(&get_test_user(&mail).await, &before);

            let app = App::new().configure(configure).service(jwt_refresh);
            let app = test::init_service(app).await;
            let req = test::TestRequest::get()
                .uri("/jwt_refresh")
                .cookie(Cookie::new("refresh_token", user.get_refresh_token()))
                .to_request();
            assert_eq!(test::call_service(&app, req).await.status(), 401);

            assert_eq!(send_revert(token).await, 400);
        }
    }

    #[actix_web::test]
    async fn later_address_can_not_block_an_earlier_revert() {
        let (mut user, first) = TestUser::random().await;
        user.login().await;
        let before = get_test_user(&first).await;
        let second = format!("second_{first}");
        let third = format!("third_{first}");
        for next in [&second, &third] {
            assert_eq!(change_test_email(&user, before.id, next).await, 200);
            confirm_change(before.id).await;
        }
        let first_token = revert_token(before.id, &first).await;
        let second_token = revert_token(before.id, &second).await;

        assert_eq!(send_revert(second_token).await, 200);
        assert_eq!(get_test_user(&second).await.id, before.id);
        assert_eq!(send_revert(first_token).await, 200);
        assert_restored(&get_test_user(&first).await, &before);
    }

    #[actix_web::test]
    async fn earlier_revert_invalidates_later_links() {
        let (mut user, first) = TestUser::random().await;
        user.login().await;
        let before = get_test_user(&first).await;
        let second = format!("second_{first}");
        assert_eq!(change_test_email(&user, before.id, &second).await, 200);
        confirm_change(before.id).await;
        assert_eq!(
            change_test_email(&user, before.id, &format!("third_{first}")).await,
            200
        );
        let second_token = revert_token(before.id, &second).await;

        assert_eq!(
            send_revert(revert_token(before.id, &first).await).await,
            200
        );
        assert_eq!(send_revert(second_token).await, 400);
        assert_restored(&get_test_user(&first).await, &before);
    }

    #[actix_web::test]
    async fn expired_revert_is_rejected_and_frees_the_address() {
        use db_connector::schema::email_reverts::dsl::*;

        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let uid = get_test_user(&mail).await.id;
        let new_mail = format!("changed_{mail}");
        assert_eq!(change_test_email(&user, uid, &new_mail).await, 200);
        confirm_change(uid).await;
        let token = revert_token(uid, &mail).await;

        assert_eq!(try_register(&mail).await, 409);

        let mut conn = test_connection_pool().get().await.unwrap();
        diesel::update(email_reverts.find(token))
            .set(created.eq(email_revert_cutoff() - chrono::TimeDelta::minutes(1)))
            .execute(&mut conn)
            .await
            .unwrap();
        assert_eq!(send_revert(token).await, 400);
        assert_eq!(get_test_user(&new_mail).await.id, uid);
        assert_eq!(try_register(&mail).await, 201);
        crate::routes::auth::register::tests::delete_user(&new_mail).await;
    }

    async fn confirm_change(uid: uuid::Uuid) {
        use db_connector::schema::users::dsl::*;

        let mut conn = test_connection_pool().get().await.unwrap();
        diesel::update(users.find(uid))
            .set((
                email_verified.eq(true),
                old_email.eq::<Option<String>>(None),
                old_delivery_email.eq::<Option<String>>(None),
            ))
            .execute(&mut conn)
            .await
            .unwrap();
    }

    async fn try_register(mail: &str) -> u16 {
        let app = App::new().configure(configure).service(register);
        let app = test::init_service(app).await;
        let req = test::TestRequest::post()
            .uri("/register")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .set_json(RegisterSchema {
                name: "Test".to_string(),
                email: mail.to_string(),
                login_key: generate_random_bytes_len(24),
                login_salt: generate_random_bytes_len(24),
                secret: generate_random_bytes_len(24),
                secret_nonce: generate_random_bytes_len(24),
                secret_salt: generate_random_bytes_len(24),
            })
            .to_request();
        test::call_service(&app, req).await.status().as_u16()
    }
}

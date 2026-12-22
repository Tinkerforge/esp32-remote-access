use std::str::FromStr;

use actix_web::{error::ErrorBadRequest, post, web, HttpResponse, Responder};
use chrono::{TimeDelta, Utc};
use db_connector::models::recovery_tokens::RecoveryToken;
use diesel::{result::Error::NotFound, ExpressionMethods, QueryDsl, SelectableHelper};
use diesel_async::{AsyncConnection, RunQueryDsl as _};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    error::Error,
    routes::auth::register::hash_key,
    utils::{get_connection, lock_user, notify_state_change},
    AppState, BridgeState,
};

#[derive(Deserialize, Serialize, ToSchema)]
pub struct RecoverySchema {
    recovery_key: String,
    #[schema(value_type = Vec<u32>)]
    new_login_key: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    new_login_salt: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    new_secret_nonce: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    new_secret_salt: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    new_encrypted_secret: Vec<u8>,
    reused_secret: bool,
}

/// Oldest `created` timestamp of a recovery token that is still valid.
pub(crate) fn recovery_token_cutoff() -> i64 {
    (Utc::now() - TimeDelta::hours(crate::RECOVERY_TOKEN_LIFETIME_HOURS)).timestamp()
}

async fn get_user_id(state: &web::Data<AppState>, recovery_key: Uuid) -> actix_web::Result<Uuid> {
    let mut conn = get_connection(state).await?;
    use db_connector::schema::recovery_tokens::dsl::*;

    match recovery_tokens
        .filter(id.eq(recovery_key))
        .filter(created.ge(recovery_token_cutoff()))
        .select(RecoveryToken::as_select())
        .get_result(&mut conn)
        .await
    {
        Ok(t) => Ok(t.user_id),
        // Provide a clearer error than generic Unauthorized when the token does not exist or was already used.
        Err(NotFound) => Err(Error::InvalidRecoveryToken.into()),
        Err(_err) => Err(Error::InternalError.into()),
    }
}

// Recover an account
#[utoipa::path(
    context_path = "/auth",
    responses(
        (status = 200, description = "Recovery was successful"),
        (status = 400, description = "Request contained invalid data")
    )
)]
#[post("/recovery")]
pub async fn recovery(
    data: web::Json<RecoverySchema>,
    state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'_>>,
) -> actix_web::Result<impl Responder> {
    let recovery_key = match Uuid::from_str(&data.recovery_key) {
        Ok(uuid) => uuid,
        Err(_err) => {
            return Err(ErrorBadRequest("Recovery key has wrong format"));
        }
    };

    // Reject unknown tokens before hashing. The token is consumed below.
    let user_id = get_user_id(&state, recovery_key).await?;

    let new_hash = match hash_key(data.new_login_key.clone(), &state.hasher).await {
        Ok(hash) => hash,
        Err(_err) => return Err(Error::InternalError.into()),
    };

    let mut conn = get_connection(&state).await?;
    let invalidated = conn
        .transaction::<_, Error, _>(async |conn| {
            use db_connector::schema::allowed_users::dsl as allowed_users;
            use db_connector::schema::recovery_tokens::dsl as recovery_tokens;
            use db_connector::schema::refresh_tokens::dsl as refresh_tokens;
            use db_connector::schema::users::dsl::*;
            use db_connector::schema::verification::dsl as verification;
            use db_connector::schema::wg_keys::dsl as wg_keys;

            if lock_user(conn, user_id).await?.email_change_pending() {
                return Err(Error::InvalidRecoveryToken);
            }
            let consumed = diesel::delete(
                recovery_tokens::recovery_tokens
                    .filter(recovery_tokens::id.eq(recovery_key))
                    .filter(recovery_tokens::user_id.eq(user_id))
                    .filter(recovery_tokens::created.ge(recovery_token_cutoff())),
            )
            .execute(conn)
            .await?;
            if consumed == 0 {
                return Err(Error::InvalidRecoveryToken);
            }
            diesel::delete(
                recovery_tokens::recovery_tokens.filter(recovery_tokens::user_id.eq(user_id)),
            )
            .execute(conn)
            .await?;
            diesel::delete(
                refresh_tokens::refresh_tokens.filter(refresh_tokens::user_id.eq(user_id)),
            )
            .execute(conn)
            .await?;

            // Grants before keys, the same order as `revoke_access`.
            let invalidated: Vec<Uuid> = if data.reused_secret {
                Vec::new()
            } else {
                let invalidated = diesel::update(
                    allowed_users::allowed_users.filter(allowed_users::user_id.eq(user_id)),
                )
                .set(allowed_users::valid.eq(false))
                .returning(allowed_users::charger_id)
                .get_results(conn)
                .await?;
                diesel::delete(wg_keys::wg_keys.filter(wg_keys::user_id.eq(user_id)))
                    .execute(conn)
                    .await?;
                invalidated
            };

            diesel::delete(verification::verification.filter(verification::user.eq(user_id)))
                .execute(conn)
                .await?;
            diesel::update(users.find(user_id))
                .set((
                    login_key.eq(new_hash),
                    login_salt.eq(&data.new_login_salt),
                    secret.eq(&data.new_encrypted_secret),
                    secret_nonce.eq(&data.new_secret_nonce),
                    secret_salt.eq(&data.new_secret_salt),
                    // The user proved control of the email address by clicking the
                    // link in the recovery email and submitting a new password.
                    // Verify the account so they can actually log in, even if they
                    // never completed the original email verification.
                    email_verified.eq(true),
                    old_email.eq::<Option<String>>(None),
                    old_delivery_email.eq::<Option<String>>(None),
                ))
                .execute(conn)
                .await?;
            Ok(invalidated)
        })
        .await?;
    drop(conn);

    for cid in invalidated {
        notify_state_change(cid, state.clone(), bridge_state.clone()).await;
    }

    Ok(HttpResponse::Ok())
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use actix_web::{
        cookie::Cookie,
        http::header::ContentType,
        test::{self, TestRequest},
        App,
    };
    use db_connector::{
        models::{allowed_users::AllowedUser, users::User, wg_keys::WgKey},
        test_connection_pool,
    };
    use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
    use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;
    use libsodium_sys::{
        crypto_box_SECRETKEYBYTES, crypto_secretbox_KEYBYTES, crypto_secretbox_MACBYTES,
        crypto_secretbox_NONCEBYTES, crypto_secretbox_easy, crypto_secretbox_open_easy,
    };

    use crate::{
        routes::{
            auth::{
                register::tests::{create_user, delete_user},
                start_recovery::tests::start_test_recovery,
            },
            user::{
                get_secret::tests::get_test_secret,
                tests::{generate_random_bytes_len, get_test_uuid, hash_test_key, TestUser},
            },
        },
        tests::{configure, create_test_bridge_state},
    };

    use super::{recovery, RecoverySchema};

    #[actix_web::test]
    async fn test_recover_reused_secret() {
        let secret = generate_random_bytes_len(crypto_box_SECRETKEYBYTES as usize);
        let (mut user, mail) = TestUser::random_with_secret(secret.clone()).await;
        user.login().await;
        let device = user.add_random_charger().await;
        let recovery_id = start_test_recovery(&mail).await;

        let new_login_salt = generate_random_bytes_len(48);
        let new_password = generate_random_bytes_len(48);
        let new_login_key = hash_test_key(&new_password, &new_login_salt, None);
        let new_secret_salt = generate_random_bytes_len(48);
        let new_secret_nonce = generate_random_bytes_len(crypto_secretbox_NONCEBYTES as usize);
        let secret_key = hash_test_key(
            &new_password,
            &new_secret_salt,
            Some(crypto_secretbox_KEYBYTES as usize),
        );
        let mut new_encrypted_secret =
            vec![0u8; (crypto_secretbox_MACBYTES + crypto_box_SECRETKEYBYTES) as usize];
        unsafe {
            if crypto_secretbox_easy(
                new_encrypted_secret.as_mut_ptr(),
                secret.as_ptr(),
                secret.len() as u64,
                new_secret_nonce.as_ptr(),
                secret_key.as_ptr(),
            ) != 0
            {
                panic!("Encrypting secret failed.");
            }
        }

        let body = RecoverySchema {
            recovery_key: recovery_id.to_string(),
            new_login_key,
            new_login_salt,
            new_encrypted_secret,
            new_secret_nonce,
            new_secret_salt,
            reused_secret: true,
        };

        let bridge_state = create_test_bridge_state(None);
        let uid = get_test_uuid(&user.mail).await.unwrap();
        let (_, mut updates) = bridge_state.state_update_clients.subscribe(uid).await;
        let (_, mut other_tab) = bridge_state.state_update_clients.subscribe(uid).await;
        let app = App::new()
            .configure(configure)
            .app_data(bridge_state)
            .service(recovery);
        let app = test::init_service(app).await;

        let req = TestRequest::post()
            .uri("/recovery")
            .set_json(body)
            .append_header(ContentType::json())
            .to_request();

        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);
        assert!(updates.try_recv().is_err());
        assert!(other_tab.try_recv().is_err());

        // "Logout user"
        user.access_token = None;
        user.password = new_password;
        let access_token = user.login().await.to_owned();

        let secret_resp = get_test_secret(&access_token).await;

        let secret_key = hash_test_key(
            &user.password,
            &secret_resp.secret_salt,
            Some(crypto_secretbox_KEYBYTES as usize),
        );
        let mut decrypted_secret = vec![0u8; crypto_box_SECRETKEYBYTES as usize];
        unsafe {
            if crypto_secretbox_open_easy(
                decrypted_secret.as_mut_ptr(),
                secret_resp.secret.as_ptr(),
                secret_resp.secret.len() as u64,
                secret_resp.secret_nonce.as_ptr(),
                secret_key.as_ptr(),
            ) != 0
            {
                panic!("Failed to decrypt secret")
            }
        }
        assert_eq!(decrypted_secret, secret);
        {
            use db_connector::schema::wg_keys::dsl::*;

            let uuid = uuid::Uuid::from_str(&device.uuid).unwrap();
            let pool = test_connection_pool();
            let mut conn = pool.get().await.unwrap();
            let res: Vec<WgKey> = wg_keys
                .filter(charger_id.eq(uuid))
                .select(WgKey::as_select())
                .load(&mut conn)
                .await
                .unwrap();
            assert_eq!(res.len(), 5);
        }
    }

    #[actix_web::test]
    async fn test_recover_new_secret() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;
        let second_device = user.add_random_charger().await;
        let (mut guest, _) = TestUser::random().await;
        guest.login().await;
        user.allow_user(
            &guest.mail,
            crate::routes::charger::allow_user::UserAuth::LoginKey(base64::Engine::encode(
                &base64::prelude::BASE64_STANDARD,
                guest.get_login_key().await,
            )),
            &device,
        )
        .await;
        let recovery_id = start_test_recovery(&mail).await;

        let new_secret = generate_random_bytes_len(crypto_box_SECRETKEYBYTES as usize);
        let new_login_salt = generate_random_bytes_len(48);
        let new_password = generate_random_bytes_len(48);
        let new_login_key = hash_test_key(&new_password, &new_login_salt, None);
        let new_secret_salt = generate_random_bytes_len(48);
        let new_secret_nonce = generate_random_bytes_len(crypto_secretbox_NONCEBYTES as usize);
        let secret_key = hash_test_key(
            &new_password,
            &new_secret_salt,
            Some(crypto_secretbox_KEYBYTES as usize),
        );
        let mut new_encrypted_secret =
            vec![0u8; (crypto_secretbox_MACBYTES + crypto_box_SECRETKEYBYTES) as usize];
        unsafe {
            if crypto_secretbox_easy(
                new_encrypted_secret.as_mut_ptr(),
                new_secret.as_ptr(),
                new_secret.len() as u64,
                new_secret_nonce.as_ptr(),
                secret_key.as_ptr(),
            ) != 0
            {
                panic!("Encrypting secret failed.");
            }
        }

        let body = RecoverySchema {
            recovery_key: recovery_id.to_string(),
            new_login_key,
            new_login_salt,
            new_encrypted_secret,
            new_secret_nonce,
            new_secret_salt,
            reused_secret: false,
        };

        let bridge_state = create_test_bridge_state(None);
        let uid = get_test_uuid(&user.mail).await.unwrap();
        let (_, mut updates) = bridge_state.state_update_clients.subscribe(uid).await;
        let (_, mut other_tab) = bridge_state.state_update_clients.subscribe(uid).await;
        let (_, mut guest_updates) = bridge_state
            .state_update_clients
            .subscribe(get_test_uuid(&guest.mail).await.unwrap())
            .await;
        let app = App::new()
            .configure(configure)
            .app_data(bridge_state)
            .service(recovery);
        let app = test::init_service(app).await;

        let req = TestRequest::post()
            .uri("/recovery")
            .set_json(body)
            .append_header(ContentType::json())
            .to_request();

        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);
        for receiver in [&mut updates, &mut other_tab] {
            let mut invalidated_ids = Vec::new();
            for _ in 0..2 {
                match receiver.try_recv().unwrap() {
                    crate::routes::charger::get_devices::StateUpdateMessage::StateChange {
                        charger,
                    } => {
                        assert!(!charger.valid);
                        invalidated_ids.push(charger.id);
                    }
                    _ => panic!("Recovery must update validity, not remove the device"),
                }
            }
            invalidated_ids.sort();
            let mut expected = vec![device.uuid.clone(), second_device.uuid.clone()];
            expected.sort();
            assert_eq!(invalidated_ids, expected);
            assert!(receiver.try_recv().is_err());
        }
        assert!(matches!(guest_updates.try_recv().unwrap(),
            crate::routes::charger::get_devices::StateUpdateMessage::StateChange { charger }
                if charger.id == device.uuid && charger.valid));
        assert!(guest_updates.try_recv().is_err());

        // "Logout user"
        user.access_token = None;
        user.password = new_password;
        let access_token = user.login().await.to_owned();

        let secret_resp = get_test_secret(&access_token).await;

        let secret_key = hash_test_key(
            &user.password,
            &secret_resp.secret_salt,
            Some(crypto_secretbox_KEYBYTES as usize),
        );
        let mut decrypted_secret = vec![0u8; crypto_box_SECRETKEYBYTES as usize];
        unsafe {
            if crypto_secretbox_open_easy(
                decrypted_secret.as_mut_ptr(),
                secret_resp.secret.as_ptr(),
                secret_resp.secret.len() as u64,
                secret_resp.secret_nonce.as_ptr(),
                secret_key.as_ptr(),
            ) != 0
            {
                panic!("Failed to decrypt secret")
            }
        }
        assert_eq!(decrypted_secret, new_secret);
        {
            use db_connector::schema::wg_keys::dsl::*;

            let uuid = uuid::Uuid::from_str(&device.uuid).unwrap();
            let pool = test_connection_pool();
            let mut conn = pool.get().await.unwrap();
            let res: Vec<WgKey> = wg_keys
                .filter(charger_id.eq(uuid))
                .filter(user_id.eq(uid))
                .select(WgKey::as_select())
                .load(&mut conn)
                .await
                .unwrap();
            assert_eq!(res.len(), 0);
            let guest_id = get_test_uuid(&guest.mail).await.unwrap();
            let guest_keys: i64 = wg_keys
                .filter(charger_id.eq(uuid))
                .filter(user_id.eq(guest_id))
                .count()
                .get_result(&mut conn)
                .await
                .unwrap();
            assert_eq!(guest_keys, 5);
        }
        {
            use db_connector::schema::allowed_users::dsl::*;

            let pool = test_connection_pool();
            let mail_for_conn = user.mail.clone();
            let user_uuid = get_test_uuid(&mail_for_conn).await.unwrap();
            let mut conn = pool.get().await.unwrap();
            let res: Vec<AllowedUser> = allowed_users
                .filter(user_id.eq(user_uuid))
                .filter(valid.eq(true))
                .select(AllowedUser::as_select())
                .load(&mut conn)
                .await
                .unwrap();
            assert_eq!(res.len(), 0);
        }
    }

    #[actix_web::test]
    async fn test_invalid_recovery_token_returns_clear_error() {
        let (_user, _mail) = TestUser::random().await;
        // Don't start recovery so the token stays unknown.
        let body = RecoverySchema {
            recovery_key: uuid::Uuid::new_v4().to_string(),
            new_login_key: vec![],
            new_login_salt: vec![],
            new_encrypted_secret: vec![],
            new_secret_nonce: vec![],
            new_secret_salt: vec![],
            reused_secret: true,
        };

        let app = App::new().configure(configure).service(recovery);
        let app = test::init_service(app).await;

        let req = TestRequest::post()
            .uri("/recovery")
            .set_json(body)
            .append_header(ContentType::json())
            .to_request();

        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 400);
        let body = test::read_body(resp).await;
        let body_str = String::from_utf8(body.to_vec()).unwrap();
        assert!(body_str.contains("Recovery token unknown"));
    }

    #[actix_web::test]
    async fn concurrent_recoveries_consume_token_once() {
        let (_user, mail) = TestUser::random().await;
        let recovery_id = start_test_recovery(&mail).await;

        let app = App::new().configure(configure).service(recovery);
        let app = test::init_service(app).await;

        let responses = futures_util::future::join_all((0..3).map(|_| {
            let body = RecoverySchema {
                recovery_key: recovery_id.to_string(),
                new_login_key: generate_random_bytes_len(48),
                new_login_salt: generate_random_bytes_len(48),
                new_encrypted_secret: generate_random_bytes_len(48),
                new_secret_nonce: generate_random_bytes_len(24),
                new_secret_salt: generate_random_bytes_len(48),
                reused_secret: true,
            };
            let req = TestRequest::post()
                .uri("/recovery")
                .set_json(body)
                .append_header(ContentType::json())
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

    #[actix_web::test]
    async fn recovery_ends_sessions_and_other_recovery_links() {
        use crate::routes::auth::jwt_refresh::jwt_refresh;
        use db_connector::models::recovery_tokens::RecoveryToken;
        use db_connector::schema::{authorization_tokens, recovery_tokens};

        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        user.create_authorization_token(false).await;
        let (mut other, _) = TestUser::random().await;
        other.login().await;
        let uid = get_test_uuid(&mail).await.unwrap();
        let recovery_id = start_test_recovery(&mail).await;
        let other_link = uuid::Uuid::new_v4();
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        diesel::insert_into(recovery_tokens::table)
            .values(RecoveryToken {
                id: other_link,
                user_id: uid,
                created: chrono::Utc::now().timestamp(),
            })
            .execute(&mut conn)
            .await
            .unwrap();

        let app = App::new()
            .configure(configure)
            .service(recovery)
            .service(jwt_refresh);
        let app = test::init_service(app).await;

        for (link, status) in [(recovery_id, 200), (other_link, 400)] {
            let req = TestRequest::post()
                .uri("/recovery")
                .set_json(RecoverySchema {
                    recovery_key: link.to_string(),
                    new_login_key: generate_random_bytes_len(48),
                    new_login_salt: generate_random_bytes_len(48),
                    new_encrypted_secret: generate_random_bytes_len(48),
                    new_secret_nonce: generate_random_bytes_len(24),
                    new_secret_salt: generate_random_bytes_len(48),
                    reused_secret: true,
                })
                .to_request();
            assert_eq!(test::call_service(&app, req).await.status(), status);
        }

        for (token, status) in [
            (user.get_refresh_token(), 401),
            (other.get_refresh_token(), 200),
        ] {
            let req = TestRequest::get()
                .uri("/jwt_refresh")
                .cookie(Cookie::new("refresh_token", token))
                .to_request();
            assert_eq!(test::call_service(&app, req).await.status(), status);
        }

        let authorization_tokens: i64 = authorization_tokens::table
            .filter(authorization_tokens::user_id.eq(uid))
            .count()
            .get_result(&mut conn)
            .await
            .unwrap();
        assert_eq!(authorization_tokens, 1);
    }

    #[actix_web::test]
    async fn no_recovery_through_pending_email_change() {
        use crate::routes::auth::start_recovery::start_recovery;
        use db_connector::models::recovery_tokens::RecoveryToken;
        use db_connector::schema::{recovery_tokens, users};

        let (_user, mail) = TestUser::random().await;
        let uid = get_test_uuid(&mail).await.unwrap();
        let previous_mail = format!("previous_{mail}");
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        diesel::update(users::table.find(uid))
            .set((
                users::old_email.eq(Some(&previous_mail)),
                users::old_delivery_email.eq(Some(&previous_mail)),
                users::email_verified.eq(false),
            ))
            .execute(&mut conn)
            .await
            .unwrap();
        let before: User = users::table
            .find(uid)
            .select(User::as_select())
            .get_result(&mut conn)
            .await
            .unwrap();

        let app = App::new()
            .configure(configure)
            .service(start_recovery)
            .service(recovery);
        let app = test::init_service(app).await;
        let req = TestRequest::get()
            .uri(&format!("/start_recovery?email={mail}"))
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .to_request();
        assert_eq!(test::call_service(&app, req).await.status(), 200);
        let issued: i64 = recovery_tokens::table
            .filter(recovery_tokens::user_id.eq(uid))
            .count()
            .get_result(&mut conn)
            .await
            .unwrap();
        assert_eq!(issued, 0);

        let token = RecoveryToken {
            id: uuid::Uuid::new_v4(),
            user_id: uid,
            created: chrono::Utc::now().timestamp(),
        };
        diesel::insert_into(recovery_tokens::table)
            .values(&token)
            .execute(&mut conn)
            .await
            .unwrap();
        let req = TestRequest::post()
            .uri("/recovery")
            .set_json(RecoverySchema {
                recovery_key: token.id.to_string(),
                new_login_key: generate_random_bytes_len(48),
                new_login_salt: generate_random_bytes_len(48),
                new_encrypted_secret: generate_random_bytes_len(48),
                new_secret_nonce: generate_random_bytes_len(24),
                new_secret_salt: generate_random_bytes_len(48),
                reused_secret: true,
            })
            .to_request();
        assert_eq!(test::call_service(&app, req).await.status(), 400);

        let after: User = users::table
            .find(uid)
            .select(User::as_select())
            .get_result(&mut conn)
            .await
            .unwrap();
        assert_eq!(after, before);
    }

    #[actix_web::test]
    async fn test_recovery_verifies_unverified_account() {
        // A user that registered but never verified their email must end up
        // verified after completing the password-recovery flow, so they can
        // actually log in.
        let mail = "recovery_verify@test.invalid";
        let _login_key = create_user(mail).await;
        crate::defer_async!(delete_user(mail));

        {
            use db_connector::schema::users::dsl::*;
            use db_connector::test_connection_pool;
            use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};

            let pool = test_connection_pool();
            let mut conn = pool.get().await.unwrap();
            let mail_owned = mail.to_string();
            let u: User = users
                .filter(email.eq(mail_owned))
                .select(User::as_select())
                .get_result(&mut conn)
                .await
                .unwrap();
            assert!(!u.email_verified, "user should start out unverified");
        }

        let recovery_id = start_test_recovery(mail).await;

        let new_secret = generate_random_bytes_len(crypto_box_SECRETKEYBYTES as usize);
        let new_login_salt = generate_random_bytes_len(48);
        let new_password = generate_random_bytes_len(48);
        let new_login_key = hash_test_key(&new_password, &new_login_salt, None);
        let new_secret_salt = generate_random_bytes_len(48);
        let new_secret_nonce = generate_random_bytes_len(crypto_secretbox_NONCEBYTES as usize);
        let secret_key = hash_test_key(
            &new_password,
            &new_secret_salt,
            Some(crypto_secretbox_KEYBYTES as usize),
        );
        let mut new_encrypted_secret =
            vec![0u8; (crypto_secretbox_MACBYTES + crypto_box_SECRETKEYBYTES) as usize];
        unsafe {
            if crypto_secretbox_easy(
                new_encrypted_secret.as_mut_ptr(),
                new_secret.as_ptr(),
                new_secret.len() as u64,
                new_secret_nonce.as_ptr(),
                secret_key.as_ptr(),
            ) != 0
            {
                panic!("Encrypting secret failed.");
            }
        }

        let body = RecoverySchema {
            recovery_key: recovery_id.to_string(),
            new_login_key,
            new_login_salt,
            new_encrypted_secret,
            new_secret_nonce,
            new_secret_salt,
            reused_secret: false,
        };

        let app = App::new().configure(configure).service(recovery);
        let app = test::init_service(app).await;

        let req = TestRequest::post()
            .uri("/recovery")
            .set_json(body)
            .append_header(ContentType::json())
            .to_request();

        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);

        {
            use db_connector::schema::users::dsl::*;
            use db_connector::test_connection_pool;
            use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};

            let pool = test_connection_pool();
            let mut conn = pool.get().await.unwrap();
            let mail_owned = mail.to_string();
            let u: User = users
                .filter(email.eq(mail_owned))
                .select(User::as_select())
                .get_result(&mut conn)
                .await
                .unwrap();
            assert!(u.email_verified, "user should be verified after recovery");
        }
    }
}

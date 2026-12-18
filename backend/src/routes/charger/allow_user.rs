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

use actix_web::{error::ErrorBadRequest, put, web, HttpRequest, HttpResponse, Responder};
use base64::Engine;
use db_connector::models::allowed_users::AllowedUser;
use diesel::{ExpressionMethods, OptionalExtension, QueryDsl};
use diesel_async::{AsyncConnection, RunQueryDsl as _};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    error::Error,
    rate_limit::ChargerRateLimiter,
    routes::{
        auth::login::{validate_password, FindBy},
        user::get_user_id,
    },
    udp_server::management::{cancel_user_removal, prompt_charger_to_remove_user},
    utils::{
        check_auth_token, consume_auth_token, get_charger_from_db, get_connection, lock_charger,
        lock_user, notify_state_change_locked, parse_uuid,
    },
    AppState, BridgeState,
};

use super::add::{add_wg_keys, password_matches, Keys};

#[derive(Debug, Deserialize, Serialize, Clone, ToSchema)]
pub enum UserAuth {
    LoginKey(String),
    AuthToken(String),
}

#[derive(Serialize, ToSchema, Deserialize)]
struct AllowUserResponse {
    user_id: String,
}

#[derive(Debug, Deserialize, Serialize, ToSchema, Clone)]
pub struct AllowUserSchema {
    charger_id: String,
    charger_password: String,
    email: Option<String>,
    user_uuid: Option<String>,
    user_auth: UserAuth,
    wg_keys: [Keys; 5],
    #[schema(value_type = Vec<u32>)]
    charger_name: String,
    note: String,
}

/// Check the user's credentials without consuming anything. Returns the
/// validated login key hash, which must still match when the grant is written.
async fn authenticate_user(
    uid: uuid::Uuid,
    auth: &UserAuth,
    state: &web::Data<AppState>,
) -> actix_web::Result<Option<String>> {
    match auth {
        UserAuth::LoginKey(key) => {
            let key = match base64::engine::general_purpose::STANDARD.decode(key) {
                Ok(v) => v,
                Err(_) => return Err(ErrorBadRequest("login_key is wrong base64")),
            };
            let user = validate_password(&key, FindBy::Uuid(uid), state).await?;
            Ok(Some(user.login_key))
        }
        UserAuth::AuthToken(token) => {
            let mut conn = get_connection(state).await?;
            check_auth_token(&mut conn, token, uid).await?;
            Ok(None)
        }
    }
}

/// Add a user using device credentials and the target user's login key or authorization token.
#[utoipa::path(
    request_body = AllowUserSchema,
    responses(
        (status = 200, description = "Allowing the user to access the charger was successful."),
        (status = 400, description = "The user does not exist.")
    )
)]
#[put("/allow_user")]
pub async fn allow_user(
    state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'_>>,
    allow_user: web::Json<AllowUserSchema>,
    rate_limiter: web::Data<ChargerRateLimiter>,
    req: HttpRequest,
) -> Result<impl Responder, actix_web::Error> {
    rate_limiter.check(allow_user.charger_id.clone(), &req)?;

    let cid = parse_uuid(&allow_user.charger_id)?;

    let device = get_charger_from_db(cid, &state).await?;

    if !password_matches(
        &allow_user.charger_password,
        &device.password,
        &state.hasher,
    )
    .await?
    {
        return Err(Error::Unauthorized.into());
    }

    let allowed_uuid = if let Some(uuid) = allow_user.user_uuid.clone() {
        parse_uuid(&uuid)?
    } else if let Some(email) = allow_user.email.clone() {
        get_user_id(&state, FindBy::Email(email)).await?
    } else {
        return Err(ErrorBadRequest("No user_uuid or email provided"));
    };
    let login_key = authenticate_user(allowed_uuid, &allow_user.user_auth, &state).await?;

    let allow_user = allow_user.into_inner();
    // Hold the update lock from the transaction through the notification, so
    // a concurrent removal cannot announce itself or queue a RemoveUser for
    // the charger after this grant. Like all holders, take it before a pool
    // connection.
    let ordering = bridge_state
        .state_update_clients
        .lock_charger_updates(cid)
        .await;
    let mut conn = get_connection(&state).await?;
    // Discovery flushes queued commands without this lock, so withdraw a
    // queued RemoveUser before the grant can commit.
    let cancelled = cancel_user_removal(&bridge_state, cid, allowed_uuid).await;
    let granted = conn
        .transaction::<_, Error, _>(async |conn| {
            use db_connector::schema::allowed_users::dsl::*;
            use db_connector::schema::wg_keys::dsl as wg_keys;

            let user = lock_user(conn, allowed_uuid).await?;
            if let Some(key) = &login_key {
                if user.login_key != *key {
                    return Err(Error::WrongCredentials);
                }
            }
            if let UserAuth::AuthToken(token) = &allow_user.user_auth {
                consume_auth_token(conn, token, allowed_uuid).await?;
            }

            let charger = lock_charger(conn, cid).await.map_err(|err| match err {
                Error::ChargerDoesNotExist => Error::WrongCredentials,
                err => err,
            })?;
            if charger.password != device.password {
                return Err(Error::Unauthorized);
            }

            let previous_added_at = allowed_users
                .filter(user_id.eq(allowed_uuid))
                .filter(charger_id.eq(cid))
                .select(added_at)
                .first::<Option<chrono::NaiveDateTime>>(conn)
                .await
                .optional()?;
            diesel::delete(
                allowed_users
                    .filter(user_id.eq(allowed_uuid))
                    .filter(charger_id.eq(cid)),
            )
            .execute(conn)
            .await?;
            diesel::delete(
                wg_keys::wg_keys
                    .filter(wg_keys::user_id.eq(allowed_uuid))
                    .filter(wg_keys::charger_id.eq(cid)),
            )
            .execute(conn)
            .await?;

            let u = AllowedUser {
                id: uuid::Uuid::new_v4(),
                user_id: allowed_uuid,
                charger_id: cid,
                charger_uid: charger.uid,
                valid: true,
                name: Some(allow_user.charger_name.clone()),
                note: Some(allow_user.note.clone()),
                added_at: previous_added_at.unwrap_or_else(|| Some(chrono::Utc::now().naive_utc())),
            };
            diesel::insert_into(allowed_users)
                .values(u)
                .execute(conn)
                .await?;

            add_wg_keys(conn, cid, allowed_uuid, &allow_user.wg_keys).await
        })
        .await;
    drop(conn);

    if granted.is_err() && cancelled {
        prompt_charger_to_remove_user(&bridge_state, cid, allowed_uuid).await;
    }
    granted?;
    notify_state_change_locked(cid, &state, &bridge_state, &ordering).await;
    drop(ordering);

    Ok(HttpResponse::Ok().json(AllowUserResponse {
        user_id: allowed_uuid.to_string(),
    }))
}

#[cfg(test)]
pub mod tests {
    use std::str::FromStr;

    use super::*;
    use actix_web::{test, App};
    use base64::prelude::BASE64_STANDARD;
    use db_connector::test_connection_pool;
    use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
    use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;
    use rand::distr::{Alphanumeric, SampleString};

    use crate::{
        routes::{
            charger::{add::tests::generate_random_keys, tests::TestCharger},
            user::tests::{get_test_uuid, random_positive_charger_id, TestUser},
        },
        tests::configure,
    };

    pub async fn add_allowed_test_user(email: &str, user_auth: UserAuth, charger: &TestCharger) {
        let app = App::new().configure(configure).service(allow_user);
        let app = test::init_service(app).await;

        let body = AllowUserSchema {
            charger_id: charger.uuid.to_string(),
            user_auth,
            email: Some(email.to_string()),
            user_uuid: None,
            charger_password: charger.password.clone(),
            wg_keys: generate_random_keys(),
            charger_name: String::new(),
            note: String::new(),
        };
        let req = test::TestRequest::put()
            .uri("/allow_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(body)
            .to_request();
        let resp = test::call_service(&app, req).await;
        println!("{}", resp.status());
        println!("{:?}", resp.response().body());
        assert!(resp.status().is_success());
    }

    #[actix_web::test]
    async fn test_allow_users() {
        let (user2, _) = TestUser::random().await;
        let (mut user1, _) = TestUser::random().await;

        let device_uid = random_positive_charger_id();
        user1.login().await.to_string();
        let device = user1.add_charger(device_uid).await;

        let app = App::new().configure(configure).service(allow_user);
        let app = test::init_service(app).await;

        let allow = AllowUserSchema {
            charger_id: device.uuid,
            user_auth: UserAuth::LoginKey(BASE64_STANDARD.encode(user2.get_login_key().await)),
            email: Some(user2.mail.to_owned()),
            user_uuid: None,
            charger_password: device.password,
            wg_keys: generate_random_keys(),
            charger_name: String::new(),
            note: String::new(),
        };
        let req = test::TestRequest::put()
            .uri("/allow_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(allow)
            .to_request();
        let resp = test::call_service(&app, req).await;

        assert!(resp.status().is_success());
        let body: AllowUserResponse = test::read_body_json(resp).await;
        assert_eq!(
            body.user_id,
            get_test_uuid(&user2.mail).await.unwrap().to_string()
        );
    }

    #[actix_web::test]
    async fn test_allow_users_auth_token() {
        let (mut user2, _) = TestUser::random().await;
        let (mut user1, _) = TestUser::random().await;

        let device_uid = random_positive_charger_id();
        user1.login().await;
        let device = user1.add_charger(device_uid).await;

        user2.login().await;
        let auth_token = user2.create_authorization_token(true).await;

        let app = App::new().configure(configure).service(allow_user);
        let app = test::init_service(app).await;

        let allow = AllowUserSchema {
            charger_id: device.uuid,
            user_auth: UserAuth::AuthToken(auth_token.token),
            email: Some(user2.mail.to_owned()),
            user_uuid: None,
            charger_password: device.password,
            wg_keys: generate_random_keys(),
            charger_name: String::new(),
            note: String::new(),
        };
        let req = test::TestRequest::put()
            .uri("/allow_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(allow)
            .to_request();
        let resp = test::call_service(&app, req).await;

        assert!(resp.status().is_success());
        let body: AllowUserResponse = test::read_body_json(resp).await;
        assert_eq!(
            body.user_id,
            get_test_uuid(&user2.mail).await.unwrap().to_string()
        );
    }

    #[actix_web::test]
    async fn test_allow_wrong_credentials() {
        let (user2, _) = TestUser::random().await;
        let (mut user1, _) = TestUser::random().await;

        let device_uid = random_positive_charger_id();
        user1.login().await.to_string();
        let device = user1.add_charger(device_uid).await;

        let app = App::new().configure(configure).service(allow_user);
        let app = test::init_service(app).await;

        let allow = AllowUserSchema {
            charger_id: device.uuid,
            user_auth: UserAuth::LoginKey(BASE64_STANDARD.encode(user2.get_login_key().await)),
            email: Some(user2.mail.to_owned()),
            user_uuid: None,
            charger_password: Alphanumeric.sample_string(&mut rand::rng(), 32),
            wg_keys: generate_random_keys(),
            charger_name: String::new(),
            note: String::new(),
        };
        let req = test::TestRequest::put()
            .uri("/allow_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(allow)
            .to_request();
        let resp = test::call_service(&app, req).await;

        assert_eq!(resp.status(), 401);
    }

    #[actix_web::test]
    async fn test_allow_users_non_existing() {
        let (mut user, _) = TestUser::random().await;

        let device_uid = random_positive_charger_id();
        user.login().await.to_string();
        let device = user.add_charger(device_uid).await;

        let app = App::new().configure(configure).service(allow_user);
        let app = test::init_service(app).await;

        let allow = AllowUserSchema {
            charger_id: device.uuid,
            user_auth: UserAuth::LoginKey(BASE64_STANDARD.encode(Vec::new())),
            email: Some(uuid::Uuid::new_v4().to_string()),
            user_uuid: None,
            charger_password: String::new(),
            wg_keys: generate_random_keys(),
            charger_name: String::new(),
            note: String::new(),
        };
        let req = test::TestRequest::put()
            .uri("/allow_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(allow)
            .to_request();
        let resp = test::call_service(&app, req).await;

        assert!(resp.status().is_client_error());
    }

    #[actix_web::test]
    async fn test_allow_already_allowed_user() {
        let (mut user, _) = TestUser::random().await;
        let (user2, _) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;

        let app = App::new().configure(configure).service(allow_user);
        let app = test::init_service(app).await;

        let allow = AllowUserSchema {
            charger_id: device.uuid.clone(),
            user_auth: UserAuth::LoginKey(BASE64_STANDARD.encode(user2.get_login_key().await)),
            email: Some(user2.mail.to_owned()),
            user_uuid: None,
            charger_password: device.password.clone(),
            wg_keys: generate_random_keys(),
            charger_name: String::new(),
            note: String::new(),
        };
        let req = test::TestRequest::put()
            .uri("/allow_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(allow)
            .to_request();
        let resp = test::call_service(&app, req).await;

        assert!(resp.status().is_success());

        let allow = AllowUserSchema {
            charger_id: device.uuid.clone(),
            user_auth: UserAuth::LoginKey(BASE64_STANDARD.encode(user2.get_login_key().await)),
            email: Some(user2.mail.to_owned()),
            user_uuid: None,
            charger_password: device.password.clone(),
            wg_keys: generate_random_keys(),
            charger_name: String::new(),
            note: String::new(),
        };
        let req = test::TestRequest::put()
            .uri("/allow_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(allow)
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let user2_uuid = get_test_uuid(&user2.mail).await.unwrap();
        let device_uuid_parsed = uuid::Uuid::from_str(&device.uuid).unwrap();
        let users: Vec<AllowedUser> = {
            use db_connector::schema::allowed_users::dsl::*;

            allowed_users
                .filter(user_id.eq(user2_uuid))
                .filter(charger_id.eq(device_uuid_parsed))
                .select(AllowedUser::as_select())
                .load::<AllowedUser>(&mut conn)
                .await
                .unwrap()
        };

        assert_eq!(users.len(), 1);
    }

    #[actix_web::test]
    async fn test_allow_users_by_uuid() {
        let (user2, _) = TestUser::random().await;
        let (mut user1, _) = TestUser::random().await;

        let device_uid = random_positive_charger_id();
        user1.login().await.to_string();
        let device = user1.add_charger(device_uid).await;

        let app = App::new().configure(configure).service(allow_user);
        let app = test::init_service(app).await;

        let allow = AllowUserSchema {
            charger_id: device.uuid,
            user_auth: UserAuth::LoginKey(BASE64_STANDARD.encode(user2.get_login_key().await)),
            email: None,
            user_uuid: Some(get_test_uuid(&user2.mail).await.unwrap().to_string()),
            charger_password: device.password,
            wg_keys: generate_random_keys(),
            charger_name: String::new(),
            note: String::new(),
        };
        let req = test::TestRequest::put()
            .uri("/allow_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(allow)
            .to_request();
        let resp = test::call_service(&app, req).await;

        assert!(resp.status().is_success());
        let body: AllowUserResponse = test::read_body_json(resp).await;
        assert_eq!(
            body.user_id,
            get_test_uuid(&user2.mail).await.unwrap().to_string()
        );
    }
}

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

use actix_web::{delete, rt, web, HttpResponse, Responder};
use diesel::{ExpressionMethods, QueryDsl};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl as _};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    error::Error,
    routes::charger::has_access,
    udp_server::management::prompt_charger_to_remove_user,
    utils::{delete_charger_records, get_connection, lock_charger, parse_uuid, revoke_access},
    AppState, BridgeState,
};

#[derive(Debug, Deserialize, Serialize, ToSchema)]
pub struct DeleteChargerSchema {
    charger: String,
}

pub async fn remove_charger_from_state(charger: uuid::Uuid, state: &web::Data<BridgeState<'_>>) {
    let socket = {
        let mut map = state.device_management_map_with_id.lock().await;
        map.remove(&charger)
    };

    if let Some(socket) = socket {
        let remote_address = socket.lock().await.get_remote_address();
        let mut map = state.device_management_map.lock().await;
        if map
            .get(&remote_address)
            .is_some_and(|current| std::sync::Arc::ptr_eq(current, &socket))
        {
            map.remove(&remote_address);
        }
    }
}

pub(crate) async fn is_last_user(
    conn: &mut AsyncPgConnection,
    cid: uuid::Uuid,
) -> Result<bool, Error> {
    use db_connector::schema::allowed_users::dsl::*;

    let count: i64 = allowed_users
        .filter(charger_id.eq(cid))
        .count()
        .get_result(conn)
        .await?;
    Ok(count == 1)
}

#[utoipa::path(
    context_path = "/charger",
    request_body = DeleteChargerSchema,
    responses(
        (status = 200, description = "Deletion was successful."),
        (status = 401, description = "Access JWT is missing/invalid or the user has no access to the charger.")
    ),
    security(
        ("jwt" = [])
    )
)]
#[delete("/remove")]
pub async fn remove(
    state: web::Data<AppState>,
    user_id: crate::models::uuid::Uuid,
    data: web::Json<DeleteChargerSchema>,
    bridge_state: web::Data<BridgeState<'static>>,
) -> Result<impl Responder, actix_web::Error> {
    let device_id = parse_uuid(&data.charger)?;
    let removed_user: uuid::Uuid = user_id.into();

    // Detached, so a dropped request cannot commit the removal without the
    // charger and clients being told.
    rt::spawn(remove_access(state, bridge_state, device_id, removed_user))
        .await
        .map_err(|_| Error::InternalError)??;

    Ok(HttpResponse::Ok())
}

async fn remove_access(
    state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'static>>,
    device_id: uuid::Uuid,
    removed_user: uuid::Uuid,
) -> actix_web::Result<()> {
    // Grants hold this lock from their transaction through their notification.
    // Holding it until the removal was announced keeps a concurrent regrant
    // from being followed by a stale RemoveUser or DeviceRemoved.
    let ordering = bridge_state
        .state_update_clients
        .lock_charger_updates(device_id)
        .await;

    let mut conn = get_connection(&state).await?;
    let charger_deleted = conn
        .transaction::<_, Error, _>(async |conn| {
            lock_charger(conn, device_id)
                .await
                .map_err(|err| match err {
                    Error::ChargerDoesNotExist => Error::Unauthorized,
                    err => err,
                })?;
            if !has_access(conn, removed_user, device_id).await? {
                return Err(Error::Unauthorized);
            }

            if is_last_user(conn, device_id).await? {
                delete_charger_records(conn, device_id).await?;
                Ok(true)
            } else {
                revoke_access(conn, device_id, &[removed_user]).await?;
                Ok(false)
            }
        })
        .await?;
    drop(conn);

    prompt_charger_to_remove_user(&bridge_state, device_id, removed_user).await;
    if charger_deleted {
        remove_charger_from_state(device_id, &bridge_state).await;
    }

    bridge_state
        .state_update_clients
        .send_device_removed_locked(&ordering, device_id, [removed_user])
        .await;
    drop(ordering);

    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use core::panic;
    use std::str::FromStr;

    use super::*;
    use actix_web::{cookie::Cookie, test, App};
    use base64::{prelude::BASE64_STANDARD, Engine};
    use db_connector::test_connection_pool;
    use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;

    use crate::{
        middleware::jwt::JwtMiddleware,
        routes::{
            charger::allow_user::UserAuth,
            user::tests::{get_test_uuid, random_positive_charger_id, TestUser},
        },
        tests::configure,
    };

    pub async fn remove_test_keys(mail: &str) -> anyhow::Result<()> {
        use db_connector::schema::wg_keys::dsl::*;

        let uid = get_test_uuid(mail).await?;
        let pool = test_connection_pool();
        let mut conn = pool.get().await.map_err(|e| anyhow::anyhow!("{e}"))?;
        diesel::delete(wg_keys.filter(user_id.eq(uid)))
            .execute(&mut conn)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        Ok(())
    }

    pub async fn remove_allowed_test_users(uuid: &str) {
        use db_connector::schema::allowed_users::dsl::*;

        let device_id = uuid::Uuid::from_str(uuid).unwrap();
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        diesel::delete(allowed_users.filter(charger_id.eq(device_id)))
            .execute(&mut conn)
            .await
            .unwrap();
    }

    pub async fn remove_test_device(device_id: &str) {
        let device_id = uuid::Uuid::from_str(device_id).unwrap();
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        {
            use db_connector::schema::wg_keys::dsl as wg_keys;

            diesel::delete(wg_keys::wg_keys.filter(wg_keys::charger_id.eq(device_id)))
                .execute(&mut conn)
                .await
                .unwrap();
        }
        {
            use db_connector::schema::allowed_users::dsl as allowed_users;

            diesel::delete(
                allowed_users::allowed_users.filter(allowed_users::charger_id.eq(device_id)),
            )
            .execute(&mut conn)
            .await
            .unwrap();
        }
        {
            use db_connector::schema::chargers::dsl as chargers;
            diesel::delete(chargers::chargers.filter(chargers::id.eq(device_id)))
                .execute(&mut conn)
                .await
                .unwrap();
        }
    }

    async fn get_allowed_users_count(charger_id: uuid::Uuid) -> i64 {
        use db_connector::schema::allowed_users::dsl as allowed_users;

        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        allowed_users::allowed_users
            .filter(allowed_users::charger_id.eq(charger_id))
            .count()
            .get_result(&mut conn)
            .await
            .unwrap()
    }

    async fn get_wg_key_count(charger_id: uuid::Uuid) -> i64 {
        use db_connector::schema::wg_keys::dsl as wg_keys;

        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        wg_keys::wg_keys
            .filter(wg_keys::charger_id.eq(charger_id))
            .count()
            .get_result(&mut conn)
            .await
            .unwrap()
    }

    #[actix_web::test]
    async fn test_valid_remove() {
        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(remove);
        let app = test::init_service(app).await;

        let (mut user, _) = TestUser::random().await;
        let token = user.login().await.to_owned();
        let device = user.add_random_charger().await;

        let schema = DeleteChargerSchema {
            charger: device.uuid.to_string(),
        };
        let req = test::TestRequest::delete()
            .uri("/remove")
            .cookie(Cookie::new("access_token", token))
            .set_json(schema)
            .to_request();
        match test::try_call_service(&app, req).await {
            Ok(resp) => {
                println!("{resp:?}");
                println!("{:?}", resp.response().body());
                assert!(resp.status().is_success());
            }
            Err(err) => {
                panic!("test valid delete failed: {:?}", err);
            }
        }

        let device_id = uuid::Uuid::from_str(&device.uuid).unwrap();

        assert_eq!(0, get_allowed_users_count(device_id).await);
        assert_eq!(0, get_wg_key_count(device_id).await);
    }

    #[actix_web::test]
    async fn test_valid_remove_with_allowed_user() {
        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(remove);
        let app = test::init_service(app).await;

        let (user1, _) = TestUser::random().await;
        let (mut user2, _) = TestUser::random().await;
        let token = user2.login().await.to_owned();
        let device = user2.add_random_charger().await;
        user2
            .allow_user(
                &user1.mail,
                UserAuth::LoginKey(BASE64_STANDARD.encode(user1.get_login_key().await)),
                &device,
            )
            .await;

        let device_id = uuid::Uuid::from_str(&device.uuid).unwrap();
        let body = DeleteChargerSchema {
            charger: device.uuid,
        };
        let req = test::TestRequest::delete()
            .uri("/remove")
            .cookie(Cookie::new("access_token", token))
            .set_json(body)
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        assert_eq!(1, get_allowed_users_count(device_id).await);
        assert_eq!(5, get_wg_key_count(device_id).await);
    }

    #[actix_web::test]
    async fn concurrent_removals_by_last_users_delete_the_charger() {
        use db_connector::schema::chargers::dsl as chargers;

        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(remove);
        let app = test::init_service(app).await;

        let (mut user1, _) = TestUser::random().await;
        let (mut user2, _) = TestUser::random().await;
        let token1 = user1.login().await.to_owned();
        let token2 = user2.login().await.to_owned();
        let device = user2.add_random_charger().await;
        user2
            .allow_user(
                &user1.mail,
                UserAuth::LoginKey(BASE64_STANDARD.encode(user1.get_login_key().await)),
                &device,
            )
            .await;
        let device_id = uuid::Uuid::from_str(&device.uuid).unwrap();

        let responses = futures_util::future::join_all([token1, token2].map(|token| {
            let req = test::TestRequest::delete()
                .uri("/remove")
                .cookie(Cookie::new("access_token", token))
                .set_json(DeleteChargerSchema {
                    charger: device.uuid.clone(),
                })
                .to_request();
            test::call_service(&app, req)
        }))
        .await;
        assert!(responses.iter().all(|resp| resp.status().is_success()));

        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let chargers_left: i64 = chargers::chargers
            .filter(chargers::id.eq(device_id))
            .count()
            .get_result(&mut conn)
            .await
            .unwrap();
        assert_eq!(chargers_left, 0);
        assert_eq!(get_allowed_users_count(device_id).await, 0);
    }

    #[actix_web::test]
    async fn test_unowned_charger_remove() {
        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(remove);
        let app = test::init_service(app).await;

        let (mut user1, _) = TestUser::random().await;
        let email = user1.get_mail().to_owned();
        let (mut user2, _) = TestUser::random().await;
        let device_uid = random_positive_charger_id();
        user2.login().await;
        let device = user2.add_charger(device_uid).await;
        user2
            .allow_user(
                &email,
                UserAuth::LoginKey(BASE64_STANDARD.encode(user1.get_login_key().await)),
                &device,
            )
            .await;
        let token = user1.login().await;

        let body = DeleteChargerSchema {
            charger: device.uuid.clone(),
        };
        let req = test::TestRequest::delete()
            .uri("/remove")
            .set_json(body)
            .cookie(Cookie::new("access_token", token))
            .to_request();
        let resp = test::try_call_service(&app, req).await.unwrap();

        println!("{resp:?}");
        assert!(resp.status().is_success());

        let device_id = uuid::Uuid::from_str(&device.uuid).unwrap();
        assert_eq!(1, get_allowed_users_count(device_id).await);
        assert_eq!(5, get_wg_key_count(device_id).await);
    }

    #[actix_web::test]
    async fn test_not_allowed_charger_remove() {
        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(remove);
        let app = test::init_service(app).await;

        let (mut user1, _) = TestUser::random().await;
        let (mut user2, _) = TestUser::random().await;
        let device_uid = random_positive_charger_id();
        user2.login().await;
        let device = user2.add_charger(device_uid).await;
        let token = user1.login().await;

        let body = DeleteChargerSchema {
            charger: device.uuid,
        };
        let req = test::TestRequest::delete()
            .uri("/remove")
            .set_json(body)
            .cookie(Cookie::new("access_token", token))
            .to_request();
        let resp = test::try_call_service(&app, req).await.unwrap();

        println!("{resp:?}");
        assert!(resp.status().is_client_error());
        assert!(resp.status().as_u16() == 401);
    }
}

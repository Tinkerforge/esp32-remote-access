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

use actix_web::{get, web, HttpResponse, Responder};
use db_connector::models::{chargers::Charger, users::User};
use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
use diesel_async::RunQueryDsl as _;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{error::Error, utils::get_connection, AppState};

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct UserInfo {
    pub id: String,
    pub name: String,
    pub email: String,
    pub has_old_charger: bool,
}

/// Get information about the currently logged in user.
#[utoipa::path(
    context_path = "/user",
    responses(
        (status = 200, description = "", body = UserInfo),
        (status = 400, description = "The account referenced by the access JWT no longer exists.")
    ),
    security(
        ("jwt" = [])
    )
)]
#[get("/me")]
async fn me(
    state: web::Data<AppState>,
    id: crate::models::uuid::Uuid,
) -> Result<impl Responder, actix_web::Error> {
    use db_connector::schema::allowed_users::dsl as au;
    use db_connector::schema::chargers::dsl as c;
    use db_connector::schema::users::dsl as u;

    let id: uuid::Uuid = id.into();
    let mut conn = get_connection(&state).await?;
    let (user, devices) = conn
        .build_transaction()
        .repeatable_read()
        .read_only()
        .run(async |conn| {
            let user: User = u::users
                .find(id)
                .select(User::as_select())
                .get_result(conn)
                .await
                .map_err(|err| match err {
                    diesel::result::Error::NotFound => Error::UserDoesNotExist,
                    err => err.into(),
                })?;
            let devices: Vec<Charger> = au::allowed_users
                .inner_join(c::chargers)
                .filter(au::user_id.eq(id))
                .select(Charger::as_select())
                .load(conn)
                .await?;
            Ok::<_, Error>((user, devices))
        })
        .await?;
    drop(conn);

    let mut has_old_charger = false;
    for device in devices.into_iter() {
        if let Ok(version) = semver::Version::parse(&device.firmware_version) {
            let required_version = semver::Version::new(2, 6, 7);
            if device.device_type.is_none() && version < required_version {
                has_old_charger = true;
            }
        }
    }

    let response = UserInfo {
        id: user.id.to_string(),
        name: user.name,
        email: user.email,
        has_old_charger,
    };
    Ok(HttpResponse::Ok().json(response))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use actix_web::{cookie::Cookie, test, App};
    use db_connector::models::users::User;
    use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;

    use crate::{
        defer_async,
        routes::auth::{
            login::tests::verify_and_login_user,
            register::tests::{create_user, delete_user},
        },
        tests::configure,
    };

    pub async fn get_test_user(mail: &str) -> User {
        use db_connector::schema::users::dsl::*;

        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.expect("Failed to get db connection");
        let mail_owned = mail.to_string();
        users
            .filter(email.eq(mail_owned))
            .select(User::as_select())
            .get_result::<User>(&mut conn)
            .await
            .expect("get_test_user")
    }

    #[actix_web::test]
    async fn test_me() {
        let mail = "me@test.invalid";
        let key = create_user(mail).await;
        defer_async!(delete_user(mail));

        let app = App::new()
            .configure(configure)
            .service(me)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        let (token, _) = verify_and_login_user(mail, key).await;
        let req = test::TestRequest::get()
            .uri("/me")
            .cookie(Cookie::new("access_token", token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        let body: UserInfo = test::read_body_json(resp).await;
        assert_eq!(body.email, mail);
    }

    use crate::routes::charger::tests::TestCharger;

    #[actix_web::test]
    async fn test_old_firmware_version() {
        let mail = "old_firmware@test.invalid";
        let key = create_user(mail).await;
        defer_async!(delete_user(mail));

        // Add charger with old firmware version
        let user = get_test_user(mail).await;
        let uid = rand::random::<i32>();
        let device = TestCharger {
            uid,
            password: "password".to_string(),
            uuid: uuid::Uuid::new_v4().to_string(),
        };
        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.unwrap();

        use db_connector::models::allowed_users::AllowedUser;
        use db_connector::models::chargers::Charger;
        use db_connector::schema::allowed_users::dsl as au;
        use db_connector::schema::chargers::dsl as c;
        use uuid::Uuid;

        let user_clone = user.clone();
        // Insert test charger with old firmware
        let device_id = Uuid::new_v4();
        let test_device = Charger {
            id: device_id,
            uid: device.uid,
            password: device.password,
            name: None,
            charger_pub: "".to_string(),
            management_private: "".to_string(),
            wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
            wg_server_ip: "0.0.0.0/0".parse().unwrap(),
            psk: "".to_string(),
            webinterface_port: 0,
            firmware_version: "2.6.6".to_string(), // Old version
            last_state_change: None,
            device_type: None,
            mtu: None,
            last_charge_log_upload_hash: Vec::new(),
        };
        diesel::insert_into(c::chargers)
            .values(&test_device)
            .execute(&mut conn)
            .await
            .unwrap();

        // Add allowed_user entry
        let allowed_user = AllowedUser {
            id: Uuid::new_v4(),
            user_id: user_clone.id,
            charger_id: device_id,
            charger_uid: device.uid,
            valid: true,
            note: None,
            name: None,
            added_at: None,
        };
        diesel::insert_into(au::allowed_users)
            .values(&allowed_user)
            .execute(&mut conn)
            .await
            .unwrap();

        let app = App::new()
            .configure(configure)
            .service(me)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        let (token, _) = verify_and_login_user(mail, key).await;
        let req = test::TestRequest::get()
            .uri("/me")
            .cookie(Cookie::new("access_token", token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        let body: UserInfo = test::read_body_json(resp).await;
        assert!(body.has_old_charger);
    }

    // This case happens when a wem2 or seb is added to an account
    #[actix_web::test]
    async fn test_old_firmware_version_with_device_type() {
        let mail = "old_firmware_with_device_type@test.invalid";
        let key = create_user(mail).await;
        defer_async!(delete_user(mail));

        // Add charger with old firmware version BUT with a device_type set
        let user = get_test_user(mail).await;
        let uid = rand::random::<i32>();
        let device = TestCharger {
            uid,
            password: "password".to_string(),
            uuid: uuid::Uuid::new_v4().to_string(),
        };
        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.unwrap();

        use db_connector::models::allowed_users::AllowedUser;
        use db_connector::models::chargers::Charger;
        use db_connector::schema::allowed_users::dsl as au;
        use db_connector::schema::chargers::dsl as c;
        use uuid::Uuid;

        let user_clone = user.clone();
        // Insert test charger with old firmware but device_type Some => should NOT count as old
        let device_id = Uuid::new_v4();
        let test_device = Charger {
            id: device_id,
            uid: device.uid,
            password: device.password,
            name: None,
            charger_pub: "".to_string(),
            management_private: "".to_string(),
            wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
            wg_server_ip: "0.0.0.0/0".parse().unwrap(),
            psk: "".to_string(),
            webinterface_port: 0,
            firmware_version: "2.6.6".to_string(), // Old version
            last_state_change: None,
            device_type: Some("WEM2".to_string()),
            mtu: None,
            last_charge_log_upload_hash: Vec::new(),
        };
        diesel::insert_into(c::chargers)
            .values(&test_device)
            .execute(&mut conn)
            .await
            .unwrap();

        // Add allowed_user entry
        let allowed_user = AllowedUser {
            id: Uuid::new_v4(),
            user_id: user_clone.id,
            charger_id: device_id,
            charger_uid: device.uid,
            valid: true,
            note: None,
            name: None,
            added_at: None,
        };
        diesel::insert_into(au::allowed_users)
            .values(&allowed_user)
            .execute(&mut conn)
            .await
            .unwrap();

        let app = App::new()
            .configure(configure)
            .service(me)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        let (token, _) = verify_and_login_user(mail, key).await;
        let req = test::TestRequest::get()
            .uri("/me")
            .cookie(Cookie::new("access_token", token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        let body: UserInfo = test::read_body_json(resp).await;
        assert!(
            !body.has_old_charger,
            "device_type present should prevent flag"
        );
    }

    #[actix_web::test]
    async fn test_new_firmware_version() {
        let mail = "new_firmware@test.invalid";
        let key = create_user(mail).await;
        defer_async!(delete_user(mail));

        // Add charger with new firmware version
        let user = get_test_user(mail).await;
        let uid = rand::random::<i32>();
        let device = TestCharger {
            uid,
            password: "password".to_string(),
            uuid: uuid::Uuid::new_v4().to_string(),
        };
        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.unwrap();

        use db_connector::models::allowed_users::AllowedUser;
        use db_connector::models::chargers::Charger;
        use db_connector::schema::allowed_users::dsl as au;
        use db_connector::schema::chargers::dsl as c;
        use uuid::Uuid;

        let user_clone = user.clone();
        // Insert test charger with new firmware
        let device_id = Uuid::new_v4();
        let test_device = Charger {
            id: device_id,
            uid: device.uid,
            password: device.password,
            name: None,
            charger_pub: "".to_string(),
            management_private: "".to_string(),
            wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
            wg_server_ip: "0.0.0.0/0".parse().unwrap(),
            psk: "".to_string(),
            webinterface_port: 0,
            firmware_version: "2.6.8".to_string(), // Newer version
            last_state_change: None,
            device_type: None,
            mtu: None,
            last_charge_log_upload_hash: Vec::new(),
        };
        diesel::insert_into(c::chargers)
            .values(&test_device)
            .execute(&mut conn)
            .await
            .unwrap();

        // Add allowed_user entry
        let allowed_user = AllowedUser {
            id: Uuid::new_v4(),
            user_id: user_clone.id,
            charger_id: device_id,
            charger_uid: device.uid,
            valid: true,
            note: None,
            name: None,
            added_at: None,
        };
        diesel::insert_into(au::allowed_users)
            .values(&allowed_user)
            .execute(&mut conn)
            .await
            .unwrap();

        let app = App::new()
            .configure(configure)
            .service(me)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        let (token, _) = verify_and_login_user(mail, key).await;
        let req = test::TestRequest::get()
            .uri("/me")
            .cookie(Cookie::new("access_token", token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        let body: UserInfo = test::read_body_json(resp).await;
        assert!(!body.has_old_charger);
    }

    #[actix_web::test]
    async fn test_invalid_firmware_version() {
        let mail = "invalid_firmware@test.invalid";
        let key = create_user(mail).await;
        defer_async!(delete_user(mail));

        // Add charger with invalid firmware version
        let user = get_test_user(mail).await;
        let uid = rand::random::<i32>();
        let device = TestCharger {
            uid,
            password: "password".to_string(),
            uuid: uuid::Uuid::new_v4().to_string(),
        };
        let pool = db_connector::test_connection_pool();
        let mut conn = pool.get().await.unwrap();

        use db_connector::models::allowed_users::AllowedUser;
        use db_connector::models::chargers::Charger;
        use db_connector::schema::allowed_users::dsl as au;
        use db_connector::schema::chargers::dsl as c;
        use uuid::Uuid;

        let user_clone = user.clone();
        // Insert test charger with invalid firmware version
        let device_id = Uuid::new_v4();
        let test_device = Charger {
            id: device_id,
            uid: device.uid,
            password: device.password,
            name: None,
            charger_pub: "".to_string(),
            management_private: "".to_string(),
            wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
            wg_server_ip: "0.0.0.0/0".parse().unwrap(),
            psk: "".to_string(),
            webinterface_port: 0,
            firmware_version: "invalid".to_string(),
            last_state_change: None,
            device_type: None,
            mtu: None,
            last_charge_log_upload_hash: Vec::new(),
        };
        diesel::insert_into(c::chargers)
            .values(&test_device)
            .execute(&mut conn)
            .await
            .unwrap();

        // Add allowed_user entry
        let allowed_user = AllowedUser {
            id: Uuid::new_v4(),
            user_id: user_clone.id,
            charger_id: device_id,
            charger_uid: device.uid,
            valid: true,
            note: None,
            name: None,
            added_at: None,
        };
        diesel::insert_into(au::allowed_users)
            .values(&allowed_user)
            .execute(&mut conn)
            .await
            .unwrap();

        let app = App::new()
            .configure(configure)
            .service(me)
            .wrap(crate::middleware::jwt::JwtMiddleware);
        let app = test::init_service(app).await;

        let (token, _) = verify_and_login_user(mail, key).await;
        let req = test::TestRequest::get()
            .uri("/me")
            .cookie(Cookie::new("access_token", token))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        let body: UserInfo = test::read_body_json(resp).await;
        assert!(!body.has_old_charger);
    }
}

use actix_web::{put, web, HttpRequest, HttpResponse, Responder};
use base64::{prelude::BASE64_STANDARD, Engine};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use validator::{Validate, ValidationError};

use crate::{
    rate_limit::IPRateLimiter,
    routes::charger::add::{
        register_charger, validate_charger_id as validate_charger_id_inner, AddChargerSchema,
        ChargerSchema,
    },
    utils::{check_auth_token, get_connection, parse_uuid},
    AppState, BridgeState,
};

use super::add::{AddChargerResponseSchema, Keys};

#[derive(Deserialize, Serialize, ToSchema, Validate)]
#[validate(schema(function = "validate_add_charger_with_token_schema"))]
pub struct AddChargerWithTokenSchema {
    pub token: String,
    pub user_id: String,
    pub charger: ChargerSchema,
    pub keys: [Keys; 5],
    pub name: String,
    pub note: String,
}

fn validate_add_charger_with_token_schema(
    schema: &AddChargerWithTokenSchema,
) -> Result<(), ValidationError> {
    for key in schema.keys.iter() {
        validate_wg_key(&key.charger_public)?;
    }

    validate_wg_key(&schema.charger.charger_pub)?;
    validate_wg_key(&schema.charger.psk)?;
    validate_charger_id(&schema.charger.uid)?;

    Ok(())
}

fn validate_wg_key(key: &str) -> Result<(), ValidationError> {
    let key = match BASE64_STANDARD.decode(key) {
        Ok(key) => key,
        Err(_) => return Err(ValidationError::new("Invalid base64 encoding.")),
    };

    if key.len() != 32 {
        return Err(ValidationError::new("Data is no valid key"));
    }

    Ok(())
}

fn validate_charger_id(id: &str) -> Result<(), ValidationError> {
    // Delegate to the canonical implementation in `add` so the z-base-32
    // support lives in a single place.
    validate_charger_id_inner(id)
}

/// Add a charger using an authorization token instead of JWT authentication
#[utoipa::path(
    request_body = AddChargerWithTokenSchema,
    responses(
        (status = 200, description = "Charger was added successfully", body = AddChargerResponseSchema),
        (status = 401, description = "The authorization token is invalid"),
        (status = 400, description = "The request contains invalid data"),
        (status = 429, description = "Too many requests")
    )
)]
#[put("/add_with_token")]
pub async fn add_with_token(
    state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'_>>,
    body: actix_web_validator::Json<AddChargerWithTokenSchema>,
    rate_limiter: web::Data<IPRateLimiter>,
    req: HttpRequest,
) -> actix_web::Result<impl Responder> {
    rate_limiter.check(&req)?;

    let user_id = parse_uuid(&body.user_id)?;

    {
        let mut conn = get_connection(&state).await?;
        check_auth_token(&mut conn, &body.token, user_id).await?;
    }

    let schema = AddChargerSchema {
        charger: body.charger.clone(),
        keys: body.keys.clone(),
        name: body.name.clone(),
        note: body.note.clone(),
    };
    let resp = register_charger(state, bridge_state, schema, user_id, Some(&body.token)).await?;

    Ok(HttpResponse::Ok().json(resp))
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use super::*;
    use crate::{
        routes::{
            charger::{
                add::{
                    encode_charger_uid,
                    tests::{
                        generate_random_keys, generate_random_psk, invalid_psks, StoredAccess,
                    },
                    AddChargerResponseSchema,
                },
                allow_user::UserAuth,
                remove::tests::{remove_allowed_test_users, remove_test_device, remove_test_keys},
            },
            user::tests::{get_test_uuid, random_positive_charger_id, TestUser},
        },
        tests::configure,
    };
    use actix_web::{test, App};
    use ipnetwork::{IpNetwork, Ipv4Network};

    #[actix_web::test]
    async fn test_valid_charger() {
        // Use a deterministic UID at or below the cutoff so this test
        // exercises the historical Flickr-base58 encoding path.
        let uid: i32 = 12345;
        let (mut user, mail) = TestUser::random().await; // store mail
        user.login().await;
        let auth_token = user.create_authorization_token(true).await;

        let app = App::new().configure(configure).service(add_with_token);
        let app = test::init_service(app).await;

        let keys = generate_random_keys();
        let cid = uuid::Uuid::new_v4().to_string();
        let device = AddChargerWithTokenSchema {
            user_id: get_test_uuid(&mail).await.unwrap().to_string(),
            token: auth_token.token,
            charger: ChargerSchema {
                uid: encode_charger_uid(uid),
                charger_pub: keys[0].charger_public.clone(),
                wg_charger_ip: IpNetwork::V4(
                    Ipv4Network::new(Ipv4Addr::new(0, 0, 0, 0), 0).unwrap(),
                ),
                wg_server_ip: IpNetwork::V4(
                    Ipv4Network::new(Ipv4Addr::new(0, 0, 0, 0), 0).unwrap(),
                ),
                psk: generate_random_psk(),
            },
            keys,
            name: String::new(),
            note: String::new(),
        };

        let req = test::TestRequest::put()
            .uri("/add_with_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(device)
            .to_request();

        let resp = test::call_service(&app, req).await;
        let _ = remove_test_keys(&mail).await;
        remove_allowed_test_users(&cid).await;
        remove_test_device(&cid).await;
        println!("{resp:?}");
        println!("{:?}", resp.response().body());
        assert!(resp.status().is_success());

        let body: AddChargerResponseSchema = test::read_body_json(resp).await;
        let user_uuid = get_test_uuid(&mail).await.unwrap().to_string();
        assert_eq!(body.user_id, user_uuid);
    }

    #[actix_web::test]
    async fn test_valid_charger_with_zbase32_uid() {
        // Exercise the new z-base-32 path: a UID strictly above the cutoff
        // is sent as z-base-32 (mirroring the frontend's `encodeUid`).
        let uid: i32 = 300_000;
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let auth_token = user.create_authorization_token(true).await;

        let app = App::new().configure(configure).service(add_with_token);
        let app = test::init_service(app).await;

        let keys = generate_random_keys();
        let cid = uuid::Uuid::new_v4().to_string();
        let device = AddChargerWithTokenSchema {
            user_id: get_test_uuid(&mail).await.unwrap().to_string(),
            token: auth_token.token,
            charger: ChargerSchema {
                uid: encode_charger_uid(uid),
                charger_pub: keys[0].charger_public.clone(),
                wg_charger_ip: IpNetwork::V4(
                    Ipv4Network::new(Ipv4Addr::new(0, 0, 0, 0), 0).unwrap(),
                ),
                wg_server_ip: IpNetwork::V4(
                    Ipv4Network::new(Ipv4Addr::new(0, 0, 0, 0), 0).unwrap(),
                ),
                psk: generate_random_psk(),
            },
            keys,
            name: String::new(),
            note: String::new(),
        };

        let req = test::TestRequest::put()
            .uri("/add_with_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(device)
            .to_request();

        let resp = test::call_service(&app, req).await;
        let _ = remove_test_keys(&mail).await;
        remove_allowed_test_users(&cid).await;
        remove_test_device(&cid).await;
        println!("{resp:?}");
        println!("{:?}", resp.response().body());
        assert!(resp.status().is_success());

        let body: AddChargerResponseSchema = test::read_body_json(resp).await;
        let user_uuid = get_test_uuid(&mail).await.unwrap().to_string();
        assert_eq!(body.user_id, user_uuid);
    }

    #[actix_web::test]
    async fn invalid_psk_is_rejected() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let user_id = get_test_uuid(&mail).await.unwrap();
        let auth_token = user.create_authorization_token(false).await;

        let app = App::new().configure(configure).service(add_with_token);
        let app = test::init_service(app).await;

        for psk in invalid_psks() {
            let keys = generate_random_keys();
            let req = test::TestRequest::put()
                .uri("/add_with_token")
                .insert_header(("X-Forwarded-For", "123.123.123.3"))
                .set_json(AddChargerWithTokenSchema {
                    user_id: user_id.to_string(),
                    token: auth_token.token.clone(),
                    charger: ChargerSchema {
                        uid: encode_charger_uid(random_positive_charger_id()),
                        charger_pub: keys[0].charger_public.clone(),
                        wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
                        wg_server_ip: "0.0.0.0/0".parse().unwrap(),
                        psk,
                    },
                    keys,
                    name: String::new(),
                    note: String::new(),
                })
                .to_request();
            let resp = test::call_service(&app, req).await;
            assert_eq!(resp.status(), 400);
        }
    }

    #[actix_web::test]
    async fn requests_are_limited_before_the_token_is_checked() {
        let app = App::new().configure(configure).service(add_with_token);
        let app = test::init_service(app).await;
        let keys = generate_random_keys();
        let body = serde_json::json!({
            "token": "unknown", "user_id": uuid::Uuid::new_v4().to_string(),
            "charger": {
                "uid": "abc", "charger_pub": keys[0].charger_public,
                "wg_charger_ip": "0.0.0.0/0", "wg_server_ip": "0.0.0.0/0", "psk": generate_random_psk(),
            },
            "keys": keys, "name": "", "note": "",
        });

        for n in 0..6 {
            let req = test::TestRequest::put()
                .uri("/add_with_token")
                .insert_header(("X-Forwarded-For", "123.123.123.3"))
                .set_json(&body)
                .to_request();
            let expected = if n < 5 { 401 } else { 429 };
            assert_eq!(test::call_service(&app, req).await.status(), expected);
        }
    }

    #[actix_web::test]
    async fn test_invalid_token() {
        let (mut user, mail) = TestUser::random().await; // store mail
        user.login().await;
        let auth_token = "invalid_token".to_string();

        let app = App::new().configure(configure).service(add_with_token);
        let app = test::init_service(app).await;

        let keys = generate_random_keys();
        let cid = uuid::Uuid::new_v4().to_string();
        // Pin the UID below the cutoff so the encoding is deterministic
        // (Flickr-base58) regardless of how the surrounding flow mutates
        // state.
        let uid: i32 = 7;
        let device = AddChargerWithTokenSchema {
            user_id: get_test_uuid(&mail).await.unwrap().to_string(),
            token: auth_token,
            charger: ChargerSchema {
                uid: encode_charger_uid(uid),
                charger_pub: keys[0].charger_public.clone(),
                wg_charger_ip: IpNetwork::V4(
                    Ipv4Network::new(Ipv4Addr::new(0, 0, 0, 0), 0).unwrap(),
                ),
                wg_server_ip: IpNetwork::V4(
                    Ipv4Network::new(Ipv4Addr::new(0, 0, 0, 0), 0).unwrap(),
                ),
                psk: generate_random_psk(),
            },
            keys,
            name: String::new(),
            note: String::new(),
        };

        let req = test::TestRequest::put()
            .uri("/add_with_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(device)
            .to_request();

        let resp = test::call_service(&app, req).await;
        let _ = remove_test_keys(&mail).await;
        remove_allowed_test_users(&cid).await;
        remove_test_device(&cid).await;
        println!("{resp:?}");
        println!("{:?}", resp.response().body());
        assert_eq!(resp.status(), 401);
        let body = test::read_body(resp).await;
        let body_str = String::from_utf8(body.to_vec()).unwrap();
        assert!(body_str.contains("Authorization token invalid"));
    }

    #[actix_web::test]
    async fn test_one_time_token_reuse() {
        let (mut user, mail) = TestUser::random().await; // store mail
        user.login().await;
        let auth_token = user.create_authorization_token(true).await; // one-time token

        let app = App::new().configure(configure).service(add_with_token);
        let app = test::init_service(app).await;

        let keys = generate_random_keys();
        let cid = uuid::Uuid::new_v4().to_string();
        // Pin the UID below the cutoff so the encoding is deterministic
        // (Flickr-base58) regardless of how the surrounding flow mutates
        // state.
        let uid: i32 = 7;
        let user_uuid_for_schema = get_test_uuid(&mail).await.unwrap().to_string();
        let base_schema = move |token: String| AddChargerWithTokenSchema {
            user_id: user_uuid_for_schema.clone(),
            token,
            charger: ChargerSchema {
                uid: encode_charger_uid(uid),
                charger_pub: keys[0].charger_public.clone(),
                wg_charger_ip: IpNetwork::V4(
                    Ipv4Network::new(Ipv4Addr::new(0, 0, 0, 0), 0).unwrap(),
                ),
                wg_server_ip: IpNetwork::V4(
                    Ipv4Network::new(Ipv4Addr::new(0, 0, 0, 0), 0).unwrap(),
                ),
                psk: generate_random_psk(),
            },
            keys: keys.clone(),
            name: String::new(),
            note: String::new(),
        };

        // First use succeeds
        let req = test::TestRequest::put()
            .uri("/add_with_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(base_schema(auth_token.token.clone()))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert!(resp.status().is_success());

        // Second use fails with already used message
        let req = test::TestRequest::put()
            .uri("/add_with_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(base_schema(auth_token.token.clone()))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 401);
        let body = test::read_body(resp).await;
        let body_str = String::from_utf8(body.to_vec()).unwrap();
        assert!(body_str.contains("Authorization token already used"));

        let _ = remove_test_keys(&mail).await;
        remove_allowed_test_users(&cid).await;
        remove_test_device(&cid).await;
    }

    async fn register_known_device_with_token(shared: bool) {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let user_id = get_test_uuid(&mail).await.unwrap();
        let auth_token = user.create_authorization_token(false).await;

        let (mut owner, _) = TestUser::random().await;
        owner.login().await;
        let device = if shared {
            let device = owner.add_random_charger().await;
            owner
                .allow_user(
                    &mail,
                    UserAuth::AuthToken(auth_token.token.clone()),
                    &device,
                )
                .await;
            device
        } else {
            user.add_random_charger().await
        };
        let before = StoredAccess::load(&device.uuid).await;
        assert!(before.users.contains(&user_id));

        let app = App::new().configure(configure).service(add_with_token);
        let app = test::init_service(app).await;
        let keys = generate_random_keys();
        let req = test::TestRequest::put()
            .uri("/add_with_token")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .set_json(AddChargerWithTokenSchema {
                user_id: user_id.to_string(),
                token: auth_token.token,
                charger: ChargerSchema {
                    uid: encode_charger_uid(device.uid),
                    charger_pub: keys[0].charger_public.clone(),
                    wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
                    wg_server_ip: "0.0.0.0/0".parse().unwrap(),
                    psk: generate_random_psk(),
                },
                keys,
                name: String::new(),
                note: String::new(),
            })
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);
        let body: AddChargerResponseSchema = test::read_body_json(resp).await;

        let old = StoredAccess::load(&device.uuid).await;
        let new = StoredAccess::load(&body.charger_uuid).await;
        remove_test_device(&body.charger_uuid).await;

        assert_ne!(body.charger_uuid, device.uuid);
        assert_eq!(old, before.without_user(user_id));
        assert_eq!(old.keys.len(), if shared { 5 } else { 0 });
        assert_eq!(new.users, [user_id]);
        assert_eq!(new.keys.len(), 5);
    }

    #[actix_web::test]
    async fn token_registration_keeps_access_of_other_users() {
        register_known_device_with_token(true).await;
    }

    #[actix_web::test]
    async fn token_registration_does_not_replace_credentials_of_sole_user() {
        register_known_device_with_token(false).await;
    }
}

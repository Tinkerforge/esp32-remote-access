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

use actix_web::{put, web, HttpResponse, Responder};
use argon2::password_hash::phc::PasswordHash;
use base64::prelude::*;
use db_connector::models::{allowed_users::AllowedUser, chargers::Charger, wg_keys::WgKey};
use diesel::{ExpressionMethods, QueryDsl};
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl as _};
use ipnetwork::IpNetwork;
use rand::rngs::SysRng;
use rand::{distr::Alphanumeric, RngExt};
use rand_core::TryRng;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use validator::{Validate, ValidationError};

use crate::{
    error::Error,
    routes::auth::register::hash_key,
    udp_server::management::prompt_charger_to_remove_user,
    utils::{
        consume_auth_token, get_connection, lock_charger, lock_user, notify_state_change,
        revoke_access,
    },
    AppState, BridgeState,
};

use super::{get_charger_uuid, has_access, remove::is_last_user};

// z-base-32 alphabet from ZRTP (RFC 6189). Case-insensitive: z-base-32 has no
// characters that are unique to either case, so we always lowercase before
// looking up an index.
const ZBASE32_ALPHABET: &[u8; 32] = b"ybndrfg8ejkmcpqxot1uwisza345h769";

// UIDs above this value are encoded as z-base-32 instead of Flickr-base58.
// Must stay in sync with `ZBASE32_UID_THRESHOLD` in the frontend.
const ZBASE32_UID_THRESHOLD: u32 = 257_899;

/// A u32 has at most 7 characters in z-base-32 and 6 in base58.
const MAX_UID_LENGTH: usize = 7;

/// Decode a z-base-32 string to a u32. Returns `None` if any character is
/// outside the z-base-32 alphabet or if the value overflows u32.
fn zbase32_decode(input: &str) -> Option<u32> {
    let mut value: u32 = 0;
    for byte in input.bytes() {
        let lower = byte.to_ascii_lowercase();
        let index = ZBASE32_ALPHABET.iter().position(|&c| c == lower)? as u32;
        value = value.checked_mul(32)?.checked_add(index)?;
    }
    Some(value)
}

/// Encode a u32 as z-base-32 (RFC 6189 / ZRTP). The do-while loop mirrors
/// the C reference implementation so that 0 encodes to the single
/// character `"y"`.
#[cfg(test)]
fn zbase32_encode(value: u32) -> String {
    let mut result = String::new();
    let mut remaining = value;
    loop {
        let index = (remaining % 32) as usize;
        remaining /= 32;
        result.insert(0, ZBASE32_ALPHABET[index] as char);
        if remaining == 0 {
            break;
        }
    }
    result
}

/// Encode a charger UID using the same scheme as the frontend
/// (`encodeUid` in `base58.ts`): z-base-32 for UIDs above the cutoff,
/// Flickr-base58 for UIDs at or below it.
#[cfg(test)]
pub(crate) fn encode_charger_uid(uid: i32) -> String {
    if uid > ZBASE32_UID_THRESHOLD as i32 {
        zbase32_encode(uid as u32)
    } else {
        bs58::encode(uid.to_be_bytes())
            .with_alphabet(bs58::Alphabet::FLICKR)
            .into_string()
    }
}

/// Decode a charger UID string. The frontend encodes UIDs > 257899 as
/// z-base-32 and smaller UIDs as Flickr-base58; we mirror that here. A
/// string that's a valid z-base-32 representation is also valid base58 (the
/// two alphabets overlap), so we let the decoded value disambiguate:
///
///   - If the input decodes to a value > 257899 in z-base-32, treat it as
///     a z-base-32 UID.
///   - Otherwise (including when the input is not a valid z-base-32
///     string at all), fall back to Flickr-base58.
///
/// Returns `None` if neither decoding succeeds or if the Flickr-base58
/// result does not fit in an i32.
fn decode_charger_uid(uid_str: &str) -> Option<i32> {
    if let Some(value) = zbase32_decode(uid_str) {
        if value > ZBASE32_UID_THRESHOLD {
            return Some(value as i32);
        }
    }

    let mut uid_bytes = bs58::decode(uid_str)
        .with_alphabet(bs58::Alphabet::FLICKR)
        .into_vec()
        .ok()?;
    uid_bytes.reverse();
    let mut device_id_bytes = [0u8; 4];
    for (uid_byte, device_byte) in uid_bytes.into_iter().zip(device_id_bytes.iter_mut()) {
        *device_byte = uid_byte;
    }
    Some(i32::from_le_bytes(device_id_bytes))
}

#[derive(Serialize, Deserialize, Clone, Validate, ToSchema, Debug)]
pub struct Keys {
    #[schema(value_type = Vec<u32>)]
    pub web_private: Vec<u8>,
    #[schema(value_type = Vec<u32>)]
    pub psk: Vec<u8>,
    pub charger_public: String,
    #[schema(value_type = SchemaType::String)]
    pub web_address: IpNetwork,
    #[schema(value_type = SchemaType::String)]
    pub charger_address: IpNetwork,
    pub connection_no: u16,
}

#[derive(Serialize, Deserialize, Clone, ToSchema)]
pub struct ChargerSchema {
    pub uid: String,
    pub charger_pub: String,
    #[schema(value_type = SchemaType::String)]
    pub wg_charger_ip: IpNetwork,
    #[schema(value_type = SchemaType::String)]
    pub wg_server_ip: IpNetwork,
    pub psk: String,
}

#[derive(Serialize, Deserialize, Validate, ToSchema, Clone)]
#[validate(schema(function = "validate_add_charger_schema"))]
pub struct AddChargerSchema {
    pub charger: ChargerSchema,
    pub keys: [Keys; 5],
    pub name: String,
    pub note: String,
}

#[derive(Serialize, Deserialize, ToSchema, Debug)]
pub struct AddChargerResponseSchema {
    pub management_pub: String,
    pub charger_uuid: String,
    pub charger_password: String,
    pub user_id: String,
}

fn validate_add_charger_schema(schema: &AddChargerSchema) -> Result<(), ValidationError> {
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

pub(crate) fn validate_charger_id(id: &str) -> Result<(), ValidationError> {
    // Decoding base58 takes quadratic time.
    if id.len() > MAX_UID_LENGTH {
        return Err(ValidationError::new("Data has wrong length"));
    }

    // Mirror `decode_charger_uid`: any UID above the z-base-32 threshold
    // (including the encoded form itself) is accepted in z-base-32 form.
    // Otherwise it must be a valid Flickr-base58 encoding that fits in
    // 4 bytes.
    if let Some(value) = zbase32_decode(id) {
        if value > ZBASE32_UID_THRESHOLD {
            return Ok(());
        }
    }

    let vec = match bs58::decode(id)
        .with_alphabet(bs58::Alphabet::FLICKR)
        .into_vec()
    {
        Ok(v) => v,
        Err(_) => return Err(ValidationError::new("Data is no valid base58")),
    };

    if vec.len() > 4 {
        return Err(ValidationError::new("Data has wrong length"));
    }

    Ok(())
}

/// Add a new charger.
#[utoipa::path(
    context_path = "/charger",
    request_body = AddChargerSchema,
    responses(
        (status = 200, description = "Adding or updating the charger was successful.", body = AddChargerResponseSchema),
        (status = 401, description = "Access JWT is missing or invalid"),
    ),
    security(
        ("jwt" = [])
    )
)]
#[put("/add")]
pub async fn add(
    state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'_>>,
    device_schema: actix_web_validator::Json<AddChargerSchema>,
    user_id: crate::models::uuid::Uuid,
) -> Result<impl Responder, actix_web::Error> {
    let resp = register_charger(state, bridge_state, device_schema.0, user_id.into(), None).await?;

    Ok(HttpResponse::Ok().json(resp))
}

/// Add a charger for `user_id`. If the user already has it and is its only
/// user, the existing record is updated. With `auth_token` or other users on
/// the charger, a new record replaces only the access of `user_id`.
/// The token is consumed in the same transaction.
pub async fn register_charger(
    state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'_>>,
    device_schema: AddChargerSchema,
    user_id: uuid::Uuid,
    auth_token: Option<&str>,
) -> actix_web::Result<AddChargerResponseSchema> {
    // unwrapping here is safe since it got checked in the validator.
    let device_uid = decode_charger_uid(&device_schema.charger.uid).unwrap();

    // `generate_password` does CPU-bound argon2 work and awaits the hasher
    // channel, so we must not hold a connection across that wait.
    let (password, hash) = generate_password(&state.hasher).await?;
    let (management_private, management_pub) = generate_management_keys()?;

    let mut conn = get_connection(&state).await?;
    let (device_id, replaced) = conn
        .transaction::<_, Error, _>(async |conn| {
            lock_user(conn, user_id).await?;
            if let Some(token) = auth_token {
                consume_auth_token(conn, token, user_id).await?;
            }

            let previous = match get_charger_uuid(conn, device_uid, user_id).await? {
                Some(cid) => match lock_charger(conn, cid).await {
                    Ok(_) if has_access(conn, user_id, cid).await? => Some(cid),
                    Ok(_) | Err(Error::ChargerDoesNotExist) => None,
                    Err(err) => return Err(err),
                },
                None => None,
            };

            // Neither shared access nor a token proves control over the
            // charger, so they must not replace its credentials.
            let (existing, replaced) = match previous {
                Some(cid) if auth_token.is_some() || !is_last_user(conn, cid).await? => {
                    revoke_access(conn, cid, &[user_id]).await?;
                    (None, Some(cid))
                }
                previous => (previous, None),
            };

            let device_id = existing.unwrap_or_else(uuid::Uuid::new_v4);
            let device = &device_schema.charger;
            let charger = Charger {
                id: device_id,
                uid: device_uid,
                password: hash,
                name: None,
                charger_pub: device.charger_pub.clone(),
                management_private,
                wg_charger_ip: device.wg_charger_ip,
                wg_server_ip: device.wg_server_ip,
                psk: device.psk.clone(),
                webinterface_port: 0,
                firmware_version: String::new(),
                last_state_change: existing.map(|_| chrono::Utc::now().naive_utc()),
                device_type: None,
                mtu: None,
                last_charge_log_upload_hash: Vec::new(),
            };

            if existing.is_some() {
                update_charger(conn, &charger, user_id).await?;
            } else {
                add_charger(conn, &charger, &device_schema, user_id).await?;
            }
            add_wg_keys(conn, device_id, user_id, &device_schema.keys).await?;
            Ok((device_id, replaced))
        })
        .await?;
    drop(conn);

    if let Some(replaced) = replaced {
        announce_replaced_access(&state, &bridge_state, replaced, user_id).await;
    }

    let resp = AddChargerResponseSchema {
        management_pub,
        charger_uuid: device_id.to_string(),
        charger_password: password,
        user_id: user_id.to_string(),
    };

    notify_state_change(device_id, state, bridge_state).await;

    Ok(resp)
}

/// Tell the old charger and the user's clients that a new record replaced the
/// user's access. The registration is already committed, so errors are ignored.
async fn announce_replaced_access(
    state: &web::Data<AppState>,
    bridge_state: &web::Data<BridgeState<'_>>,
    charger_id: uuid::Uuid,
    user_id: uuid::Uuid,
) {
    let ordering = bridge_state
        .state_update_clients
        .lock_charger_updates(charger_id)
        .await;

    // The charger could have granted access again before the lock was taken.
    let regranted = match get_connection(state).await {
        Ok(mut conn) => has_access(&mut conn, user_id, charger_id)
            .await
            .unwrap_or(false),
        Err(_) => false,
    };
    if regranted {
        return;
    }

    prompt_charger_to_remove_user(bridge_state, charger_id, user_id).await;
    bridge_state
        .state_update_clients
        .send_device_removed_locked(&ordering, charger_id, [user_id])
        .await;
}

pub async fn password_matches(
    password: &str,
    password_in_db: &str,
    hasher: &crate::hasher::HasherManager,
) -> actix_web::Result<bool> {
    let password_hash = match PasswordHash::new(password_in_db) {
        Ok(p) => p,
        Err(_err) => return Err(Error::InternalError.into()),
    };
    let result = hasher
        .verify_password(password_hash, password.as_bytes().to_vec())
        .await;

    Ok(result.is_ok())
}

/// Returns the base64 encoded private and public management key.
fn generate_management_keys() -> Result<(String, String), Error> {
    let mut private_key = [0u8; 32];
    if let Err(error) = SysRng.try_fill_bytes(&mut private_key) {
        log::error!("Failed to generate new private key: {error}");
        return Err(Error::InternalError);
    }

    let private_key = boringtun::x25519::StaticSecret::from(private_key);
    let pub_key = boringtun::x25519::PublicKey::from(&private_key);
    Ok((
        BASE64_STANDARD.encode(private_key.as_bytes()),
        BASE64_STANDARD.encode(pub_key.as_bytes()),
    ))
}

async fn update_charger(
    conn: &mut AsyncPgConnection,
    charger: &Charger,
    user_id: uuid::Uuid,
) -> Result<(), Error> {
    use db_connector::schema::allowed_users::dsl as allowed_users;
    use db_connector::schema::wg_keys::dsl as wg_keys;

    diesel::delete(wg_keys::wg_keys.filter(wg_keys::charger_id.eq(charger.id)))
        .execute(conn)
        .await?;

    diesel::update(
        allowed_users::allowed_users
            .filter(allowed_users::charger_id.eq(charger.id))
            .filter(allowed_users::user_id.eq(user_id)),
    )
    .set(allowed_users::valid.eq(true))
    .execute(conn)
    .await?;

    diesel::update(charger).set(charger).execute(conn).await?;
    Ok(())
}

async fn generate_password(
    hasher: &crate::hasher::HasherManager,
) -> actix_web::Result<(String, String)> {
    let password: String = rand::rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect();

    let hash = match hash_key(password.clone().into(), hasher).await {
        Ok(h) => h,
        Err(_err) => return Err(Error::InternalError.into()),
    };

    Ok((password, hash))
}

async fn add_charger(
    conn: &mut AsyncPgConnection,
    charger: &Charger,
    schema: &AddChargerSchema,
    uid: uuid::Uuid,
) -> Result<(), Error> {
    use db_connector::schema::allowed_users::dsl as allowed_users;
    use db_connector::schema::chargers::dsl as chargers;

    let user = AllowedUser {
        id: uuid::Uuid::new_v4(),
        user_id: uid,
        charger_id: charger.id,
        charger_uid: charger.uid,
        valid: true,
        note: Some(schema.note.clone()),
        name: Some(schema.name.clone()),
        added_at: Some(chrono::Utc::now().naive_utc()),
    };

    diesel::insert_into(chargers::chargers)
        .values(charger)
        .execute(conn)
        .await?;
    diesel::insert_into(allowed_users::allowed_users)
        .values(user)
        .execute(conn)
        .await?;
    Ok(())
}

pub(crate) async fn add_wg_keys(
    conn: &mut AsyncPgConnection,
    cid: uuid::Uuid,
    uid: uuid::Uuid,
    keys: &[Keys],
) -> Result<(), Error> {
    use db_connector::schema::wg_keys::dsl::*;

    let keys: Vec<WgKey> = keys
        .iter()
        .map(|key| WgKey {
            id: uuid::Uuid::new_v4(),
            user_id: uid,
            charger_id: cid,
            charger_pub: key.charger_public.clone(),
            web_private: key.web_private.clone(),
            psk: key.psk.clone(),
            web_address: key.web_address,
            charger_address: key.charger_address,
            connection_no: key.connection_no as i32,
        })
        .collect();

    diesel::insert_into(wg_keys)
        .values(&keys)
        .execute(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use std::{mem::MaybeUninit, net::Ipv4Addr, str::FromStr};

    use super::*;
    use actix_web::{
        cookie::Cookie,
        test::{self, init_service},
        App,
    };
    use boringtun::x25519;
    use db_connector::test_connection_pool;
    use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;
    use ipnetwork::Ipv4Network;
    use rand::rngs::SysRng;

    use crate::{
        middleware::jwt::JwtMiddleware,
        routes::{
            charger::{
                allow_user::UserAuth,
                get_devices::StateUpdateMessage,
                remove::tests::{remove_allowed_test_users, remove_test_device, remove_test_keys},
                tests::TestCharger,
            },
            user::tests::{get_test_uuid, random_positive_charger_id, TestUser}, // ← add import for UUID check
        },
        tests::configure,
        utils::generate_random_bytes,
    };

    pub fn generate_random_psk() -> String {
        BASE64_STANDARD.encode(rand::random::<[u8; 32]>())
    }

    pub fn invalid_psks() -> [String; 4] {
        [
            String::new(),
            "no base64!".to_owned(),
            BASE64_STANDARD.encode([1u8; 31]),
            BASE64_STANDARD.encode([1u8; 33]),
        ]
    }

    pub fn generate_random_keys() -> [Keys; 5] {
        let mut keys: [MaybeUninit<Keys>; 5] = unsafe { MaybeUninit::uninit().assume_init() };
        for (i, key) in keys.iter_mut().enumerate() {
            let mut private_key = [0u8; 32];
            SysRng.try_fill_bytes(&mut private_key).unwrap();

            let secret = x25519::StaticSecret::from(private_key);
            let public = x25519::PublicKey::from(&secret);
            *key = MaybeUninit::new(Keys {
                web_private: generate_random_bytes(),
                psk: generate_random_bytes(),
                charger_public: BASE64_STANDARD.encode(public),
                charger_address: IpNetwork::V4(
                    Ipv4Network::new("123.123.123.123".parse().unwrap(), 24).unwrap(),
                ),
                web_address: IpNetwork::V4(
                    Ipv4Network::new("123.123.123.122".parse().unwrap(), 24).unwrap(),
                ),
                connection_no: i as u16,
            })
        }

        unsafe { std::mem::transmute::<_, [Keys; 5]>(keys) }
    }

    #[derive(Debug, PartialEq)]
    pub struct StoredAccess {
        pub password: String,
        pub users: Vec<uuid::Uuid>,
        pub keys: Vec<(uuid::Uuid, uuid::Uuid)>,
    }

    impl StoredAccess {
        /// Load the password hash, users and (user, key) ids of a device.
        pub async fn load(cid: &str) -> Self {
            use db_connector::schema::allowed_users::dsl as allowed_users;
            use db_connector::schema::chargers::dsl as chargers;
            use db_connector::schema::wg_keys::dsl as wg_keys;

            let cid = uuid::Uuid::from_str(cid).unwrap();
            let mut conn = test_connection_pool().get().await.unwrap();
            Self {
                password: chargers::chargers
                    .find(cid)
                    .select(chargers::password)
                    .get_result(&mut conn)
                    .await
                    .unwrap(),
                users: allowed_users::allowed_users
                    .filter(allowed_users::charger_id.eq(cid))
                    .select(allowed_users::user_id)
                    .order(allowed_users::user_id)
                    .load(&mut conn)
                    .await
                    .unwrap(),
                keys: wg_keys::wg_keys
                    .filter(wg_keys::charger_id.eq(cid))
                    .select((wg_keys::user_id, wg_keys::id))
                    .order(wg_keys::id)
                    .load(&mut conn)
                    .await
                    .unwrap(),
            }
        }

        pub fn without_user(mut self, uid: uuid::Uuid) -> Self {
            self.users.retain(|user| *user != uid);
            self.keys.retain(|(user, _)| *user != uid);
            self
        }
    }

    pub async fn add_test_device(uid: i32, token: &str) -> TestCharger {
        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(add);
        let app = test::init_service(app).await;

        println!("Id number: {uid}");
        // Mirror the frontend's `encodeUid`: z-base-32 above the cutoff,
        // Flickr-base58 at or below it. This keeps the round-trip through
        // `decode_charger_uid` deterministic for random UIDs.
        let uid_str = encode_charger_uid(uid);
        println!("id: {uid_str}");
        let keys = generate_random_keys();
        let device = AddChargerSchema {
            charger: ChargerSchema {
                uid: uid_str,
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
            .uri("/add")
            .cookie(Cookie::new("access_token", token))
            .set_json(device)
            .to_request();

        let resp = test::call_service(&app, req).await;
        let body: AddChargerResponseSchema = test::read_body_json(resp).await;
        TestCharger {
            uid,
            uuid: body.charger_uuid,
            password: body.charger_password,
        }
    }

    #[actix_web::test]
    async fn test_valid_charger() {
        // Use a deterministic UID at or below the cutoff so this test
        // exercises the historical Flickr-base58 encoding path.
        let uid: i32 = 12345;
        let (mut user, mail) = TestUser::random().await; // store mail
        let token = user.login().await;

        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(add);
        let app = test::init_service(app).await;

        let keys = generate_random_keys();
        let cid = uuid::Uuid::new_v4().to_string();
        let device = AddChargerSchema {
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
            .uri("/add")
            .cookie(Cookie::new("access_token", token))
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
        let (mut user, _) = TestUser::random().await;
        let token = user.login().await.to_owned();

        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(add);
        let app = test::init_service(app).await;

        for psk in invalid_psks() {
            let keys = generate_random_keys();
            let req = test::TestRequest::put()
                .uri("/add")
                .cookie(Cookie::new("access_token", token.clone()))
                .set_json(AddChargerSchema {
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
    async fn concurrent_registration_creates_one_charger() {
        use db_connector::schema::wg_keys::dsl as wg_keys;

        let (_user, mail) = TestUser::random().await;
        let user_id = get_test_uuid(&mail).await.unwrap();
        let state = crate::tests::create_test_state(None);
        let bridge_state = crate::tests::create_test_bridge_state(None);
        let charger_uid = crate::routes::user::tests::random_positive_charger_id();

        let results = futures_util::future::join_all((0..4).map(|_| {
            let keys = generate_random_keys();
            let schema = AddChargerSchema {
                charger: ChargerSchema {
                    uid: encode_charger_uid(charger_uid),
                    charger_pub: keys[0].charger_public.clone(),
                    wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
                    wg_server_ip: "0.0.0.0/0".parse().unwrap(),
                    psk: generate_random_psk(),
                },
                keys,
                name: String::new(),
                note: String::new(),
            };
            register_charger(state.clone(), bridge_state.clone(), schema, user_id, None)
        }))
        .await;
        let ids: std::collections::HashSet<String> = results
            .into_iter()
            .map(|result| result.unwrap().charger_uuid)
            .collect();
        assert_eq!(ids.len(), 1);
        let cid = ids.into_iter().next().unwrap();

        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let key_count: i64 = wg_keys::wg_keys
            .filter(wg_keys::charger_id.eq(uuid::Uuid::from_str(&cid).unwrap()))
            .count()
            .get_result(&mut conn)
            .await
            .unwrap();
        let _ = remove_test_keys(&mail).await;
        remove_allowed_test_users(&cid).await;
        remove_test_device(&cid).await;
        assert_eq!(key_count, 5);
    }

    #[actix_web::test]
    async fn test_valid_charger_with_zbase32_uid() {
        // Exercise the new z-base-32 path: a UID strictly above the cutoff
        // is sent as z-base-32 (mirroring the frontend's `encodeUid`).
        let uid: i32 = 300_000;
        let (mut user, mail) = TestUser::random().await;
        let token = user.login().await;

        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(add);
        let app = test::init_service(app).await;

        let keys = generate_random_keys();
        let cid = uuid::Uuid::new_v4().to_string();
        let uid_str = encode_charger_uid(uid);
        // Sanity-check: the UID > cutoff should have been z-base-32 encoded.
        assert_eq!(zbase32_decode(&uid_str), Some(uid as u32));
        let device = AddChargerSchema {
            charger: ChargerSchema {
                uid: uid_str,
                charger_pub: keys[0].charger_public.clone(),
                wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
                wg_server_ip: "0.0.0.0/0".parse().unwrap(),
                psk: generate_random_psk(),
            },
            keys,
            name: String::new(),
            note: String::new(),
        };

        let req = test::TestRequest::put()
            .uri("/add")
            .cookie(Cookie::new("access_token", token))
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
    async fn test_update_charger() {
        use db_connector::schema::allowed_users::dsl as allowed_users;
        use db_connector::schema::wg_keys::dsl as wg_keys;
        use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};

        let (mut user, mail) = TestUser::random().await; // store mail
        let token = user.login().await.to_owned();
        let device = user.add_random_charger().await;
        let device_id = uuid::Uuid::from_str(&device.uuid).unwrap();
        let user_id = get_test_uuid(&mail).await.unwrap();
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let original_added_at: Option<chrono::NaiveDateTime> = allowed_users::allowed_users
            .filter(allowed_users::charger_id.eq(device_id))
            .filter(allowed_users::user_id.eq(user_id))
            .select(allowed_users::added_at)
            .first(&mut conn)
            .await
            .unwrap();
        assert!(original_added_at.is_some());
        drop(conn);

        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(add);
        let app = init_service(app).await;

        let keys = generate_random_keys();
        let device_schema = AddChargerSchema {
            charger: ChargerSchema {
                uid: encode_charger_uid(device.uid),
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
            .uri("/add")
            .cookie(Cookie::new("access_token", token))
            .set_json(device_schema)
            .to_request();

        let resp = test::call_service(&app, req).await;
        println!("{resp:?}");
        println!("{:?}", resp.response().body());
        assert!(resp.status().is_success());

        let body: AddChargerResponseSchema = test::read_body_json(resp).await;
        let user_uuid = get_test_uuid(&mail).await.unwrap().to_string();
        assert_eq!(body.user_id, user_uuid);
        assert_eq!(body.charger_uuid, device.uuid);

        let uuid = uuid::Uuid::from_str(&body.charger_uuid).unwrap();
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let added_at: Option<chrono::NaiveDateTime> = allowed_users::allowed_users
            .filter(allowed_users::charger_id.eq(uuid))
            .filter(allowed_users::user_id.eq(user_id))
            .select(allowed_users::added_at)
            .first(&mut conn)
            .await
            .unwrap();
        assert_eq!(added_at, original_added_at);
        let keys: Vec<WgKey> = wg_keys::wg_keys
            .filter(wg_keys::charger_id.eq(uuid))
            .select(WgKey::as_select())
            .load::<WgKey>(&mut conn)
            .await
            .unwrap();
        assert_eq!(keys.len(), 5);
    }

    #[actix_web::test]
    async fn co_user_registration_keeps_access_of_other_users() {
        let (mut user, _) = TestUser::random().await;
        let token = user.login().await.to_owned();
        let mail = user.get_mail().to_owned(); // get mail for UUID check

        let (mut user2, _) = TestUser::random().await;
        user2.login().await;
        let device = user2.add_random_charger().await;
        user2
            .allow_user(
                &mail,
                UserAuth::LoginKey(BASE64_STANDARD.encode(user.get_login_key().await)),
                &device,
            )
            .await;

        let user_id = get_test_uuid(&mail).await.unwrap();
        let owner_id = get_test_uuid(&user2.mail).await.unwrap();
        let before = StoredAccess::load(&device.uuid).await;
        assert_eq!(before.users.len(), 2);

        let bridge_state = crate::tests::create_test_bridge_state(None);
        let (_, mut user_tab) = bridge_state.state_update_clients.subscribe(user_id).await;
        let (_, mut owner_tab) = bridge_state.state_update_clients.subscribe(owner_id).await;
        let app = App::new()
            .configure(configure)
            .app_data(bridge_state)
            .wrap(JwtMiddleware)
            .service(add);
        let app = init_service(app).await;

        let keys = generate_random_keys();
        let device_schema = AddChargerSchema {
            charger: ChargerSchema {
                uid: encode_charger_uid(device.uid),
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
            .uri("/add")
            .cookie(Cookie::new("access_token", token))
            .set_json(device_schema)
            .to_request();

        let resp = test::call_service(&app, req).await;
        println!("{resp:?}");
        println!("{:?}", resp.response().body());
        assert_eq!(resp.status(), 200);

        let body: AddChargerResponseSchema = test::read_body_json(resp).await;
        assert_eq!(body.user_id, user_id.to_string());

        let old = StoredAccess::load(&device.uuid).await;
        let new = StoredAccess::load(&body.charger_uuid).await;
        remove_test_device(&body.charger_uuid).await;

        assert_ne!(body.charger_uuid, device.uuid);
        assert_eq!(old, before.without_user(user_id));
        assert_eq!(old.users, [owner_id]);
        assert_eq!(old.keys.len(), 5);
        assert_eq!(new.users, [user_id]);
        assert_eq!(new.keys.len(), 5);

        assert!(
            matches!(user_tab.try_recv().unwrap(), StateUpdateMessage::DeviceRemoved { charger_id } if charger_id == device.uuid)
        );
        assert!(
            matches!(user_tab.try_recv().unwrap(), StateUpdateMessage::StateChange { charger } if charger.id == body.charger_uuid)
        );
        assert!(owner_tab.try_recv().is_err());
    }

    #[actix_web::test]
    async fn test_add_existing_charger() {
        let (mut user, _) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;

        let (mut user2, _) = TestUser::random().await;
        let user2_mail = user2.get_mail().to_owned(); // store user2 mail
        let token = user2.login().await.to_owned();

        let app = App::new()
            .configure(configure)
            .wrap(JwtMiddleware)
            .service(add);
        let app = init_service(app).await;

        let keys = generate_random_keys();
        let device_schema = AddChargerSchema {
            charger: ChargerSchema {
                uid: encode_charger_uid(device.uid),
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
            .uri("/add")
            .cookie(Cookie::new("access_token", token))
            .set_json(device_schema)
            .to_request();

        let resp = test::call_service(&app, req).await;
        println!("{resp:?}");
        println!("{:?}", resp.response().body());
        assert_eq!(resp.status().as_u16(), 200);

        let body: AddChargerResponseSchema = test::read_body_json(resp).await;
        let user2_uuid = get_test_uuid(&user2_mail).await.unwrap().to_string();
        assert_eq!(body.user_id, user2_uuid);
    }

    #[actix_web::test]
    async fn test_key_validator_valid_key() {
        let mut private_key = [0u8; 32];
        SysRng.try_fill_bytes(&mut private_key).unwrap();

        let key = x25519::StaticSecret::from(private_key);
        let key = BASE64_STANDARD.encode(key);
        assert_eq!(Ok(()), validate_wg_key(key.as_str()))
    }

    #[actix_web::test]
    async fn test_key_validator_invalid_key() {
        let mut private_key = [0u8; 32];
        SysRng.try_fill_bytes(&mut private_key).unwrap();
        let key = x25519::StaticSecret::from(private_key);
        let key = BASE64_STANDARD.encode(key);
        assert!(validate_wg_key(&key[0..key.len() - 2]).is_err());

        let key = vec![0u8; 20];
        let key = BASE64_STANDARD.encode(key);
        assert!(validate_wg_key(&key).is_err());

        let key = vec![0u8; 50];
        let key = BASE64_STANDARD.encode(key);
        assert!(validate_wg_key(&key).is_err());
    }

    #[actix_web::test]
    async fn test_validate_add_charger_schema() {
        let keys = generate_random_keys();
        let schema = AddChargerSchema {
            charger: ChargerSchema {
                // Use a value at or below the cutoff so this exercises the
                // historical Flickr-base58 encoding path.
                uid: encode_charger_uid(
                    random_positive_charger_id() % (ZBASE32_UID_THRESHOLD as i32 + 1),
                ),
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

        assert!(validate_add_charger_schema(&schema).is_ok());
    }

    #[actix_web::test]
    async fn test_validate_add_charger_schema_with_zbase32_uid() {
        let keys = generate_random_keys();
        let schema = AddChargerSchema {
            charger: ChargerSchema {
                // UID strictly above the cutoff -> z-base-32 encoding.
                uid: encode_charger_uid((ZBASE32_UID_THRESHOLD as i32) + 1),
                charger_pub: keys[0].charger_public.clone(),
                wg_charger_ip: "0.0.0.0/0".parse().unwrap(),
                wg_server_ip: "0.0.0.0/0".parse().unwrap(),
                psk: generate_random_psk(),
            },
            keys,
            name: String::new(),
            note: String::new(),
        };

        assert!(validate_add_charger_schema(&schema).is_ok());
    }

    #[test]
    fn zbase32_decode_matches_known_values() {
        // 0
        assert_eq!(zbase32_decode("y"), Some(0));
        // 1
        assert_eq!(zbase32_decode("b"), Some(1));
        // 32 = 1*32 + 0
        assert_eq!(zbase32_decode("by"), Some(32));
        // 32^3 - 1 = 32767 = 31*32^2 + 31*32 + 31
        assert_eq!(zbase32_decode("999"), Some(32_u32.pow(3) - 1));
        // Threshold value (encoded as base58 by the frontend, but the decoder
        // is purely arithmetic and doesn't care about the threshold).
        assert_eq!(zbase32_decode("855m"), Some(257_899));
        // 257_900 = 7*32^3 + 27*32^2 + 27*32 + 12
        assert_eq!(zbase32_decode("855c"), Some(257_900));
        // u32::MAX
        assert_eq!(zbase32_decode("d999999"), Some(u32::MAX));
    }

    #[test]
    fn zbase32_decode_is_case_insensitive() {
        assert_eq!(zbase32_decode("Y"), Some(0));
        assert_eq!(zbase32_decode("B"), Some(1));
        assert_eq!(zbase32_decode("BY"), Some(32));
        assert_eq!(zbase32_decode("d999999"), zbase32_decode("D999999"));
    }

    #[test]
    fn zbase32_decode_rejects_invalid_characters() {
        // '0', 'l', 'v', '2' are not in the z-base-32 alphabet.
        assert_eq!(zbase32_decode("0"), None);
        assert_eq!(zbase32_decode("l"), None);
        assert_eq!(zbase32_decode("v"), None);
        assert_eq!(zbase32_decode("2"), None);
        assert_eq!(zbase32_decode("y0"), None);
        // Characters that aren't ASCII at all are also rejected.
        assert_eq!(zbase32_decode("\u{00e9}"), None);
    }

    #[test]
    fn zbase32_encode_matches_known_values() {
        // The frontend's `intToZBase32` reference values, cross-checked so
        // that `zbase32_encode` and `zbase32_decode` round-trip.
        assert_eq!(zbase32_encode(0), "y");
        assert_eq!(zbase32_encode(1), "b");
        assert_eq!(zbase32_encode(31), "9");
        assert_eq!(zbase32_encode(32), "by");
        assert_eq!(zbase32_encode(257_899), "855m");
        assert_eq!(zbase32_encode(257_900), "855c");
        assert_eq!(zbase32_encode(u32::MAX), "d999999");
    }

    #[test]
    fn zbase32_encode_decode_round_trip() {
        // A spread of values around and above the cutoff.
        for value in [
            0u32,
            1,
            31,
            32,
            33,
            ZBASE32_UID_THRESHOLD - 1,
            ZBASE32_UID_THRESHOLD,
            ZBASE32_UID_THRESHOLD + 1,
            1_000_000,
            u32::MAX - 1,
            u32::MAX,
        ] {
            let encoded = zbase32_encode(value);
            assert_eq!(
                zbase32_decode(&encoded),
                Some(value),
                "z-base-32 round-trip failed for {value}: encoded as {encoded}",
            );
        }
    }

    #[test]
    fn decode_charger_uid_picks_zbase32_above_threshold() {
        // 257_900 is the smallest UID the frontend encodes as z-base-32.
        assert_eq!(decode_charger_uid("855c"), Some(257_900));
        // Larger values round-trip too.
        assert_eq!(decode_charger_uid("d999999"), Some(u32::MAX as i32));
    }

    #[test]
    fn decode_charger_uid_picks_base58_at_or_below_threshold() {
        // 257_899 is the largest UID the frontend encodes as base58, so the
        // canonical encoding is the Flickr-base58 form (using `to_be_bytes` to
        // match the roundtrip the rest of the code performs).
        let base58_257_899 = bs58::encode(257_899_i32.to_be_bytes())
            .with_alphabet(bs58::Alphabet::FLICKR)
            .into_string();
        assert_eq!(decode_charger_uid(&base58_257_899), Some(257_899));
        // The string "855m" decodes to 257_899 in z-base-32, but since that
        // value is not above the threshold we treat it as Flickr-base58,
        // which decodes to a different (still-valid) UID.
        assert_eq!(decode_charger_uid("855m"), Some(1_379_492));
        // UID 100 in base58 (matches what the test fixtures encode).
        let base58_100 = bs58::encode(100_i32.to_be_bytes())
            .with_alphabet(bs58::Alphabet::FLICKR)
            .into_string();
        assert_eq!(decode_charger_uid(&base58_100), Some(100));
    }

    #[test]
    fn decode_charger_uid_rejects_garbage() {
        // '0' is invalid in both alphabets.
        assert_eq!(decode_charger_uid("0"), None);
        // 'l' is invalid in both alphabets.
        assert_eq!(decode_charger_uid("l"), None);
        // Mixed invalid characters are caught even mid-string.
        assert_eq!(decode_charger_uid("by0"), None);
    }

    #[test]
    fn validate_charger_id_rejects_long_uids_before_decoding() {
        for uid in [1, 57, ZBASE32_UID_THRESHOLD as i32, 300_000, i32::MAX] {
            assert!(validate_charger_id(&encode_charger_uid(uid)).is_ok());
        }
        assert!(validate_charger_id(&zbase32_encode(u32::MAX)).is_ok());

        // Leading zeros are valid in z-base-32, so only the length is wrong.
        let padded = format!("{:y>8}", zbase32_encode(300_000));
        assert_eq!(decode_charger_uid(&padded), Some(300_000));
        assert!(validate_charger_id(&padded).is_err());
    }

    #[test]
    fn validate_charger_id_accepts_zbase32_above_threshold() {
        // 257_900 in z-base-32 is "855c".
        assert!(validate_charger_id("855c").is_ok());
        // u32::MAX in z-base-32 is "d999999".
        assert!(validate_charger_id("d999999").is_ok());
    }

    #[test]
    fn validate_charger_id_accepts_base58_at_or_below_threshold() {
        // 257_899 in base58.
        let base58_257_899 = bs58::encode(257_899_i32.to_be_bytes())
            .with_alphabet(bs58::Alphabet::FLICKR)
            .into_string();
        assert!(validate_charger_id(&base58_257_899).is_ok());
        // 0 in base58.
        let base58_0 = bs58::encode(0_i32.to_be_bytes())
            .with_alphabet(bs58::Alphabet::FLICKR)
            .into_string();
        assert!(validate_charger_id(&base58_0).is_ok());
    }

    #[test]
    fn validate_charger_id_rejects_invalid_input() {
        // '0' is not in either alphabet.
        assert!(validate_charger_id("0").is_err());
        // 'l' is not in either alphabet.
        assert!(validate_charger_id("l").is_err());
        // Non-ASCII characters are rejected.
        assert!(validate_charger_id("\u{00e9}").is_err());
    }

    #[test]
    fn encode_charger_uid_picks_zbase32_above_threshold() {
        // UIDs strictly greater than the cutoff are encoded as z-base-32.
        assert_eq!(encode_charger_uid(257_900), zbase32_encode(257_900));
        assert_eq!(
            encode_charger_uid(i32::MAX),
            zbase32_encode(i32::MAX as u32),
        );
    }

    #[test]
    fn encode_charger_uid_picks_base58_at_or_below_threshold() {
        // The boundary value and everything below it keeps the historical
        // Flickr-base58 encoding.
        let base58_257_899 = bs58::encode(257_899_i32.to_be_bytes())
            .with_alphabet(bs58::Alphabet::FLICKR)
            .into_string();
        assert_eq!(encode_charger_uid(257_899), base58_257_899);
        let base58_0 = bs58::encode(0_i32.to_be_bytes())
            .with_alphabet(bs58::Alphabet::FLICKR)
            .into_string();
        assert_eq!(encode_charger_uid(0), base58_0);
    }

    #[test]
    fn encode_charger_uid_round_trips_through_decode() {
        // For the base58 branch we need UIDs whose Flickr-base58 form
        // contains a character that's not in the z-base-32 alphabet
        // (case-insensitively) — that is, '0', '2', 'l', or 'v' — to
        // guarantee the round-trip through `decode_charger_uid` is
        // unambiguous. Without that the string is also a valid zbase32
        // string of a much larger value and the decoder picks the wrong
        // branch.
        for uid in [100i32, 101, 257_899] {
            let encoded = encode_charger_uid(uid);
            assert!(
                encoded.chars().any(|c| matches!(c, '0' | '2' | 'l' | 'v' | 'L' | 'V')),
                "test fixture invariant: base58 string for uid {uid} should contain a disambiguating char (0/2/l/v); got {encoded:?}",
            );
            assert_eq!(
                decode_charger_uid(&encoded),
                Some(uid),
                "round-trip failed for uid {uid}: encoded as {encoded}",
            );
        }
        // For the z-base-32 branch the decoder is unambiguous because any
        // string that decodes to a value > the cutoff must be z-base-32.
        for uid in [ZBASE32_UID_THRESHOLD as i32 + 1, 1_000_000, i32::MAX] {
            let encoded = encode_charger_uid(uid);
            assert_eq!(
                zbase32_decode(&encoded),
                Some(uid as u32),
                "test fixture invariant: z-base-32 string for uid {uid} should round-trip; got {encoded:?}",
            );
            assert_eq!(
                decode_charger_uid(&encoded),
                Some(uid),
                "round-trip failed for uid {uid}: encoded as {encoded}",
            );
        }
    }
}

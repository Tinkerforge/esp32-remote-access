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

use std::{str::FromStr, sync::Arc};

use actix_web::web;
use db_connector::models::chargers::Charger;
use db_connector::models::users::User;
use diesel::result::Error::NotFound;
use diesel::{
    BoolExpressionMethods, ExpressionMethods, OptionalExtension, QueryDsl, SelectableHelper,
};
use diesel_async::pooled_connection::deadpool::Object as PoolObject;
use diesel_async::{AsyncConnection, AsyncPgConnection, RunQueryDsl};
#[cfg(not(test))]
use lettre::message::header::ContentType;
use lettre::{message::IntoBody, Address};
#[cfg(not(test))]
use lettre::{Message, Transport};
use rand::RngExt;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::{error::Error, routes::charger::add::password_matches, AppState, BridgeState};

/// Connection handle returned by [`get_connection`]. This is a `diesel-async`
/// `deadpool::Object<AsyncPgConnection>`: it derefs to `&mut AsyncPgConnection`
/// so callers can pass `&mut conn` directly to the async diesel query dsl.
pub type DbConnection = PoolObject<AsyncPgConnection>;

pub async fn get_connection(state: &web::Data<AppState>) -> actix_web::Result<DbConnection> {
    match state.pool.get().await {
        Ok(conn) => Ok(conn),
        Err(err) => {
            log::error!("Failed to get database connection: {err}");
            Err(Error::InternalError.into())
        }
    }
}

pub fn generate_random_bytes() -> Vec<u8> {
    let mut rng = rand::rng();
    (0..24).map(|_| rng.random_range(0..255)).collect()
}

pub fn as_u8_slice<T: Sized>(p: &T) -> &[u8] {
    unsafe {
        ::core::slice::from_raw_parts((p as *const T) as *const u8, ::core::mem::size_of::<T>())
    }
}

pub fn parse_uuid(uuid: &str) -> actix_web::Result<uuid::Uuid> {
    match uuid::Uuid::from_str(uuid) {
        Ok(v) => Ok(v),
        Err(err) => Err(actix_web::error::ErrorBadRequest(err)),
    }
}

pub async fn get_charger_by_uid(
    uid: i32,
    password: Option<String>,
    state: &web::Data<AppState>,
) -> actix_web::Result<Charger> {
    let password = if let Some(password) = password {
        password
    } else {
        return Err(actix_web::error::ErrorBadRequest("Password is missing"));
    };

    // Fetch all candidate chargers and release the connection before doing
    // any password verification work. `password_matches` calls the hasher
    // which is an `.await` on a separate channel; holding a pool slot for
    // its duration just stalls other queries that could otherwise run.
    let devices: Vec<Charger> = {
        let mut conn = get_connection(state).await?;
        use db_connector::schema::chargers::dsl;

        match dsl::chargers
            .filter(dsl::uid.eq(uid))
            .select(Charger::as_select())
            .load(&mut conn)
            .await
        {
            Ok(c) => c,
            Err(diesel::result::Error::NotFound) => {
                return Err(Error::ChargerCredentialsWrong.into())
            }
            Err(_err) => return Err(Error::InternalError.into()),
        }
    };

    for c in devices.into_iter() {
        if password_matches(&password, &c.password, &state.hasher).await? {
            return Ok(c);
        }
    }

    Err(Error::ChargerCredentialsWrong.into())
}

pub async fn get_charger_from_db(
    charger_id: uuid::Uuid,
    state: &web::Data<AppState>,
) -> actix_web::Result<Charger> {
    let mut conn = get_connection(state).await?;
    use db_connector::schema::chargers::dsl::*;

    let device: Charger = match chargers
        .filter(id.eq(charger_id))
        .select(Charger::as_select())
        .get_result(&mut conn)
        .await
    {
        Ok(c) => c,
        Err(diesel::result::Error::NotFound) => return Err(Error::WrongCredentials.into()),
        Err(_err) => return Err(Error::InternalError.into()),
    };

    Ok(device)
}

pub async fn get_last_charge_log_upload_hash(
    charger_id: uuid::Uuid,
    state: &web::Data<AppState>,
) -> actix_web::Result<Vec<Option<Vec<u8>>>> {
    let mut conn = get_connection(state).await?;
    use db_connector::schema::chargers::dsl::*;

    let hashes: Vec<Option<Vec<u8>>> = match chargers
        .filter(id.eq(charger_id))
        .select(last_charge_log_upload_hash)
        .get_result(&mut conn)
        .await
    {
        Ok(value) => value,
        Err(NotFound) => return Err(Error::ChargerDoesNotExist.into()),
        Err(_err) => return Err(Error::InternalError.into()),
    };

    Ok(hashes)
}

/// Lock the user row so account changes for this user are serialized.
/// Transactions that also lock chargers must lock users first.
pub async fn lock_user(conn: &mut AsyncPgConnection, uid: uuid::Uuid) -> Result<User, Error> {
    use db_connector::schema::users::dsl::*;

    users
        .find(uid)
        .select(User::as_select())
        .for_update()
        .get_result(conn)
        .await
        .map_err(|err| match err {
            NotFound => Error::UserDoesNotExist,
            err => err.into(),
        })
}

/// Lock the charger row so access changes for this charger are serialized.
pub async fn lock_charger(conn: &mut AsyncPgConnection, cid: uuid::Uuid) -> Result<Charger, Error> {
    use db_connector::schema::chargers::dsl::*;

    chargers
        .find(cid)
        .select(Charger::as_select())
        .for_update()
        .get_result(conn)
        .await
        .map_err(|err| match err {
            NotFound => Error::ChargerDoesNotExist,
            err => err.into(),
        })
}

const EMAIL_LOCK_NAMESPACE: i32 = 0x656d61;

/// Serialize claims on an email address until the transaction ends. Needed
/// because uniqueness also covers addresses reserved in `old_email` and
/// `email_reverts`.
pub async fn lock_email(conn: &mut AsyncPgConnection, mail: &str) -> Result<(), Error> {
    diesel::sql_query("SELECT pg_advisory_xact_lock($1, hashtext($2))")
        .bind::<diesel::sql_types::Integer, _>(EMAIL_LOCK_NAMESPACE)
        .bind::<diesel::sql_types::Text, _>(mail)
        .execute(conn)
        .await?;
    Ok(())
}

/// Whether another account uses or reserves `mail`. Call after `lock_email`.
pub async fn email_in_use(
    conn: &mut AsyncPgConnection,
    mail: &str,
    except: Option<uuid::Uuid>,
) -> Result<bool, Error> {
    use db_connector::schema::email_reverts::dsl as reverts;
    use db_connector::schema::users::dsl::*;

    let mut accounts = users
        .filter(email.eq(mail).or(old_email.eq(mail)))
        .into_boxed();
    let mut reserved = reverts::email_reverts
        .filter(reverts::email.eq(mail))
        .filter(reverts::created.ge(crate::email_revert_cutoff()))
        .into_boxed();
    if let Some(except) = except {
        accounts = accounts.filter(id.ne(except));
        reserved = reserved.filter(reverts::user_id.ne(except));
    }
    Ok(
        diesel::select(diesel::dsl::exists(accounts).or(diesel::dsl::exists(reserved)))
            .get_result(conn)
            .await?,
    )
}

/// Mark an authorization token as used. Single-use tokens succeed only once.
pub async fn consume_auth_token(
    conn: &mut AsyncPgConnection,
    auth_token: &str,
    uid: uuid::Uuid,
) -> Result<(), Error> {
    use db_connector::schema::authorization_tokens::dsl::*;

    let used = diesel::update(
        authorization_tokens
            .filter(user_id.eq(uid))
            .filter(token.eq(auth_token))
            .filter(use_once.eq(false).or(last_used_at.is_null())),
    )
    .set(last_used_at.eq(chrono::Utc::now().naive_utc()))
    .execute(conn)
    .await?;
    if used > 0 {
        return Ok(());
    }

    check_auth_token(conn, auth_token, uid).await?;
    Err(Error::AuthorizationTokenAlreadyUsed)
}

/// Check that an authorization token could be consumed without consuming it.
/// Used to reject requests before expensive work.
pub async fn check_auth_token(
    conn: &mut AsyncPgConnection,
    auth_token: &str,
    uid: uuid::Uuid,
) -> Result<(), Error> {
    use db_connector::schema::authorization_tokens::dsl::*;

    let used_once: Option<(bool, Option<chrono::NaiveDateTime>)> = authorization_tokens
        .filter(user_id.eq(uid))
        .filter(token.eq(auth_token))
        .select((use_once, last_used_at))
        .first(conn)
        .await
        .optional()?;
    match used_once {
        None => Err(Error::AuthorizationTokenInvalid),
        Some((true, Some(_))) => Err(Error::AuthorizationTokenAlreadyUsed),
        Some(_) => Ok(()),
    }
}

/// Remove the access of `uids` to the charger, including their keys and
/// grouping memberships. The caller must hold the charger lock.
pub async fn revoke_access(
    conn: &mut AsyncPgConnection,
    cid: uuid::Uuid,
    uids: &[uuid::Uuid],
) -> Result<(), Error> {
    use db_connector::schema::allowed_users::dsl as allowed_users;
    use db_connector::schema::device_grouping_members::dsl as members;
    use db_connector::schema::device_groupings::dsl as groupings;
    use db_connector::schema::wg_keys::dsl as wg_keys;

    diesel::delete(
        allowed_users::allowed_users
            .filter(allowed_users::charger_id.eq(cid))
            .filter(allowed_users::user_id.eq_any(uids)),
    )
    .execute(conn)
    .await?;
    diesel::delete(
        wg_keys::wg_keys
            .filter(wg_keys::charger_id.eq(cid))
            .filter(wg_keys::user_id.eq_any(uids)),
    )
    .execute(conn)
    .await?;
    diesel::delete(
        members::device_grouping_members
            .filter(members::charger_id.eq(cid))
            .filter(
                members::grouping_id.eq_any(
                    groupings::device_groupings
                        .filter(groupings::user_id.eq_any(uids))
                        .select(groupings::id),
                ),
            ),
    )
    .execute(conn)
    .await?;
    Ok(())
}

/// Delete the charger with all its keys and grants. Returns the users that
/// had access. The caller must hold the charger lock.
pub async fn delete_charger_records(
    conn: &mut AsyncPgConnection,
    cid: uuid::Uuid,
) -> Result<Vec<uuid::Uuid>, Error> {
    use db_connector::schema::allowed_users::dsl as allowed_users;
    use db_connector::schema::chargers::dsl as chargers;
    use db_connector::schema::wg_keys::dsl as wg_keys;

    let removed_users =
        diesel::delete(allowed_users::allowed_users.filter(allowed_users::charger_id.eq(cid)))
            .returning(allowed_users::user_id)
            .get_results(conn)
            .await?;
    diesel::delete(wg_keys::wg_keys.filter(wg_keys::charger_id.eq(cid)))
        .execute(conn)
        .await?;
    diesel::delete(chargers::chargers.find(cid))
        .execute(conn)
        .await?;
    Ok(removed_users)
}

/// Check a name that a user wants to set. Stored names can be older than this
/// check, so do not use it for names that stay the same.
pub fn check_new_name(name: &str) -> Result<(), Error> {
    if name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(Error::InvalidName);
    }
    Ok(())
}

/// `validator` accepts some addresses that `lettre` can not send mails to.
pub fn check_new_email(email: &str) -> Result<(), Error> {
    email
        .parse::<Address>()
        .map(|_| ())
        .map_err(|_| Error::InvalidEmail)
}

/// Bounded queue for account mails. Charge logs have their own slots, so large
/// attachments do not delay account mails.
pub struct MailQueue {
    waiting: Arc<Semaphore>,
    workers: Arc<Semaphore>,
}

impl Default for MailQueue {
    fn default() -> Self {
        Self {
            waiting: Arc::new(Semaphore::new(200)),
            workers: Arc::new(Semaphore::new(4)),
        }
    }
}

impl MailQueue {
    /// Reserve a place before changing the database, so that no account waits
    /// for a mail that is never sent.
    pub fn reserve(&self) -> Result<MailSlot, Error> {
        let waiting = Arc::clone(&self.waiting).try_acquire_owned().map_err(|_| {
            log::error!("Mail queue is full");
            Error::MailQueueFull
        })?;
        Ok(MailSlot {
            waiting,
            workers: Arc::clone(&self.workers),
        })
    }
}

pub struct MailSlot {
    waiting: OwnedSemaphorePermit,
    workers: Arc<Semaphore>,
}

impl MailSlot {
    pub fn send(
        self,
        email: String,
        subject: &'static str,
        body: String,
        state: web::Data<AppState>,
    ) {
        #[cfg(test)]
        SENT_MAILS
            .lock()
            .unwrap()
            .push((email.clone(), body.clone()));

        tokio::spawn(async move {
            let _waiting = self.waiting;
            let Ok(_worker) = self.workers.acquire().await else {
                return;
            };
            if let Err(err) =
                tokio::task::spawn_blocking(move || send_email(&email, subject, body, &state)).await
            {
                log::error!("Email worker failed: {err}");
            }
        });
    }
}

#[cfg(test)]
static SENT_MAILS: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());

#[cfg(test)]
pub fn fill_mail_queue(state: &AppState) -> Vec<MailSlot> {
    std::iter::from_fn(|| state.mail_queue.reserve().ok()).collect()
}

/// Bodies of all account mails to this address.
#[cfg(test)]
pub fn sent_mails(email: &str) -> Vec<String> {
    SENT_MAILS
        .lock()
        .unwrap()
        .iter()
        .filter(|(recipient, _)| recipient == email)
        .map(|(_, body)| body.clone())
        .collect()
}

#[cfg(not(test))]
fn message_builder(
    email: &str,
    subject: &str,
    state: &AppState,
) -> Result<lettre::message::MessageBuilder, Box<dyn std::error::Error>> {
    Ok(Message::builder()
        .from(format!("{} <{}>", state.sender_name, state.sender_email).parse()?)
        .to(email.parse::<Address>()?.into())
        .subject(subject))
}

pub fn send_email(email: &str, subject: &str, body: String, state: &web::Data<AppState>) {
    #[cfg(not(test))]
    {
        if let Some(ref mailer) = state.mailer {
            log::info!("Sending email to {email:?} with subject {subject:?}");
            let result = message_builder(email, subject, state)
                .and_then(|builder| Ok(builder.header(ContentType::TEXT_HTML).body(body)?))
                .and_then(|message| Ok(mailer.send(&message)?));

            match result {
                Ok(_) => log::info!("Email sent to {email:?} with subject {subject:?}"),
                Err(e) => {
                    log::error!("Could not send email to {email:?} with subject {subject:?}: {e:?}")
                }
            }
        } else {
            log::error!(
                "No mailer configured, email to {email:?} with subject {subject:?} not sent"
            );
        }
    }

    #[cfg(test)]
    {
        let _ = body;
        let _ = state;
        println!("Test mode: Email would be sent to {email} with subject '{subject}'");
    }
}

/// Send an email with a binary attachment (chargelog)
pub async fn send_email_with_attachment<T: IntoBody + Send + 'static>(
    email: &str,
    subject: &str,
    body: String,
    attachment_data: T,
    attachment_filename: &str,
    state: &web::Data<AppState>,
) -> Result<(), Error> {
    // Reserve capacity before offloading MIME encoding and SMTP. Keep the
    // permit inside the worker so cancellation cannot exceed the limit.
    static MAIL_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let permit = MAIL_SLOTS
        .acquire()
        .await
        .map_err(|_| Error::InternalError)?;
    let recipient = email.to_owned();
    let email_subject = subject.to_owned();
    let filename = attachment_filename.to_owned();
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        send_email_with_attachment_blocking(
            &recipient,
            &email_subject,
            body,
            attachment_data,
            &filename,
            &state,
        )
    })
    .await
    .map_err(|err| {
        log::error!(
            "Email worker failed for {email:?} with subject {subject:?} and attachment {attachment_filename:?}: {err}"
        );
        Error::InternalError
    })?
}

fn send_email_with_attachment_blocking<T: IntoBody>(
    email: &str,
    subject: &str,
    body: String,
    attachment_data: T,
    attachment_filename: &str,
    state: &web::Data<AppState>,
) -> Result<(), Error> {
    #[cfg(not(test))]
    {
        if let Some(ref mailer) = state.mailer {
            log::info!(
                "Sending email to {email:?} with subject {subject:?} and attachment {attachment_filename:?}"
            );
            let multipart = lettre::message::MultiPart::mixed()
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(lettre::message::header::ContentType::TEXT_HTML)
                        .body(body),
                )
                .singlepart(
                    lettre::message::Attachment::new(attachment_filename.to_string()).body(
                        attachment_data,
                        lettre::message::header::ContentType::parse("application/octet-stream")
                            .unwrap(),
                    ),
                );

            let result = message_builder(email, subject, state)
                .and_then(|builder| Ok(builder.multipart(multipart)?))
                .and_then(|message| Ok(mailer.send(&message)?));

            match result {
                Ok(_) => log::info!(
                    "Email sent to {email:?} with subject {subject:?} and attachment {attachment_filename:?}"
                ),
                Err(e) => {
                    log::error!(
                        "Could not send email to {email:?} with subject {subject:?} and attachment {attachment_filename:?}: {e:?}"
                    );
                    return Err(Error::InternalError);
                }
            }
        } else {
            log::error!(
                "No mailer configured, email to {email:?} with subject {subject:?} and attachment {attachment_filename:?} not sent"
            );
            return Err(Error::InternalError);
        }
    }

    #[cfg(test)]
    {
        let _ = body;
        let _ = state;
        let _ = attachment_data;
        let _ = attachment_filename;
        println!(
            "Test mode: Email would be sent to {email} with subject '{subject}' and attachment {attachment_filename}"
        );
    }
    Ok(())
}

pub async fn update_charger_state_change(
    charger_id: uuid::Uuid,
    state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'_>>,
) {
    {
        let Ok(mut conn) = get_connection(&state).await else {
            log::error!("Failed to get database connection for updating charger state change");
            return;
        };
        use db_connector::schema::chargers::dsl::*;

        match diesel::update(chargers)
            .filter(id.eq(charger_id))
            .set(last_state_change.eq(Some(chrono::Utc::now().naive_utc())))
            .execute(&mut conn)
            .await
        {
            Ok(_) => {}
            Err(_err) => {
                log::error!("Failed to update last_state_change for charger {charger_id}: {_err}");
            }
        }
    }

    // Notify connected clients about state change. This acquires its own
    // connection internally; we explicitly release the slot above before
    // crossing this await boundary.
    notify_state_change(charger_id, state, bridge_state).await;
}

pub(crate) async fn notify_state_change(
    charger_id: uuid::Uuid,
    state: web::Data<AppState>,
    bridge_state: web::Data<BridgeState<'_>>,
) {
    // Removal notices take the same lock, so a snapshot taken before a removal
    // is always delivered before the matching DeviceRemoved.
    let ordering = bridge_state
        .state_update_clients
        .lock_charger_updates(charger_id)
        .await;
    notify_state_change_locked(charger_id, &state, &bridge_state, &ordering).await;
}

/// Like `notify_state_change` for callers that already hold the lock of
/// `charger_id` from `lock_charger_updates`.
pub(crate) async fn notify_state_change_locked(
    charger_id: uuid::Uuid,
    state: &web::Data<AppState>,
    bridge_state: &web::Data<BridgeState<'_>>,
    _ordering: &crate::routes::charger::get_devices::ChargerUpdatesGuard,
) {
    use crate::routes::charger::get_devices::{
        ChargerStatus as Cs, GetChargerSchema, StateUpdateMessage,
    };
    use base64::{prelude::BASE64_STANDARD, Engine};
    use db_connector::models::allowed_users::AllowedUser;
    use db_connector::schema::allowed_users::dsl as allowed_users;
    use db_connector::schema::chargers::dsl as chargers;

    // Build the per-user notifications for the single charger whose state
    // changed. We need:
    //   * the `Charger` row (for global fields like uid, firmware, port,
    //     last_state_change, and the fallback name),
    //   * the `AllowedUser` rows for that charger, so each user gets their
    //     own custom name/note/valid bit instead of someone else's.
    //
    // Both lookups share a single connection that is dropped before we take
    // any of the bridge mutexes or cross an `.await` that grabs another
    // connection.
    struct UserNotification {
        user_id: uuid::Uuid,
        charger: GetChargerSchema,
    }

    let notifications: Vec<UserNotification> = {
        let Ok(mut conn) = get_connection(state).await else {
            log::error!("Failed to get database connection for fetching charger state");
            return;
        };

        let snapshot = conn
            .build_transaction()
            .repeatable_read()
            .read_only()
            .run(async |conn| {
                let charger: Charger = chargers::chargers
                    .filter(chargers::id.eq(charger_id))
                    .select(Charger::as_select())
                    .get_result(conn)
                    .await?;
                let allowed: Vec<AllowedUser> = allowed_users::allowed_users
                    .filter(allowed_users::charger_id.eq(charger_id))
                    .select(AllowedUser::as_select())
                    .load(conn)
                    .await?;
                Ok::<_, diesel::result::Error>((charger, allowed))
            })
            .await;
        let (charger, allowed) = match snapshot {
            Ok(v) => v,
            Err(diesel::result::Error::NotFound) => {
                log::warn!(
                    "notify_state_change: charger {charger_id} no longer exists, skipping notification"
                );
                return;
            }
            Err(err) => {
                log::error!("Failed to fetch charger {charger_id} for state change: {err:?}");
                return;
            }
        };

        // Snapshot the management map once so every notification agrees on
        // whether the device is currently connected.
        drop(conn);
        let device_map = bridge_state.device_management_map_with_id.lock().await;
        let status = if device_map.contains_key(&charger.id) {
            Cs::Connected
        } else {
            Cs::Disconnected
        };
        drop(device_map);

        allowed
            .into_iter()
            .map(|au| {
                let name = if let Some(name) = au.name {
                    name
                } else if let Some(name) = charger.name.clone() {
                    BASE64_STANDARD.encode(name)
                } else {
                    String::new()
                };

                UserNotification {
                    user_id: au.user_id,
                    charger: GetChargerSchema {
                        id: charger.id.to_string(),
                        uid: charger.uid,
                        name,
                        note: au.note,
                        status: status.clone(),
                        port: charger.webinterface_port,
                        valid: au.valid,
                        last_state_change: charger
                            .last_state_change
                            .map(|ts| ts.and_utc().timestamp()),
                        firmware_version: charger.firmware_version.clone(),
                        added_at: au.added_at.map(|ts| ts.and_utc().timestamp()),
                    },
                }
            })
            .collect()
    };

    for notification in notifications {
        bridge_state
            .state_update_clients
            .send(
                notification.user_id,
                StateUpdateMessage::StateChange {
                    charger: notification.charger,
                },
            )
            .await;
    }
}

/// Sets the last_charge_log_upload_hash for a charger/device.
/// Appends the new hash to the list, keeping only the last 5 entries.
pub async fn set_last_charge_log_upload_hash(
    charger_id: uuid::Uuid,
    hash: Vec<u8>,
    state: &web::Data<AppState>,
) -> actix_web::Result<()> {
    use db_connector::schema::chargers::dsl::*;

    let mut conn = get_connection(state).await?;
    conn.transaction::<_, Error, _>(async |conn| {
        let mut current_hashes: Vec<Option<Vec<u8>>> = chargers
            .find(charger_id)
            .select(last_charge_log_upload_hash)
            .for_update()
            .get_result(conn)
            .await
            .map_err(|err| match err {
                NotFound => Error::ChargerDoesNotExist,
                err => err.into(),
            })?;

        // Add new hash as Some(hash), keep only the last 5
        current_hashes.push(Some(hash));
        if current_hashes.len() > 5 {
            current_hashes = current_hashes.split_off(current_hashes.len() - 5);
        }

        diesel::update(chargers.find(charger_id))
            .set(last_charge_log_upload_hash.eq(current_hashes))
            .execute(conn)
            .await?;
        Ok(())
    })
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{
        routes::user::tests::{get_test_uuid, TestUser},
        tests::create_test_state,
        utils::{consume_auth_token, get_connection},
    };

    #[actix_web::test]
    async fn test_consume_auth_token() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let token = user.create_authorization_token(true).await;
        let user_id = get_test_uuid(&mail).await.unwrap();
        let state = create_test_state(None);
        let mut conn = get_connection(&state).await.unwrap();
        assert!(consume_auth_token(&mut conn, &token.token, user_id)
            .await
            .is_ok());
        assert!(consume_auth_token(&mut conn, &token.token, user_id)
            .await
            .is_err());

        let token = user.create_authorization_token(false).await;
        assert!(consume_auth_token(&mut conn, &token.token, user_id)
            .await
            .is_ok());
        assert!(consume_auth_token(&mut conn, &token.token, user_id)
            .await
            .is_ok());
    }

    #[actix_web::test]
    async fn single_use_auth_token_is_consumed_once_under_concurrency() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let token = user.create_authorization_token(true).await;
        let user_id = get_test_uuid(&mail).await.unwrap();
        let state = create_test_state(None);
        let results = futures_util::future::join_all((0..10).map(|_| {
            let state = state.clone();
            let token = token.token.clone();
            async move {
                let mut conn = get_connection(&state).await.unwrap();
                consume_auth_token(&mut conn, &token, user_id).await
            }
        }))
        .await;
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    }
}

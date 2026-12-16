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

pub mod add;
pub mod add_with_token;
pub mod allow_user;
pub mod get_devices;
pub mod get_key;
pub mod info;
pub mod remove;
pub mod update_note;

use crate::{error::Error, middleware::jwt::JwtMiddleware, utils::get_connection, AppState};
use actix_web::web;
use db_connector::models::allowed_users::AllowedUser;
use diesel::{
    result::Error::NotFound, ExpressionMethods, OptionalExtension, QueryDsl, SelectableHelper,
};
use diesel_async::{AsyncPgConnection, RunQueryDsl as _};

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.configure(configure_authenticated);
    cfg.service(add_with_token::add_with_token);
    cfg.service(allow_user::allow_user);
}

pub fn configure_authenticated(cfg: &mut web::ServiceConfig) {
    let scope = web::scope("/charger")
        .wrap(JwtMiddleware)
        .service(add::add)
        .service(remove::remove)
        .service(get_devices::get_devices)
        .service(update_note::update_note)
        .service(info::charger_info)
        // TODO: Remove this when we stop supporting the old API
        .service(allow_user::allow_user)
        .service(get_key::get_key);
    cfg.service(scope);
}

pub async fn get_charger_uuid(
    conn: &mut AsyncPgConnection,
    device_uid: i32,
    user_id: uuid::Uuid,
) -> Result<Option<uuid::Uuid>, Error> {
    use db_connector::schema::allowed_users::dsl as allowed_users;

    Ok(allowed_users::allowed_users
        .filter(allowed_users::charger_uid.eq(device_uid))
        .filter(allowed_users::user_id.eq(user_id))
        .select(allowed_users::charger_id)
        .first::<uuid::Uuid>(conn)
        .await
        .optional()?)
}

pub async fn has_access(
    conn: &mut AsyncPgConnection,
    uid: uuid::Uuid,
    cid: uuid::Uuid,
) -> Result<bool, Error> {
    use db_connector::schema::allowed_users::dsl::*;

    Ok(diesel::select(diesel::dsl::exists(
        allowed_users
            .filter(user_id.eq(uid))
            .filter(charger_id.eq(cid)),
    ))
    .get_result(conn)
    .await?)
}

pub async fn user_is_allowed(
    state: &web::Data<AppState>,
    uid: uuid::Uuid,
    cid: uuid::Uuid,
) -> Result<(), actix_web::Error> {
    use db_connector::schema::allowed_users::dsl::*;

    let mut conn = get_connection(state).await?;
    let _allowed_user: AllowedUser = match allowed_users
        .filter(user_id.eq(uid))
        .filter(charger_id.eq(cid))
        .select(AllowedUser::as_select())
        .get_result::<AllowedUser>(&mut conn)
        .await
    {
        Ok(u) => u,
        Err(NotFound) => return Err(Error::Unauthorized.into()),
        Err(_err) => return Err(Error::InternalError.into()),
    };

    Ok(())
}

#[cfg(test)]
pub mod tests {
    #[derive(Clone, Debug)]
    pub struct TestCharger {
        pub uid: i32,
        pub uuid: String,
        pub password: String,
    }
}

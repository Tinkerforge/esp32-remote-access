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

use std::net::Ipv4Addr;

use actix_web::{middleware::Logger, App, HttpServer};
use backend::*;
use log::LevelFilter;
use simplelog::{ColorChoice, CombinedLogger, Config, TermLogger, TerminalMode};
use utoipa::{
    openapi::security::{HttpAuthScheme, HttpBuilder, SecurityScheme},
    Modify, OpenApi,
};
use utoipa_swagger_ui::SwaggerUi;

struct JwtToken;

impl Modify for JwtToken {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.as_mut().unwrap();
        components.add_security_scheme(
            "jwt",
            SecurityScheme::Http(
                HttpBuilder::new()
                    .scheme(HttpAuthScheme::Bearer)
                    .bearer_format("JWT")
                    .build(),
            ),
        )
    }
}
struct RefreshToken;

impl Modify for RefreshToken {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.as_mut().unwrap();
        components.add_security_scheme(
            "refresh",
            SecurityScheme::Http(
                HttpBuilder::new()
                    .scheme(HttpAuthScheme::Bearer)
                    .bearer_format("JWT")
                    .build(),
            ),
        )
    }
}

/**
 * Start a server that hosts the api documentation.
 */
#[actix_web::main]
async fn main() {
    CombinedLogger::init(vec![TermLogger::new(
        LevelFilter::Debug,
        Config::default(),
        TerminalMode::Mixed,
        ColorChoice::Auto,
    )])
    .unwrap();

    #[derive(OpenApi)]
    #[openapi(
        paths(
            routes::auth::login::login,
            routes::auth::login::account_login,
            // TODO: Remove after 2027-03-21 together with migrate_session.
            routes::auth::migrate_session::migrate_session,
            routes::auth::register::register,
            routes::auth::verify::verify,
            routes::auth::generate_salt::generate_salt,
            routes::auth::jwt_refresh::jwt_refresh,
            routes::auth::jwt_refresh::account_jwt_refresh,
            routes::auth::end_session::end_session,
            routes::auth::get_login_salt::get_login_salt,
            routes::auth::recovery::recovery,
            routes::auth::revert_email::revert_email,
            routes::auth::start_recovery::start_recovery,
            routes::auth::resend_verification::resend_verification,
            routes::auth::service_token::service_token,
            routes::charger::add::add,
            routes::charger::allow_user::allow_user,
            routes::charger::remove::remove,
            routes::charger::get_key::get_key,
            routes::charger::update_note::update_note,
            routes::charger::add_with_token::add_with_token,
            routes::charger::info::charger_info,
            routes::charger::get_devices::get_devices,
            routes::grouping::create_grouping::create_grouping,
            routes::grouping::delete_grouping::delete_grouping,
            routes::grouping::edit_grouping::edit_grouping,
            routes::grouping::add_device_to_grouping::add_device_to_grouping,
            routes::grouping::remove_device_from_grouping::remove_device_from_grouping,
            routes::grouping::get_groupings::get_groupings,
            routes::selfdestruct::selfdestruct,
            routes::user::me::me,
            routes::user::logout::logout,
            routes::user::update_password::update_password,
            routes::user::update_user::update_user,
            routes::user::get_secret::get_secret,
            routes::user::create_authorization_token::create_authorization_token,
            routes::user::get_authorization_tokens::get_authorization_tokens,
            routes::user::delete_authorization_token::delete_authorization_token,
            routes::user::delete::delete_user,
            routes::check_expiration::check_expiration,
            routes::management::management,
            routes::send_chargelog_to_user::send_chargelog,
            routes::webinterface::get_webinterface,
            ws_udp_bridge::start_ws,
        ),
        components(schemas(
            routes::auth::login::LoginSchema,
            routes::auth::login::AccountSessionResponse,
            routes::auth::jwt_refresh::RefreshResponse,
            routes::auth::register::RegisterSchema,
            routes::auth::recovery::RecoverySchema,
            routes::auth::revert_email::RevertEmailSchema,
            routes::auth::resend_verification::ResendSchema,
            routes::charger::add::AddChargerSchema,
            routes::charger::add::ChargerSchema,
            routes::charger::add::Keys,
            routes::charger::add::AddChargerResponseSchema,
            routes::charger::allow_user::UserAuth,
            routes::charger::allow_user::AllowUserSchema,
            routes::charger::remove::DeleteChargerSchema,
            routes::charger::get_devices::ChargerStatus,
            routes::charger::get_devices::GetChargerSchema,
            routes::charger::update_note::UpdateNoteSchema,
            routes::charger::info::ChargerInfo,
            routes::charger::info::ChargerInfoRequest,
            routes::selfdestruct::SelfdestructSchema,
            routes::charger::get_key::GetWgKeysResponseSchema,
            routes::charger::get_key::Ipv4Fallback,
            routes::charger::add_with_token::AddChargerWithTokenSchema,
            routes::grouping::create_grouping::CreateGroupingSchema,
            routes::grouping::create_grouping::CreateGroupingResponse,
            routes::grouping::delete_grouping::DeleteGroupingSchema,
            routes::grouping::edit_grouping::EditGroupingSchema,
            routes::grouping::edit_grouping::EditGroupingResponse,
            routes::grouping::add_device_to_grouping::AddDeviceToGroupingSchema,
            routes::grouping::add_device_to_grouping::AddDeviceToGroupingResponse,
            routes::grouping::remove_device_from_grouping::RemoveDeviceFromGroupingSchema,
            routes::grouping::get_groupings::GetGroupingsResponse,
            routes::grouping::get_groupings::GroupingInfo,
            routes::user::update_password::PasswordUpdateSchema,
            routes::user::get_secret::GetSecretResponse,
            routes::user::delete::DeleteUserSchema,
            routes::user::create_authorization_token::CreateAuthorizationTokenSchema,
            routes::user::get_authorization_tokens::GetAuthorizationTokensResponseSchema,
            routes::user::delete_authorization_token::DeleteAuthorizationTokenSchema,
            routes::user::update_user::UpdateUserSchema,
            routes::user::me::UserInfo,
            routes::management::ManagementSchema,
            routes::management::ManagementResponseSchema,
            routes::management::ManagementDataVersion,
            routes::management::ManagementDataVersion1,
            routes::management::ManagementDataVersion2,
            routes::management::ConfiguredUser,
            routes::check_expiration::CheckExpirationRequest,
            routes::check_expiration::TokenType,
            models::response_auth_token::ResponseAuthorizationToken,
            routes::send_chargelog_to_user::SendChargelogSchema,
            routes::send_chargelog_to_user::SendChargelogMetadata,
        )),
        modifiers(&JwtToken, &RefreshToken)
    )]
    struct ApiDoc;

    let openapi = ApiDoc::openapi();

    HttpServer::new(move || {
        App::new()
            .wrap(Logger::default())
            .service(SwaggerUi::new("/{_:.*}").url("/api-docs/openapi.json", openapi.clone()))
    })
    .bind((Ipv4Addr::UNSPECIFIED, 12345))
    .unwrap()
    .run()
    .await
    .unwrap();
}

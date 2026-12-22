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

use actix_web::{
    error,
    http::{header::ContentType, StatusCode},
    HttpResponse,
};
use derive_more::{Display, Error};

#[derive(Debug, Display, Error)]
pub enum Error {
    #[display("An internal error occured. Please try again later")]
    InternalError,
    #[display("An account with this email already exists")]
    UserAlreadyExists,
    #[display("Wrong username or password")]
    WrongCredentials,
    #[display("Not verified")]
    NotVerified,
    #[display("Unauthorized")]
    Unauthorized,
    #[display("This charger already exists")]
    ChargerAlreadyExists,
    #[display("User does not exist")]
    UserDoesNotExist,
    #[display("Wg keys do not exist")]
    WgKeysDoNotExist,
    #[display("No unused Key left")]
    AllKeysInUse,
    #[display("Key already in use")]
    WgKeyAlreadyInUse,
    #[display("Charger was not seen yet")]
    ChargerNotSeenYet,
    #[display("Request does not contain a valid ip address")]
    NoValidIp,
    #[display("Charger is currently not connected to the server")]
    ChargerDisconnected,
    #[display("Not an active session")]
    SessionDoesNotExist,
    #[display("The provided credentials are wrong")]
    ChargerCredentialsWrong,
    #[display("Charger does not exist")]
    ChargerDoesNotExist,
    #[display("Invalid payload")]
    InvalidPayload,
    #[display("Recovery token unknown or already used")]
    InvalidRecoveryToken,
    #[display("Authorization token invalid")]
    AuthorizationTokenInvalid,
    #[display("Authorization token already used")]
    AuthorizationTokenAlreadyUsed,
    #[display("Another email change is already pending.")]
    EmailChangePending,
    #[display("The current password is required to change the email address. Please reload the page and try again.")]
    PasswordRequired,
    #[display("Link is invalid, expired or already used")]
    InvalidEmailRevert,
    #[display("The name can have up to 64 characters and no control characters")]
    InvalidName,
    #[display("The email address is not supported")]
    InvalidEmail,
    #[display("Too many emails were sent to this address. Please try again later")]
    TooManyMails,
    #[display("The server can not send emails right now. Please try again later")]
    MailQueueFull,
}

impl error::ResponseError for Error {
    fn error_response(&self) -> HttpResponse {
        HttpResponse::build(self.status_code())
            .insert_header(ContentType::plaintext())
            .body(self.to_string())
    }

    fn status_code(&self) -> StatusCode {
        match *self {
            Self::InternalError => StatusCode::INTERNAL_SERVER_ERROR,
            Self::UserAlreadyExists => StatusCode::CONFLICT,
            Self::WrongCredentials => StatusCode::UNAUTHORIZED,
            Self::NotVerified => StatusCode::FORBIDDEN,
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::ChargerAlreadyExists => StatusCode::CONFLICT,
            Self::UserDoesNotExist => StatusCode::BAD_REQUEST,
            Self::WgKeysDoNotExist => StatusCode::BAD_REQUEST,
            Self::AllKeysInUse => StatusCode::NOT_FOUND,
            Self::WgKeyAlreadyInUse => StatusCode::CONFLICT,
            Self::ChargerNotSeenYet => StatusCode::NOT_FOUND,
            Self::NoValidIp => StatusCode::BAD_REQUEST,
            Self::ChargerDisconnected => StatusCode::BAD_GATEWAY,
            Self::SessionDoesNotExist => StatusCode::UNAUTHORIZED,
            Self::ChargerCredentialsWrong => StatusCode::UNAUTHORIZED,
            Self::ChargerDoesNotExist => StatusCode::BAD_REQUEST,
            Self::InvalidPayload => StatusCode::BAD_REQUEST,
            Self::InvalidRecoveryToken => StatusCode::BAD_REQUEST,
            Self::AuthorizationTokenInvalid => StatusCode::UNAUTHORIZED,
            Self::AuthorizationTokenAlreadyUsed => StatusCode::UNAUTHORIZED,
            Self::EmailChangePending => StatusCode::CONFLICT,
            Self::PasswordRequired => StatusCode::BAD_REQUEST,
            Self::InvalidEmailRevert => StatusCode::BAD_REQUEST,
            Self::InvalidName => StatusCode::BAD_REQUEST,
            Self::InvalidEmail => StatusCode::BAD_REQUEST,
            Self::TooManyMails => StatusCode::TOO_MANY_REQUESTS,
            Self::MailQueueFull => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
}

impl From<actix_web::error::Error> for Error {
    fn from(err: actix_web::error::Error) -> Self {
        // Map based on status code
        let status = err.as_response_error().status_code();
        match status {
            StatusCode::UNAUTHORIZED => Error::Unauthorized,
            StatusCode::FORBIDDEN => Error::Unauthorized,
            StatusCode::BAD_REQUEST => Error::InvalidPayload,
            StatusCode::CONFLICT => Error::InternalError,
            _ => Error::InternalError,
        }
    }
}

impl From<diesel::result::Error> for Error {
    fn from(err: diesel::result::Error) -> Self {
        log::error!("Database error: {err}");
        Error::InternalError
    }
}

impl From<actix_web::error::PayloadError> for Error {
    fn from(_: actix_web::error::PayloadError) -> Self {
        Error::InvalidPayload
    }
}

impl From<actix_web::error::JsonPayloadError> for Error {
    fn from(_: actix_web::error::JsonPayloadError) -> Self {
        Error::InvalidPayload
    }
}

impl From<actix_web::error::UrlencodedError> for Error {
    fn from(_: actix_web::error::UrlencodedError) -> Self {
        Error::InvalidPayload
    }
}

impl From<actix_web::error::BlockingError> for Error {
    fn from(_: actix_web::error::BlockingError) -> Self {
        Error::InternalError
    }
}

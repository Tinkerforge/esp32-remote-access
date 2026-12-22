use actix_multipart::form::{json::Json as MpJson, tempfile::TempFile, MultipartForm};
use actix_web::{post, web, HttpRequest, HttpResponse, Responder};
use askama::Template;
use db_connector::models::users::User;
use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, SelectableHelper};
use diesel_async::RunQueryDsl as _;
use lettre::message::IntoBody;
use serde::{Deserialize, Serialize};
use std::io::Read;
use utoipa::ToSchema;

use crate::{
    branding,
    error::Error,
    rate_limit::ChargerRateLimiter,
    routes::charger::add::password_matches,
    udp_server::packet::ChargeLogSendMetadata,
    utils::{get_charger_from_db, get_connection, parse_uuid, send_email_with_attachment},
    AppState,
};

const MAX_NAME_LENGTH: usize = 128;

/// The largest PDF the firmware can create has slightly less than 20 MiB.
/// Keep in sync with the limit in [`SendChargelogSchema`].
pub const MAX_CHARGE_LOG_SIZE: usize = 20 * 1024 * 1024;

#[derive(Serialize, Deserialize, ToSchema)]
pub struct SendChargelogMetadata {
    pub charger_uuid: String,
    pub password: String,
    pub user_uuid: String,
    pub filename: String,
    pub display_name: String,
    pub monthly_send: bool,
    pub lang: Option<String>,
}

#[derive(ToSchema, MultipartForm)]
pub struct SendChargelogSchema {
    #[schema(value_type = SendChargelogMetadata)]
    pub json: MpJson<SendChargelogMetadata>,
    #[multipart(limit = "20 MiB")]
    #[schema(value_type = Vec<u8>, format = "binary", content_media_type = "application/octet-stream")]
    pub chargelog: TempFile,
}

#[derive(Template)]
#[template(path = "chargelog_de.html")]
struct ChargelogDETemplate<'a> {
    name: &'a str,
    month: &'a str,
    display_name: &'a str,
    monthly_send: bool,
    brand: branding::Brand,
}

#[derive(Template)]
#[template(path = "chargelog_en.html")]
struct ChargelogENTemplate<'a> {
    name: &'a str,
    month: &'a str,
    display_name: &'a str,
    monthly_send: bool,
    brand: branding::Brand,
}

fn render_chargelog_email(
    user_name: &str,
    month: &str,
    display_name: &str,
    lang: &str,
    monthly_send: bool,
    brand: branding::Brand,
) -> actix_web::Result<(String, String)> {
    let (body, subject) = match lang {
        "de" | "de-DE" => {
            let template = ChargelogDETemplate {
                name: user_name,
                month,
                display_name,
                monthly_send,
                brand,
            };
            match template.render() {
                Ok(b) => {
                    let subject = if monthly_send {
                        format!("Dein Ladelog für {} von {}", month, display_name)
                    } else {
                        format!("Dein Ladelog von {}", display_name)
                    };
                    (b, subject)
                }
                Err(e) => {
                    log::error!(
                        "Failed to render German chargelog email template for user '{}': {}",
                        user_name,
                        e
                    );
                    return Err(crate::error::Error::InternalError.into());
                }
            }
        }
        _ => {
            let template = ChargelogENTemplate {
                name: user_name,
                month,
                display_name,
                monthly_send,
                brand,
            };
            match template.render() {
                Ok(b) => {
                    let subject = if monthly_send {
                        format!("Your Charge Log for {} from {}", month, display_name)
                    } else {
                        format!("Your Charge Log from {}", display_name)
                    };
                    (b, subject)
                }
                Err(e) => {
                    log::error!(
                        "Failed to render English chargelog email template for user '{}': {}",
                        user_name,
                        e
                    );
                    return Err(crate::error::Error::InternalError.into());
                }
            }
        }
    };
    Ok((body, subject))
}

fn previous_month(today: chrono::NaiveDate, lang: &str) -> Result<String, Error> {
    let Some(last_month) = today.checked_sub_months(chrono::Months::new(1)) else {
        return Err(Error::InternalError);
    };

    Ok(match lang {
        "de" => last_month
            .format_localized("%B %Y", chrono::Locale::de_DE)
            .to_string(),
        _ => last_month.format("%B %Y").to_string(),
    })
}

#[utoipa::path(
    request_body = SendChargelogSchema,
    responses(
        (status = 200, description = "Chargelog sent via email"),
        (status = 400, description = "Invalid metadata or the recipient has no access to the charger"),
        (status = 401, description = "Invalid charger credentials"),
        (status = 403, description = "The recipient has no confirmed email address"),
        (status = 413, description = "The charge log is larger than 20 MiB"),
        (status = 429, description = "Rate limit exceeded"),
        (status = 500, description = "Internal server error"),
    )
)]
#[post("/send_chargelog_to_user")]
pub async fn send_chargelog(
    req: HttpRequest,
    state: web::Data<AppState>,
    rate_limiter: web::Data<ChargerRateLimiter>,
    form: MultipartForm<SendChargelogSchema>,
    #[cfg(not(test))] lang: crate::models::lang::Lang,
) -> actix_web::Result<impl Responder> {
    let SendChargelogSchema { json, chargelog } = form.into_inner();
    let metadata = json.into_inner();

    rate_limiter.check(metadata.charger_uuid.clone(), &req)?;

    let device_id = parse_uuid(&metadata.charger_uuid)?;
    let device = get_charger_from_db(device_id, &state).await?;
    if !password_matches(&metadata.password, &device.password, &state.hasher).await? {
        return Err(Error::ChargerCredentialsWrong.into());
    }

    let user_uuid = parse_uuid(&metadata.user_uuid)?;

    #[cfg(not(test))]
    let lang: String = lang.into();
    #[cfg(test)]
    let lang = String::from("en");

    let metadata = ChargeLogSendMetadata {
        user_uuid: user_uuid.as_u128(),
        lang,
        is_monthly_email: metadata.monthly_send,
        filename: metadata.filename,
        display_name: metadata.display_name,
    };

    let chargelog_bytes = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
        let mut file = chargelog.file.reopen()?;
        let mut bytes = Vec::with_capacity(chargelog.size);
        file.read_to_end(&mut bytes)?;
        Ok(bytes)
    })
    .await
    .map_err(|err| {
        log::error!("Charge log file worker failed: {err}");
        Error::InternalError
    })?
    .map_err(|err| {
        log::error!("Failed to read charge log file: {err}");
        Error::InternalError
    })?;

    send_charge_log_to_user(device_id, &metadata, chargelog_bytes, &state).await?;

    Ok(HttpResponse::Ok())
}

fn validate_names(metadata: &ChargeLogSendMetadata) -> Result<(), Error> {
    let filename = metadata.filename.to_ascii_lowercase();
    if metadata.filename.len() > MAX_NAME_LENGTH
        || metadata.display_name.len() > MAX_NAME_LENGTH
        || !(filename.ends_with(".pdf") || filename.ends_with(".csv"))
    {
        return Err(Error::InvalidPayload);
    }
    Ok(())
}

/// Returns the name and the confirmed address of a user of the device. While
/// an email change is pending, that is the previous address.
async fn get_recipient(
    device_uuid: uuid::Uuid,
    user_uuid: uuid::Uuid,
    state: &web::Data<AppState>,
) -> Result<(String, String), Error> {
    use db_connector::schema::allowed_users::dsl as allowed_users;
    use db_connector::schema::users::dsl as users;

    let mut conn = get_connection(state).await.map_err(Error::from)?;
    let user: Option<User> = allowed_users::allowed_users
        .inner_join(users::users)
        .filter(allowed_users::user_id.eq(user_uuid))
        .filter(allowed_users::charger_id.eq(device_uuid))
        .select(User::as_select())
        .first(&mut conn)
        .await
        .optional()?;

    let Some(user) = user else {
        log::error!("User '{user_uuid}' is not allowed to access charger '{device_uuid}'");
        return Err(Error::UserDoesNotExist);
    };
    let email = if user.email_verified {
        user.email
    } else {
        user.old_email.ok_or(Error::NotVerified)?
    };

    Ok((user.name, email))
}

/// Send a charge log to a user of the device via email.
///
/// The recipient must have access to the device and a confirmed email address.
pub async fn send_charge_log_to_user<R: IntoBody + Send + 'static>(
    device_uuid: uuid::Uuid,
    metadata: &ChargeLogSendMetadata,
    charge_log: R,
    state: &web::Data<AppState>,
) -> Result<(), Error> {
    validate_names(metadata)?;

    let user_uuid = uuid::Uuid::from_u128(metadata.user_uuid);
    let (name, email) = get_recipient(device_uuid, user_uuid, state).await?;

    // Use the language from the metadata packet
    let lang_str = &metadata.lang;
    let month = previous_month(chrono::Local::now().date_naive(), lang_str)?;

    // Render the email template
    let (body, subject) = render_chargelog_email(
        &name,
        &month,
        &metadata.display_name,
        lang_str,
        metadata.is_monthly_email,
        state.brand,
    )
    .map_err(|e| {
        log::error!(
            "Failed to render charge log email for user '{}': {:?}",
            email,
            e
        );
        Error::InternalError
    })?;

    // Send the email with the charge log attached
    send_email_with_attachment(
        &email,
        &subject,
        body,
        charge_log,
        &metadata.filename,
        state,
    )
    .await?;

    log::info!(
        "Successfully sent charge log from charger '{}' to user '{}' ({})",
        device_uuid,
        user_uuid,
        email
    );

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        routes::{
            charger::tests::TestCharger,
            user::tests::{get_test_uuid, TestUser},
        },
        tests::{configure, create_test_state},
    };
    use actix_web::{test, App};
    use serde_json::{json, Value};

    #[actix_web::test]
    async fn formats_the_previous_month() {
        let date = chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();

        assert_eq!(previous_month(date, "en").unwrap(), "December 2025");
        assert_eq!(previous_month(date, "de").unwrap(), "Dezember 2025");
    }

    fn build_multipart_body(boundary: &str, metadata: &Value, file_bytes: &[u8]) -> Vec<u8> {
        let metadata_str = metadata.to_string();
        let mut body = Vec::new();
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"json\"\r\nContent-Type: application/json\r\n\r\n{}\r\n",
                metadata_str
            )
            .as_bytes(),
        );
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"chargelog\"; filename=\"chargelog.pdf\"\r\nContent-Type: application/pdf\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(file_bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        body
    }

    fn tunnel_metadata(user_uuid: uuid::Uuid) -> ChargeLogSendMetadata {
        ChargeLogSendMetadata {
            user_uuid: user_uuid.as_u128(),
            lang: "en".to_owned(),
            is_monthly_email: false,
            filename: "chargelog.pdf".to_owned(),
            display_name: "Test Device".to_owned(),
        }
    }

    async fn send_over_http(
        state: &web::Data<AppState>,
        device: &TestCharger,
        metadata: &ChargeLogSendMetadata,
        charge_log: &[u8],
    ) -> u16 {
        let app = App::new()
            .app_data(state.clone())
            .app_data(web::Data::new(ChargerRateLimiter::new()))
            .service(send_chargelog);
        let app = test::init_service(app).await;

        let json = json!({
            "charger_uuid": device.uuid,
            "password": device.password,
            "user_uuid": uuid::Uuid::from_u128(metadata.user_uuid).to_string(),
            "display_name": metadata.display_name,
            "filename": metadata.filename,
            "monthly_send": metadata.is_monthly_email,
        });
        let boundary = "----testboundary";
        let req = test::TestRequest::post()
            .uri("/send_chargelog_to_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .append_header((
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            ))
            .set_payload(build_multipart_body(boundary, &json, charge_log))
            .to_request();
        test::call_service(&app, req).await.status().as_u16()
    }

    /// Sends over both paths and expects the same outcome.
    async fn send_over_both(
        state: &web::Data<AppState>,
        device: &TestCharger,
        metadata: &ChargeLogSendMetadata,
    ) -> u16 {
        let device_uuid = device.uuid.parse().unwrap();
        let tunnel = match send_charge_log_to_user(device_uuid, metadata, vec![1u8], state).await {
            Ok(()) => 200,
            Err(err) => actix_web::ResponseError::status_code(&err).as_u16(),
        };
        assert_eq!(send_over_http(state, device, metadata, &[1]).await, tunnel);
        tunnel
    }

    async fn set_emails(user_uuid: uuid::Uuid, verified: bool, old: Option<&str>) {
        use db_connector::schema::users::dsl::*;

        let mut conn = db_connector::test_connection_pool().get().await.unwrap();
        diesel::update(users.find(user_uuid))
            .set((email_verified.eq(verified), old_email.eq(old)))
            .execute(&mut conn)
            .await
            .unwrap();
    }

    #[actix_web::test]
    async fn unrelated_recipient_is_rejected() {
        let (mut user, _) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;
        let (mut other, other_mail) = TestUser::random().await;
        other.login().await;
        other.add_random_charger().await;
        let other_uuid = get_test_uuid(&other_mail).await.unwrap();
        let state = create_test_state(None);

        for recipient in [other_uuid, uuid::Uuid::new_v4()] {
            let metadata = tunnel_metadata(recipient);
            assert_eq!(send_over_both(&state, &device, &metadata).await, 400);
        }
    }

    #[actix_web::test]
    async fn only_confirmed_addresses_receive_charge_logs() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;
        let user_uuid = get_test_uuid(&mail).await.unwrap();
        let device_uuid = device.uuid.parse().unwrap();
        let state = create_test_state(None);
        let metadata = tunnel_metadata(user_uuid);

        assert_eq!(send_over_both(&state, &device, &metadata).await, 200);
        let (_, recipient) = get_recipient(device_uuid, user_uuid, &state).await.unwrap();
        assert_eq!(recipient, mail);

        let old_mail = format!("old-{mail}");
        set_emails(user_uuid, false, Some(&old_mail)).await;
        assert_eq!(send_over_both(&state, &device, &metadata).await, 200);
        let (_, recipient) = get_recipient(device_uuid, user_uuid, &state).await.unwrap();
        assert_eq!(recipient, old_mail);

        set_emails(user_uuid, false, None).await;
        assert_eq!(send_over_both(&state, &device, &metadata).await, 403);
    }

    #[actix_web::test]
    async fn names_are_validated() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;
        let user_uuid = get_test_uuid(&mail).await.unwrap();
        let state = create_test_state(None);

        for (filename, display_name, status) in [
            ("log.csv".to_owned(), "a".repeat(128), 200),
            (format!("{}.PDF", "a".repeat(124)), String::new(), 200),
            ("log.csv".to_owned(), "a".repeat(129), 400),
            (format!("{}.pdf", "a".repeat(125)), String::new(), 400),
            ("log.pdf.html".to_owned(), String::new(), 400),
            ("pdf".to_owned(), String::new(), 400),
            (String::new(), String::new(), 400),
        ] {
            let mut metadata = tunnel_metadata(user_uuid);
            metadata.filename = filename;
            metadata.display_name = display_name;
            assert_eq!(send_over_both(&state, &device, &metadata).await, status);
        }
    }

    #[actix_web::test]
    async fn charge_log_size_is_limited() {
        let (mut user, mail) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;
        let metadata = tunnel_metadata(get_test_uuid(&mail).await.unwrap());
        let state = create_test_state(None);

        for (size, status) in [(MAX_CHARGE_LOG_SIZE, 200), (MAX_CHARGE_LOG_SIZE + 1, 413)] {
            let charge_log = vec![0; size];
            assert_eq!(
                send_over_http(&state, &device, &metadata, &charge_log).await,
                status
            );
        }
    }

    #[actix_web::test]
    async fn test_send_chargelog_success() {
        let (mut user, _mail) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;

        let app = App::new().configure(configure).service(send_chargelog);
        let app = test::init_service(app).await;

        let metadata = json!({
            "charger_uuid": device.uuid,
            "password": device.password,
            "user_uuid": crate::routes::user::tests::get_test_uuid(&user.mail).await
                .unwrap()
                .to_string(),
            "display_name": "Test Device",
            "filename": "chargelog.pdf",
            "monthly_send": true,
            "lang": "en"
        });

        let boundary = "----testboundary";
        let body = build_multipart_body(boundary, &metadata, &[1, 2, 3, 4, 5]);

        let req = test::TestRequest::post()
            .uri("/send_chargelog_to_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .append_header((
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            ))
            .set_payload(body)
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);
    }

    #[actix_web::test]
    async fn test_send_chargelog_invalid_password() {
        let (mut user, _mail) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;

        let app = App::new().configure(configure).service(send_chargelog);
        let app = test::init_service(app).await;

        let metadata = json!({
            "charger_uuid": device.uuid,
            "password": "wrongpassword",
            "user_uuid": crate::routes::user::tests::get_test_uuid(&user.mail).await
                .unwrap()
                .to_string(),
            "display_name": "Test Device",
            "filename": "chargelog.pdf",
            "monthly_send": false,
            "lang": "de",
            "lang": "de"
        });

        let boundary = "----testboundary2";
        let body = build_multipart_body(boundary, &metadata, &[1, 2, 3, 4, 5]);

        let req = test::TestRequest::post()
            .uri("/send_chargelog_to_user")
            .append_header(("X-Forwarded-For", "123.123.123.3"))
            .append_header((
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            ))
            .set_payload(body)
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 401);
    }

    #[actix_web::test]
    async fn test_send_chargelog_rate_limit() {
        let (mut user, _mail) = TestUser::random().await;
        user.login().await;
        let device = user.add_random_charger().await;

        let app = App::new().configure(configure).service(send_chargelog);
        let app = test::init_service(app).await;

        let user_uuid = crate::routes::user::tests::get_test_uuid(&user.mail)
            .await
            .unwrap()
            .to_string();

        let metadata = json!({
            "charger_uuid": device.uuid,
            "password": device.password,
            "user_uuid": user_uuid,
            "display_name": "Test Device",
            "filename": "chargelog.pdf",
            "monthly_send": true,
            "lang": "en"
        });

        let boundary = "----testboundary3";
        let ip = "123.123.123.100";

        // Send requests up to the burst limit (5 in test mode)
        for i in 0..5 {
            let body = build_multipart_body(boundary, &metadata, &[1, 2, 3, 4, 5]);
            let req = test::TestRequest::post()
                .uri("/send_chargelog_to_user")
                .append_header(("X-Forwarded-For", ip))
                .append_header((
                    "Content-Type",
                    format!("multipart/form-data; boundary={boundary}"),
                ))
                .set_payload(body)
                .to_request();
            let resp = test::call_service(&app, req).await;
            assert_eq!(
                resp.status(),
                200,
                "Request {} should succeed (within burst limit)",
                i + 1
            );
        }

        // The 6th request should be rate limited
        let body = build_multipart_body(boundary, &metadata, &[1, 2, 3, 4, 5]);
        let req = test::TestRequest::post()
            .uri("/send_chargelog_to_user")
            .append_header(("X-Forwarded-For", ip))
            .append_header((
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            ))
            .set_payload(body)
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(
            resp.status(),
            429,
            "Request 6 should be rate limited (429 Too Many Requests)"
        );

        // Verify that a different IP can still make requests
        let body = build_multipart_body(boundary, &metadata, &[1, 2, 3, 4, 5]);
        let req = test::TestRequest::post()
            .uri("/send_chargelog_to_user")
            .append_header(("X-Forwarded-For", "123.123.123.101"))
            .append_header((
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            ))
            .set_payload(body)
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(
            resp.status(),
            200,
            "Request from different IP should succeed"
        );

        // Verify that a different charger from the same IP can make requests
        let device2 = user.add_random_charger().await;
        let metadata2 = json!({
            "charger_uuid": device2.uuid,
            "password": device2.password,
            "user_uuid": user_uuid,
            "display_name": "Test Device 2",
            "filename": "chargelog2.pdf",
            "monthly_send": false,
            "lang": "de"
        });
        let body = build_multipart_body(boundary, &metadata2, &[1, 2, 3, 4, 5]);
        let req = test::TestRequest::post()
            .uri("/send_chargelog_to_user")
            .append_header(("X-Forwarded-For", ip))
            .append_header((
                "Content-Type",
                format!("multipart/form-data; boundary={boundary}"),
            ))
            .set_payload(body)
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(
            resp.status(),
            200,
            "Request from different charger (same IP) should succeed"
        );
    }
}

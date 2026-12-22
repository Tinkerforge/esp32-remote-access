use actix_web::{get, web, HttpRequest, HttpResponse, Responder};
use askama::Template;
use db_connector::models::{recovery_tokens::RecoveryToken, users::User};
use diesel::{ExpressionMethods, OptionalExtension, QueryDsl, SelectableHelper};
use diesel_async::{AsyncConnection, RunQueryDsl as _};
use serde::Deserialize;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::{
    branding,
    error::Error,
    models::lang::Lang,
    rate_limit::{AccountMail, AccountMailLimiter, LoginRateLimiter},
    utils::{get_connection, MailSlot},
    AppState,
};

#[derive(Deserialize, IntoParams)]
struct StartRecoveryQuery {
    email: String,
}

#[derive(Template)]
#[template(path = "start_recovery_de.html")]
struct StartRecoveryDETemplate<'a> {
    name: &'a str,
    link: &'a str,
    brand: branding::Brand,
}

#[derive(Template)]
#[template(path = "start_recovery_en.html")]
struct StartRecoveryENTemplate<'a> {
    name: &'a str,
    link: &'a str,
    brand: branding::Brand,
}

fn send_recovery_mail(
    slot: MailSlot,
    user: User,
    token_id: Uuid,
    state: &web::Data<AppState>,
    lang: Lang,
) {
    let email = user.delivery_email.unwrap_or(user.email);
    let link = format!(
        "{}/recovery?token={}&email={}",
        state.frontend_url, token_id, email
    );
    let link = link.as_str();
    let brand = state.brand;
    let name = user.name.as_str();

    let (body, subject) = match String::from(lang).as_str() {
        "de" | "de-DE" => (
            StartRecoveryDETemplate { name, link, brand }.render(),
            "Passwort Wiederherstellung",
        ),
        _ => (
            StartRecoveryENTemplate { name, link, brand }.render(),
            "Password Recovery",
        ),
    };

    match body {
        Ok(body) => slot.send(email, subject, body, state.clone()),
        Err(e) => log::error!("Failed to render password recovery email template: {e}"),
    }
}

/// Start the process of account recovery.
#[utoipa::path(
    context_path="/auth",
    params(
        StartRecoveryQuery
    ),
    responses(
        (status = 200, description = "Request was accepted. Also returned if no email is sent."),
        (status = 500, description = "Internal server error"),
    )
)]
#[get("/start_recovery")]
pub async fn start_recovery(
    query: web::Query<StartRecoveryQuery>,
    state: web::Data<AppState>,
    rate_limiter: web::Data<LoginRateLimiter>,
    mail_limiter: web::Data<AccountMailLimiter>,
    req: HttpRequest,
    lang: Lang,
) -> actix_web::Result<impl Responder> {
    rate_limiter.check(query.email.to_lowercase(), &req)?;

    let mail = query.email.to_lowercase();
    let token_id = Uuid::new_v4();

    // The token is issued under the same lock that email changes take, so it
    // always belongs to the address it is sent to.
    let mut conn = get_connection(&state).await?;
    let recovery = conn
        .transaction::<_, Error, _>(async |conn| {
            use db_connector::schema::recovery_tokens::dsl::*;
            use db_connector::schema::users::dsl as users;

            let Some(user) = users::users
                .filter(users::email.eq(&mail))
                .select(User::as_select())
                .for_update()
                .first::<User>(conn)
                .await
                .optional()?
            else {
                return Ok(None);
            };
            // Whoever owns the new address has not proven it yet.
            if user.email_change_pending() {
                return Ok(None);
            }
            // An error would reveal that the account exists.
            let Ok(mail_slot) = state.mail_queue.reserve() else {
                return Ok(None);
            };
            // The links from the last mails stay valid.
            if !mail_limiter.allow(AccountMail::Recovery, &user.email) {
                return Ok(None);
            }

            let token = RecoveryToken {
                id: token_id,
                user_id: user.id,
                created: chrono::Utc::now().timestamp(),
            };
            diesel::insert_into(recovery_tokens)
                .values(token)
                .execute(conn)
                .await?;
            Ok(Some((user, mail_slot)))
        })
        .await?;
    drop(conn);

    if let Some((user, mail_slot)) = recovery {
        send_recovery_mail(mail_slot, user, token_id, &state, lang);
    }

    Ok(HttpResponse::Ok())
}

#[cfg(test)]
pub mod tests {
    use actix_web::{
        test::{self, TestRequest},
        App,
    };
    use db_connector::{models::recovery_tokens::RecoveryToken, test_connection_pool};
    use diesel::{ExpressionMethods, QueryDsl, SelectableHelper};
    use diesel_async::RunQueryDsl as _AsyncRunQueryDsl;
    use uuid::Uuid;

    use crate::{
        routes::user::tests::{get_test_uuid, TestUser},
        tests::configure,
    };

    use super::start_recovery;

    pub async fn start_test_recovery(mail: &str) -> Uuid {
        use db_connector::schema::recovery_tokens::dsl::*;

        let app = App::new().configure(configure).service(start_recovery);
        let app = test::init_service(app).await;

        let req = TestRequest::get()
            .uri(&format!("/start_recovery?email={mail}"))
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);

        let uid = get_test_uuid(mail).await.unwrap();
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let token: RecoveryToken = recovery_tokens
            .filter(user_id.eq(uid))
            .select(RecoveryToken::as_select())
            .get_result(&mut conn)
            .await
            .unwrap();

        token.id
    }

    #[actix_web::test]
    async fn valid_start_recovery() {
        use db_connector::schema::recovery_tokens::dsl::*;

        let (_user, mail) = TestUser::random().await;

        let app = App::new().configure(configure).service(start_recovery);
        let app = test::init_service(app).await;

        let req = TestRequest::get()
            .uri(&format!("/start_recovery?email={mail}"))
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);

        let uid = get_test_uuid(&mail).await.unwrap();
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        let token: RecoveryToken = recovery_tokens
            .filter(user_id.eq(uid))
            .select(RecoveryToken::as_select())
            .get_result(&mut conn)
            .await
            .unwrap();
        diesel::delete(recovery_tokens.find(token.id))
            .execute(&mut conn)
            .await
            .unwrap();
    }

    async fn count_tokens(mail: &str) -> i64 {
        use db_connector::schema::recovery_tokens::dsl::*;

        let uid = get_test_uuid(mail).await.unwrap();
        let mut conn = test_connection_pool().get().await.unwrap();
        recovery_tokens
            .filter(user_id.eq(uid))
            .count()
            .get_result(&mut conn)
            .await
            .unwrap()
    }

    #[actix_web::test]
    async fn recovery_mails_are_limited_per_recipient() {
        let (_user, mail) = TestUser::random().await;
        let sent_before = crate::utils::sent_mails(&mail).len();
        let app = test::init_service(App::new().configure(configure).service(start_recovery)).await;

        for n in 0..6 {
            let req = TestRequest::get()
                .uri(&format!("/start_recovery?email={mail}"))
                .insert_header(("X-Forwarded-For", format!("10.99.98.{n}")))
                .to_request();
            assert_eq!(test::call_service(&app, req).await.status(), 200);
        }

        assert_eq!(crate::utils::sent_mails(&mail).len() - sent_before, 3);
        assert_eq!(count_tokens(&mail).await, 3);
    }

    #[actix_web::test]
    async fn full_mail_queue_does_not_reveal_accounts() {
        let (_user, mail) = TestUser::random().await;
        let state = crate::tests::create_test_state(None);
        let _slots = crate::utils::fill_mail_queue(&state);
        let app = test::init_service(
            App::new()
                .configure(configure)
                .app_data(state)
                .service(start_recovery),
        )
        .await;

        let req = TestRequest::get()
            .uri(&format!("/start_recovery?email={mail}"))
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .to_request();
        assert_eq!(test::call_service(&app, req).await.status(), 200);
        assert_eq!(count_tokens(&mail).await, 0);
    }

    #[actix_web::test]
    async fn test_start_recovery_rate_limited() {
        let (_user, mail) = TestUser::random().await;
        let (_user2, mail2) = TestUser::random().await;

        let app = App::new().configure(configure).service(start_recovery);
        let app = test::init_service(app).await;

        // Use a unique IP to avoid interference from other tests
        let ip = "10.99.99.1";

        // Exhaust the rate limit burst (5 in test mode)
        for _ in 0..5 {
            let req = TestRequest::get()
                .uri(&format!("/start_recovery?email={mail}"))
                .insert_header(("X-Forwarded-For", ip))
                .to_request();
            let resp = test::call_service(&app, req).await;
            assert_eq!(resp.status(), 200);
        }

        // Next request with same email+IP should be rate limited
        let req = TestRequest::get()
            .uri(&format!("/start_recovery?email={mail}"))
            .insert_header(("X-Forwarded-For", ip))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 429);

        // Same IP but different email should still work
        let req = TestRequest::get()
            .uri(&format!("/start_recovery?email={mail2}"))
            .insert_header(("X-Forwarded-For", ip))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);

        // Same email but different IP should still work
        let req = TestRequest::get()
            .uri(&format!("/start_recovery?email={mail}"))
            .insert_header(("X-Forwarded-For", "10.99.99.2"))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);

        // Clean up recovery tokens
        use db_connector::schema::recovery_tokens::dsl::*;
        let uid = get_test_uuid(&mail).await.unwrap();
        let uid2 = get_test_uuid(&mail2).await.unwrap();
        let pool = test_connection_pool();
        let mut conn = pool.get().await.unwrap();
        diesel::delete(recovery_tokens.filter(user_id.eq_any(vec![uid, uid2])))
            .execute(&mut conn)
            .await
            .unwrap();
    }
}

use actix_web::{
    cookie::{time::Duration, Cookie, SameSite},
    error::ErrorUnauthorized,
    http::header::SET_COOKIE,
    HttpRequest, HttpResponse, HttpResponseBuilder,
};

pub const API_PREFIX: &str = "/api";
pub const ACCOUNT_SCOPE: &str = "/accounts/{account_id}";
const ACCOUNT_ID_PARAM: &str = "account_id";

/// Selects the cookies that authenticate a request.
///
/// Account sessions are bound to `/api/accounts/{account_id}`. Their cookies are
/// limited to that path, so a browser can hold sessions for several accounts at
/// the same time. Legacy sessions use cookies for the whole site.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionScope {
    Legacy,
    Account(uuid::Uuid),
}

impl SessionScope {
    pub fn from_request(req: &HttpRequest) -> actix_web::Result<Self> {
        match req.match_info().get(ACCOUNT_ID_PARAM) {
            None => Ok(Self::Legacy),
            Some(id) => uuid::Uuid::parse_str(id)
                .map(Self::Account)
                .map_err(|_| ErrorUnauthorized("Invalid account id")),
        }
    }

    pub fn access_cookie_name(&self) -> &'static str {
        match self {
            Self::Legacy => "access_token",
            Self::Account(_) => "account_access_token",
        }
    }

    pub fn refresh_cookie_name(&self) -> &'static str {
        match self {
            Self::Legacy => "refresh_token",
            Self::Account(_) => "account_refresh_token",
        }
    }

    pub fn cookie_path(&self) -> String {
        match self {
            Self::Legacy => "/".to_string(),
            Self::Account(id) => format!("{API_PREFIX}/accounts/{id}"),
        }
    }

    pub fn permits(&self, user_id: uuid::Uuid) -> bool {
        match self {
            Self::Legacy => true,
            Self::Account(id) => *id == user_id,
        }
    }

    pub fn session_cookie(&self, name: &'static str, value: String, max_age: Duration) -> String {
        let cookie = Cookie::build(name, value)
            .path(self.cookie_path())
            .max_age(max_age)
            .http_only(true)
            .same_site(SameSite::Strict)
            .secure(true)
            .finish();

        format!("{cookie}; Partitioned;")
    }

    pub fn removal_cookies(&self) -> Vec<String> {
        // Partitioned cookies are only deleted by a partitioned removal cookie.
        [self.access_cookie_name(), self.refresh_cookie_name()]
            .into_iter()
            .map(|name| self.session_cookie(name, String::new(), Duration::new(-1, 0)))
            .collect()
    }
}

pub fn response_with_cookies(cookies: impl IntoIterator<Item = String>) -> HttpResponseBuilder {
    let mut response = HttpResponse::Ok();
    for cookie in cookies {
        response.append_header((SET_COOKIE, cookie));
    }

    response
}

#[cfg(test)]
mod tests {
    use actix_web::{cookie::Cookie, test::TestRequest, web, App, HttpRequest, HttpResponse};

    use super::*;

    #[actix_web::test]
    async fn scope_is_taken_from_the_account_path() {
        let account_id = uuid::Uuid::new_v4();
        let app = actix_web::test::init_service(
            App::new()
                .service(web::scope(ACCOUNT_SCOPE).route(
                    "/scope",
                    web::get().to(|req: HttpRequest| async move {
                        HttpResponse::Ok().body(format!("{:?}", SessionScope::from_request(&req)))
                    }),
                ))
                .route(
                    "/scope",
                    web::get().to(|req: HttpRequest| async move {
                        HttpResponse::Ok().body(format!("{:?}", SessionScope::from_request(&req)))
                    }),
                ),
        )
        .await;

        let req = TestRequest::get()
            .uri(&format!("/accounts/{account_id}/scope"))
            .to_request();
        let body = actix_web::test::call_and_read_body(&app, req).await;
        assert_eq!(
            body,
            format!("Ok({:?})", SessionScope::Account(account_id)).as_bytes()
        );

        let req = TestRequest::get().uri("/scope").to_request();
        let body = actix_web::test::call_and_read_body(&app, req).await;
        assert_eq!(body, "Ok(Legacy)".as_bytes());

        let req = TestRequest::get()
            .uri("/accounts/not-a-uuid/scope")
            .to_request();
        let body = actix_web::test::call_and_read_body(&app, req).await;
        assert!(std::str::from_utf8(&body).unwrap().starts_with("Err("));
    }

    #[test]
    fn account_cookies_are_limited_to_the_account_path() {
        let account_id = uuid::Uuid::new_v4();
        let scope = SessionScope::Account(account_id);

        let cookie = scope.session_cookie(
            scope.access_cookie_name(),
            "token".to_string(),
            Duration::minutes(1),
        );
        assert!(cookie.ends_with("; Partitioned;"));
        let cookie = Cookie::parse(cookie).unwrap();
        assert_eq!(cookie.name(), "account_access_token");
        assert_eq!(
            cookie.path(),
            Some(format!("/api/accounts/{account_id}").as_str())
        );
        assert_eq!(cookie.http_only(), Some(true));
        assert_eq!(cookie.secure(), Some(true));

        let removals = scope.removal_cookies();
        let names: Vec<_> = removals
            .iter()
            .map(|cookie| Cookie::parse(cookie.as_str()).unwrap().name().to_owned())
            .collect();
        assert_eq!(names, ["account_access_token", "account_refresh_token"]);
        for removal in removals {
            assert!(removal.ends_with("; Partitioned;"));
            let removal = Cookie::parse(removal).unwrap();
            assert_eq!(removal.value(), "");
            assert_eq!(
                removal.path(),
                Some(format!("/api/accounts/{account_id}").as_str())
            );
        }
    }

    #[test]
    fn legacy_removal_cookies_are_partitioned() {
        for removal in SessionScope::Legacy.removal_cookies() {
            assert!(removal.ends_with("; Partitioned;"));
            let removal = Cookie::parse(removal).unwrap();
            assert_eq!(removal.value(), "");
            assert_eq!(removal.path(), Some("/"));
        }
    }

    #[test]
    fn account_scope_only_permits_its_own_user() {
        let account_id = uuid::Uuid::new_v4();
        assert!(SessionScope::Account(account_id).permits(account_id));
        assert!(!SessionScope::Account(account_id).permits(uuid::Uuid::new_v4()));
        assert!(SessionScope::Legacy.permits(uuid::Uuid::new_v4()));
    }
}

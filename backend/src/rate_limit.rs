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

use std::{
    net::{IpAddr, SocketAddr},
    num::NonZeroU32,
    time::Duration,
};

use actix_web::{http::StatusCode, HttpRequest, HttpResponse, ResponseError};
use governor::{
    clock::{Clock, QuantaClock, QuantaInstant},
    state::InMemoryState,
    NotUntil, Quota, RateLimiter,
};

/// Trait for rate limiters that can be shrunk by a periodic cleanup task.
///
/// This allows the cleanup task to drop stale entries from any keyed rate
/// limiter without having to know its concrete key type.
pub trait ShrinkableRateLimiter {
    fn shrink(&self);
}

fn ip_from_req(req: &HttpRequest) -> actix_web::Result<String> {
    let ip = if let Some(ip) = req.connection_info().realip_remote_addr() {
        ip.to_string()
    } else {
        println!("No ip found for route {}", req.path());
        return Err(crate::error::Error::InternalError.into());
    };

    Ok(ip)
}

#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub struct LoginRateLimitKey {
    user: String,
    ip: String,
}

#[cfg(test)]
const REQUESTS_PER_SECOND: u32 = 1;

#[cfg(test)]
const REQUESTS_BURST: u32 = 5;

#[cfg(not(test))]
const REQUESTS_PER_SECOND: u32 = 5;

#[cfg(not(test))]
const REQUESTS_BURST: u32 = 25;

// RateLimiter for the login route
pub struct LoginRateLimiter(
    RateLimiter<
        LoginRateLimitKey,
        dashmap::DashMap<LoginRateLimitKey, InMemoryState>,
        QuantaClock,
        governor::middleware::NoOpMiddleware<governor::clock::QuantaInstant>,
    >,
);

impl Default for LoginRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl LoginRateLimiter {
    pub fn new() -> Self {
        Self(RateLimiter::keyed(
            Quota::per_second(NonZeroU32::new(REQUESTS_PER_SECOND).unwrap())
                .allow_burst(NonZeroU32::new(REQUESTS_BURST).unwrap()),
        ))
    }

    pub fn check(&self, email: String, req: &HttpRequest) -> actix_web::Result<()> {
        let ip = ip_from_req(req)?;

        let key = LoginRateLimitKey { user: email, ip };
        if let Err(err) = self.0.check_key(&key) {
            log::warn!("RateLimiter triggered for {key:?}");
            let now = self.0.clock().now();

            Err(RateLimitError::new(err, now).into())
        } else {
            Ok(())
        }
    }
}

impl ShrinkableRateLimiter for LoginRateLimiter {
    fn shrink(&self) {
        self.0.retain_recent();
        self.0.shrink_to_fit();
    }
}

#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub struct ChargerRateLimitKey {
    charger_id: String,
    ip: String,
}

// Rate limiter for all routes that get called by chargers
pub struct ChargerRateLimiter(
    RateLimiter<
        ChargerRateLimitKey,
        dashmap::DashMap<ChargerRateLimitKey, InMemoryState>,
        QuantaClock,
        governor::middleware::NoOpMiddleware<governor::clock::QuantaInstant>,
    >,
);

impl Default for ChargerRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl ChargerRateLimiter {
    pub fn new() -> Self {
        Self(RateLimiter::keyed(
            Quota::per_minute(NonZeroU32::new(REQUESTS_PER_SECOND).unwrap())
                .allow_burst(NonZeroU32::new(REQUESTS_BURST).unwrap()),
        ))
    }

    pub fn check(&self, charger_id: String, req: &HttpRequest) -> actix_web::Result<()> {
        let ip = ip_from_req(req)?;

        let key = ChargerRateLimitKey { charger_id, ip };
        if let Err(err) = self.0.check_key(&key) {
            log::warn!("RateLimiter triggered for {key:?}");
            let now = self.0.clock().now();

            Err(RateLimitError::new(err, now).into())
        } else {
            Ok(())
        }
    }

    pub fn check_key(&self, charger_id: String, ip: String) -> bool {
        let key = ChargerRateLimitKey { charger_id, ip };
        self.0.check_key(&key).is_ok()
    }
}

impl ShrinkableRateLimiter for ChargerRateLimiter {
    fn shrink(&self) {
        self.0.retain_recent();
        self.0.shrink_to_fit();
    }
}

#[derive(Debug)]
struct RateLimitError {
    wait_time: NotUntil<QuantaInstant>,
    now: QuantaInstant,
}

impl RateLimitError {
    pub fn new(wait_time: NotUntil<QuantaInstant>, now: QuantaInstant) -> Self {
        Self { wait_time, now }
    }
}

impl std::fmt::Display for RateLimitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let wait_time = self.wait_time.wait_time_from(self.now);
        write!(f, "Retry in {} seconds.", wait_time.as_secs())
    }
}

impl ResponseError for RateLimitError {
    fn status_code(&self) -> actix_web::http::StatusCode {
        StatusCode::TOO_MANY_REQUESTS
    }

    fn error_response(&self) -> HttpResponse<actix_web::body::BoxBody> {
        let wait_time = self.wait_time.wait_time_from(self.now);
        HttpResponse::TooManyRequests()
            .append_header(("retry-after", wait_time.as_secs()))
            .append_header(("x-retry-after", wait_time.as_secs()))
            .body(self.to_string())
    }
}

pub struct IPRateLimiter(
    RateLimiter<
        String,
        dashmap::DashMap<String, InMemoryState>,
        QuantaClock,
        governor::middleware::NoOpMiddleware<governor::clock::QuantaInstant>,
    >,
);

impl Default for IPRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl IPRateLimiter {
    pub fn new() -> Self {
        Self(RateLimiter::keyed(
            Quota::per_second(NonZeroU32::new(REQUESTS_PER_SECOND).unwrap())
                .allow_burst(NonZeroU32::new(REQUESTS_BURST).unwrap()),
        ))
    }

    pub fn check(&self, req: &HttpRequest) -> actix_web::Result<()> {
        let ip = ip_from_req(req)?;

        if let Err(err) = self.0.check_key(&ip) {
            log::warn!("RateLimiter triggered for {ip}");
            let now = self.0.clock().now();

            Err(RateLimitError::new(err, now).into())
        } else {
            Ok(())
        }
    }
}

impl ShrinkableRateLimiter for IPRateLimiter {
    fn shrink(&self) {
        self.0.retain_recent();
        self.0.shrink_to_fit();
    }
}

pub struct RegisterRateLimiter {
    per_ip: RateLimiter<
        String,
        dashmap::DashMap<String, InMemoryState>,
        QuantaClock,
        governor::middleware::NoOpMiddleware<governor::clock::QuantaInstant>,
    >,
    aggregate: governor::DefaultDirectRateLimiter,
}

impl Default for RegisterRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl RegisterRateLimiter {
    pub fn new() -> Self {
        Self {
            per_ip: RateLimiter::keyed(
                Quota::with_period(Duration::from_secs(10 * 60))
                    .unwrap()
                    .allow_burst(NonZeroU32::new(10).unwrap()),
            ),
            aggregate: RateLimiter::direct(
                Quota::per_minute(NonZeroU32::new(2).unwrap())
                    .allow_burst(NonZeroU32::new(100).unwrap()),
            ),
        }
    }

    pub fn check(&self, req: &HttpRequest) -> actix_web::Result<()> {
        let ip = ip_from_req(req)?;
        self.per_ip.check_key(&ip).map_err(|err| {
            log::warn!("Registration limit reached for {ip}");
            RateLimitError::new(err, self.per_ip.clock().now())
        })?;
        self.aggregate.check().map_err(|err| {
            log::warn!("Global registration limit reached");
            RateLimitError::new(err, self.aggregate.clock().now())
        })?;
        Ok(())
    }
}

impl ShrinkableRateLimiter for RegisterRateLimiter {
    fn shrink(&self) {
        self.per_ip.retain_recent();
        self.per_ip.shrink_to_fit();
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum AccountMail {
    Verification,
    Recovery,
}

#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub struct AccountMailKey {
    kind: AccountMail,
    recipient: String,
}

/// Limits the mails per recipient, no matter who requests them.
///
/// Each kind has its own budget, so a refused mail always means that the
/// recipient recently got mails of the same kind.
pub struct AccountMailLimiter(
    RateLimiter<
        AccountMailKey,
        dashmap::DashMap<AccountMailKey, InMemoryState>,
        QuantaClock,
        governor::middleware::NoOpMiddleware<governor::clock::QuantaInstant>,
    >,
);

impl Default for AccountMailLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl AccountMailLimiter {
    pub fn new() -> Self {
        Self(RateLimiter::keyed(
            Quota::with_period(Duration::from_secs(30 * 60))
                .unwrap()
                .allow_burst(NonZeroU32::new(3).unwrap()),
        ))
    }

    /// Only call this if the mail is sent when it is allowed.
    pub fn allow(&self, kind: AccountMail, recipient: &str) -> bool {
        let key = AccountMailKey {
            kind,
            recipient: recipient.to_lowercase(),
        };
        let allowed = self.0.check_key(&key).is_ok();
        if !allowed {
            log::warn!("Mail limit reached for {key:?}");
        }
        allowed
    }
}

impl ShrinkableRateLimiter for AccountMailLimiter {
    fn shrink(&self) {
        self.0.retain_recent();
        self.0.shrink_to_fit();
    }
}

pub struct GlobalSearchRateLimiter {
    per_ip: RateLimiter<
        IpAddr,
        dashmap::DashMap<IpAddr, InMemoryState>,
        QuantaClock,
        governor::middleware::NoOpMiddleware<governor::clock::QuantaInstant>,
    >,
    aggregate: governor::DefaultDirectRateLimiter,
}

impl Default for GlobalSearchRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl GlobalSearchRateLimiter {
    pub fn new() -> Self {
        Self {
            per_ip: RateLimiter::keyed(Quota::per_minute(NonZeroU32::new(20).unwrap())),
            // Full-database searches are expensive even from distinct IPs.
            aggregate: RateLimiter::direct(
                Quota::per_second(NonZeroU32::new(2).unwrap())
                    .allow_burst(NonZeroU32::new(4).unwrap()),
            ),
        }
    }

    pub fn check(&self, socket_addr: SocketAddr) -> actix_web::Result<()> {
        self.per_ip
            .check_key(&socket_addr.ip())
            .map_err(|err| RateLimitError::new(err, self.per_ip.clock().now()))?;
        self.aggregate
            .check()
            .map_err(|err| RateLimitError::new(err, self.aggregate.clock().now()))?;
        Ok(())
    }
}

impl ShrinkableRateLimiter for GlobalSearchRateLimiter {
    fn shrink(&self) {
        self.per_ip.retain_recent();
        self.per_ip.shrink_to_fit();
    }
}

#[cfg(test)]
mod tests {
    use actix_web::test;

    use crate::rate_limit::ChargerRateLimiter;

    use super::LoginRateLimiter;

    #[actix_web::test]
    async fn global_search_limits_distinct_ips_and_port_changes() {
        let limiter = super::GlobalSearchRateLimiter::new();
        for n in 1..=4 {
            assert!(limiter
                .check(format!("192.0.2.{n}:1000").parse().unwrap())
                .is_ok());
        }
        assert!(limiter.check("192.0.2.5:1000".parse().unwrap()).is_err());
        assert!(limiter.check("192.0.2.1:2000".parse().unwrap()).is_err());
        // Both source ports must consume the same per-IP bucket.
        assert_eq!(limiter.per_ip.len(), 5);
    }

    fn request_from(ip: &str) -> actix_web::HttpRequest {
        test::TestRequest::post()
            .insert_header(("X-Forwarded-For", ip))
            .to_http_request()
    }

    #[actix_web::test]
    async fn registrations_are_limited_per_ip_and_globally() {
        let limiter = super::RegisterRateLimiter::new();
        for _ in 0..10 {
            assert!(limiter.check(&request_from("192.0.2.1")).is_ok());
        }
        // Rejected requests must not use up the global limit.
        for _ in 0..200 {
            assert!(limiter.check(&request_from("192.0.2.1")).is_err());
        }
        for n in 0..90 {
            assert!(limiter
                .check(&request_from(&format!("198.51.100.{n}")))
                .is_ok());
        }
        assert!(limiter.check(&request_from("192.0.2.2")).is_err());
    }

    #[actix_web::test]
    async fn account_mails_are_limited_per_kind_and_recipient() {
        use super::AccountMail::{Recovery, Verification};

        let limiter = super::AccountMailLimiter::new();
        for mail in ["a@test.invalid", "A@test.invalid", "a@TEST.invalid"] {
            assert!(limiter.allow(Recovery, mail));
        }
        assert!(!limiter.allow(Recovery, "a@test.invalid"));
        assert!(limiter.allow(Verification, "a@test.invalid"));
        assert!(limiter.allow(Recovery, "b@test.invalid"));
    }

    #[actix_web::test]
    async fn test_login_rate_limiter() {
        let limiter = LoginRateLimiter::new();
        let req = test::TestRequest::get()
            .uri("/login")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .to_http_request();
        let email = "abc@de.fg".to_string();

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_err());

        let email2 = "gf@edc.ba".to_string();
        let ret = limiter.check(email2.clone(), &req);
        assert!(ret.is_ok());

        let req = test::TestRequest::get()
            .uri("/login")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .to_http_request();
        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());
    }

    #[actix_web::test]
    async fn test_charger_rate_limiter() {
        let limiter = ChargerRateLimiter::new();
        let req = test::TestRequest::get()
            .uri("/login")
            .insert_header(("X-Forwarded-For", "123.123.123.2"))
            .to_http_request();
        let email = uuid::Uuid::new_v4().to_string();

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());

        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_err());

        let email2 = uuid::Uuid::new_v4().to_string();
        let ret = limiter.check(email2.clone(), &req);
        assert!(ret.is_ok());

        let req = test::TestRequest::get()
            .uri("/login")
            .insert_header(("X-Forwarded-For", "123.123.123.3"))
            .to_http_request();
        let ret = limiter.check(email.clone(), &req);
        assert!(ret.is_ok());
    }
}

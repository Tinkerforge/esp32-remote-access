use actix_web::{
    body::MessageBody,
    dev::{ServiceRequest, ServiceResponse},
    error::ErrorForbidden,
    http::header::{HeaderName, ORIGIN},
    middleware::Next,
    Error,
};

const SEC_FETCH_DEST: HeaderName = HeaderName::from_static("sec-fetch-dest");

/// Rejects requests from documents with an opaque origin and API pages loaded into frames.
/// Device web interfaces run in a sandboxed frame of the frontend with an opaque origin.
/// WebKit sends SameSite=Strict cookies with their requests, so they must not reach the API.
pub async fn reject_device_frames(
    req: ServiceRequest,
    next: Next<impl MessageBody>,
) -> Result<ServiceResponse<impl MessageBody>, Error> {
    let headers = req.headers();
    let opaque_origin = headers.get(ORIGIN).is_some_and(|origin| origin == "null");
    let framed = headers
        .get(SEC_FETCH_DEST)
        .is_some_and(|dest| dest == "iframe" || dest == "frame");
    if opaque_origin || framed {
        return Err(ErrorForbidden("Requests from frames are not allowed"));
    }
    next.call(req).await
}

#[cfg(test)]
mod tests {
    use actix_web::{middleware::from_fn, test, web, App, HttpResponse};

    use super::*;

    async fn status(headers: &[(&str, &str)]) -> u16 {
        let app = test::init_service(
            App::new()
                .wrap(from_fn(reject_device_frames))
                .route("/", web::get().to(HttpResponse::Ok)),
        )
        .await;
        let mut req = test::TestRequest::get().uri("/");
        for header in headers {
            req = req.insert_header(*header);
        }
        match test::try_call_service(&app, req.to_request()).await {
            Ok(response) => response.status().as_u16(),
            Err(error) => error.as_response_error().status_code().as_u16(),
        }
    }

    #[actix_web::test]
    async fn allows_requests_of_the_frontend() {
        assert_eq!(status(&[]).await, 200);
        assert_eq!(status(&[("Origin", "https://example.com")]).await, 200);
        assert_eq!(status(&[("Sec-Fetch-Dest", "empty")]).await, 200);
        assert_eq!(status(&[("Sec-Fetch-Dest", "document")]).await, 200);
    }

    #[actix_web::test]
    async fn rejects_requests_from_opaque_origins() {
        assert_eq!(status(&[("Origin", "null")]).await, 403);
    }

    #[actix_web::test]
    async fn rejects_navigations_of_frames() {
        assert_eq!(status(&[("Sec-Fetch-Dest", "iframe")]).await, 403);
        assert_eq!(status(&[("Sec-Fetch-Dest", "frame")]).await, 403);
    }
}

use std::collections::HashSet;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use axum::response::Response;
use http_body_util::BodyExt;
use shareloom_relay::{DEFAULT_BYTES, speed_router, speed_router_with_limit};
use tower::ServiceExt;

async fn get(router: Router, uri: &str) -> Response {
    router
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn post(router: Router, uri: &str, body: Vec<u8>) -> Response {
    router
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri(uri)
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn body_bytes(resp: Response) -> bytes::Bytes {
    resp.into_body().collect().await.unwrap().to_bytes()
}

fn header_str(resp: &Response, name: header::HeaderName) -> &str {
    resp.headers().get(name).unwrap().to_str().unwrap()
}

#[tokio::test]
async fn ping_is_204_no_store() {
    let resp = get(speed_router(), "/speed/ping").await;
    assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    assert_eq!(header_str(&resp, header::CACHE_CONTROL), "no-store");
}

#[tokio::test]
async fn down_sends_exact_bytes() {
    let resp = get(speed_router(), "/speed/down?bytes=100000").await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(header_str(&resp, header::CONTENT_LENGTH), "100000");
    assert_eq!(
        header_str(&resp, header::CONTENT_TYPE),
        "application/octet-stream"
    );
    assert_eq!(header_str(&resp, header::CACHE_CONTROL), "no-store");
    let body = body_bytes(resp).await;
    assert_eq!(body.len(), 100_000);
}

#[tokio::test]
async fn down_defaults_to_25_mib() {
    let resp = get(speed_router(), "/speed/down").await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        header_str(&resp, header::CONTENT_LENGTH),
        DEFAULT_BYTES.to_string()
    );
}

#[tokio::test]
async fn down_rejects_over_max() {
    let resp = get(
        speed_router_with_limit(1_048_576),
        "/speed/down?bytes=1048577",
    )
    .await;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn down_rejects_garbage() {
    let resp = get(speed_router(), "/speed/down?bytes=abc").await;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let resp = get(speed_router(), "/speed/down?bytes=0").await;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn down_body_is_not_constant() {
    let resp = get(speed_router(), "/speed/down?bytes=65536").await;
    let body = body_bytes(resp).await;
    let distinct: HashSet<u8> = body[..64 * 1024].iter().copied().collect();
    assert!(
        distinct.len() >= 200,
        "only {} distinct byte values",
        distinct.len()
    );
}

#[tokio::test]
async fn up_counts_bytes() {
    let resp = post(speed_router(), "/speed/up", vec![7u8; 1_048_576]).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(header_str(&resp, header::CACHE_CONTROL), "no-store");
    let body = body_bytes(resp).await;
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json, serde_json::json!({ "bytes": 1_048_576 }));
}

#[tokio::test]
async fn up_rejects_over_max() {
    let resp = post(
        speed_router_with_limit(1_048_576),
        "/speed/up",
        vec![7u8; 1_048_577],
    )
    .await;
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn healthz_ok() {
    let resp = get(speed_router(), "/healthz").await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(body_bytes(resp).await, "ok");
}

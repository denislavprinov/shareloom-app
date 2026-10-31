pub mod iroh;

use std::convert::Infallible;
use std::sync::LazyLock;

use axum::Router;
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use serde::Deserialize;
use tower::limit::GlobalConcurrencyLimitLayer;

/// 25 MiB, the download size when the client names none.
pub const DEFAULT_BYTES: u64 = 26_214_400;
/// 100 MiB, the largest download or upload one request may ask for.
pub const MAX_BYTES: u64 = 104_857_600;
const CHUNK: usize = 64 * 1024;
const NO_STORE: (header::HeaderName, &str) = (header::CACHE_CONTROL, "no-store");

// One incompressible 64 KiB block, built once (xorshift64, constant seed: no `rand`).
static NOISE: LazyLock<Bytes> = LazyLock::new(|| {
    let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut buf = Vec::with_capacity(CHUNK);
    while buf.len() < CHUNK {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        buf.extend_from_slice(&state.to_le_bytes());
    }
    buf.truncate(CHUNK);
    Bytes::from(buf)
});

#[derive(Clone, Copy)]
struct Limit(u64);

#[derive(Deserialize)]
struct DownQuery {
    bytes: Option<u64>,
}

pub fn speed_router() -> Router {
    speed_router_with_limit(MAX_BYTES)
}

pub fn speed_router_with_limit(max_bytes: u64) -> Router {
    Router::new()
        .route("/speed/ping", get(ping))
        .route("/speed/down", get(down))
        .route("/speed/up", post(up))
        .route("/healthz", get(|| async { "ok" }))
        .layer(GlobalConcurrencyLimitLayer::new(256))
        .with_state(Limit(max_bytes))
}

async fn ping() -> impl IntoResponse {
    (StatusCode::NO_CONTENT, [NO_STORE])
}

async fn down(State(Limit(max)): State<Limit>, Query(q): Query<DownQuery>) -> Response {
    let n = q.bytes.unwrap_or(DEFAULT_BYTES);
    if n == 0 || n > max {
        return (
            StatusCode::BAD_REQUEST,
            [NO_STORE],
            "bytes must be 1 to the limit",
        )
            .into_response();
    }
    let full = n / CHUNK as u64;
    let rest = (n % CHUNK as u64) as usize;
    let chunks = stream::iter((0..full).map(|_| Bytes::clone(&NOISE)))
        .chain(stream::iter((rest > 0).then(|| NOISE.slice(..rest))))
        .map(Ok::<_, Infallible>);
    Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_LENGTH, n)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from_stream(chunks))
        .expect("static headers are valid")
}

async fn up(State(Limit(max)): State<Limit>, body: Body) -> Response {
    let mut total: u64 = 0;
    let mut data = body.into_data_stream();
    while let Some(chunk) = data.next().await {
        let Ok(chunk) = chunk else {
            return (StatusCode::BAD_REQUEST, [NO_STORE]).into_response();
        };
        total += chunk.len() as u64;
        if total > max {
            return (StatusCode::PAYLOAD_TOO_LARGE, [NO_STORE]).into_response();
        }
    }
    (
        [NO_STORE],
        axum::Json(serde_json::json!({ "bytes": total })),
    )
        .into_response()
}

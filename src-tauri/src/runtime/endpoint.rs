//! The local OpenAI-compatible endpoint on `127.0.0.1`: `/v1/models` lists the synced loom IDs, and
//! `/v1/chat/completions` routes a request to this machine's `llama-server` or a peer, streaming the
//! answer through. No request or response body is ever logged.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE, HOST};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post};
use axum::serve::ListenerExt as _;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use subtle::ConstantTimeEq as _;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::Instant;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::limit::RequestBodyLimitLayer;

use super::internet::{LoadMeter, Target};
use super::proxy::{
    AsyncReadWrite, BODY_LIMIT, CHAT_PATH, LOAD_HEADER, OnEnd, UPSTREAM_FAILED, body_error,
    error_response, forward, relay, upstream_request,
};

/// `http://127.0.0.1:4141/v1`, unless the port is taken.
pub const PREFERRED_PORT: u16 = 4141;
/// `bind_with_fallback` tries the preferred port and the 9 after it.
const FALLBACK_PORTS: u16 = 9;
/// How long `bind_with_fallback` waits for a loopback connect to tell whether a port is in use.
const PORT_PROBE_TIMEOUT: Duration = Duration::from_millis(100);
/// A request tries at most this many targets, and only before the first response byte.
const MAX_ATTEMPTS: usize = 2;
/// The webview's origins: macOS and Linux, then Windows.
const TAURI_ORIGINS: [&str; 2] = ["tauri://localhost", "http://tauri.localhost"];
/// `Host` on a request to a peer; it carries no `Authorization`.
const PEER_HOST: &str = "shareloom";

const MODEL_NOT_FOUND: &str = "Use a loom ID from /v1/models";

/// Binds `127.0.0.1:<preferred>`, else one of the next 9 ports, else any free loopback port. A port
/// that already answers on `127.0.0.1` or `[::1]` is skipped: on macOS the bind would succeed beside
/// another tool's wildcard listener (`SO_REUSEADDR`) and take its loopback clients.
pub async fn bind_with_fallback(preferred: u16) -> io::Result<TcpListener> {
    for port in preferred..=preferred.saturating_add(FALLBACK_PORTS) {
        if listened(port).await {
            log::debug!("endpoint: port {port} is in use");
            continue;
        }
        match TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
            Ok(listener) => return Ok(listener),
            Err(e) => log::debug!("endpoint: 127.0.0.1:{port}: {e}"),
        }
    }
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await
}

/// Something accepts TCP connections on `port` over IPv4 or IPv6 loopback.
async fn listened(port: u16) -> bool {
    let answers = |ip: IpAddr| async move {
        let connect = TcpStream::connect(SocketAddr::new(ip, port));
        // A connect that picked `port` as its own source port reached itself, not a listener.
        matches!(
            tokio::time::timeout(PORT_PROBE_TIMEOUT, connect).await,
            Ok(Ok(s)) if s.local_addr().ok() != s.peer_addr().ok()
        )
    };
    let (v4, v6) = tokio::join!(
        answers(Ipv4Addr::LOCALHOST.into()),
        answers(Ipv6Addr::LOCALHOST.into())
    );
    v4 || v6
}

/// What the endpoint needs from the runtime: the synced looms, where each one's requests go, and the
/// counters.
pub trait Router: Send + Sync {
    /// The synced loom IDs, the `model` values `/v1/models` lists.
    fn loom_ids(&self) -> Vec<String>;
    /// Where a request for `loom_id` goes, best first.
    fn targets(&self, loom_id: &str) -> Vec<Target>;
    /// A stream to `t`.
    fn open<'a>(&'a self, t: &'a Target) -> BoxFuture<'a, anyhow::Result<Box<dyn AsyncReadWrite>>>;
    /// A stream to `t` for a request in `loom_id`; a peer stream's `Hello` names the loom. The
    /// endpoint always calls this one.
    fn open_for<'a>(
        &'a self,
        loom_id: &'a str,
        t: &'a Target,
    ) -> BoxFuture<'a, anyhow::Result<Box<dyn AsyncReadWrite>>> {
        let _ = loom_id;
        self.open(t)
    }
    /// A request this machine sent for `loom_id`.
    fn record_made(&self, loom_id: &str);
    /// The per-launch `--api-key` of the `llama-server` on `port` (`Target::Local`).
    fn local_key(&self, port: u16) -> Option<String>;
    /// A request this machine served for itself, with its completion tokens.
    fn record_served(&self, loom_id: &str, tokens: u64);
    /// A peer's `x-shareloom-load`, for that loom's `PeerLoads`.
    fn record_peer_load(&self, _loom_id: &str, _target: &Target, _load: f64) {}
    /// `loom_id`'s meter; a `Target::Local` request holds a `LoadGuard` on it while it runs.
    fn meter(&self, _loom_id: &str) -> Option<Arc<LoadMeter>> {
        None
    }
}

struct Endpoint {
    key: String,
    router: Arc<dyn Router>,
}

type Shared = Arc<Endpoint>;

/// Serves the endpoint on `listener` until it fails. Requests need `Authorization: Bearer <key>` and
/// a `Host` of `127.0.0.1:<port>` or `localhost:<port>`; CORS admits the webview's origins and
/// `dev_origin`.
pub async fn serve(
    listener: TcpListener,
    key: String,
    router: Arc<dyn Router>,
    dev_origin: Option<String>,
) -> anyhow::Result<()> {
    let port = listener.local_addr()?.port();
    let shared = Arc::new(Endpoint { key, router });
    // Outermost last: CORS answers the preflight (no `Authorization`) before the other checks.
    let app = axum::Router::new()
        .route("/v1/models", get(models))
        .route(CHAT_PATH, post(chat))
        .layer(middleware::from_fn_with_state(shared.clone(), check_key))
        .layer(RequestBodyLimitLayer::new(BODY_LIMIT))
        .layer(middleware::from_fn_with_state(port, check_host))
        .layer(cors(dev_origin))
        .with_state(shared);
    let listener = listener.tap_io(|tcp| {
        let _ = tcp.set_nodelay(true);
    });
    axum::serve(listener, app).await?;
    Ok(())
}

fn cors(dev_origin: Option<String>) -> CorsLayer {
    let dev = dev_origin
        .map(|o| o.trim_end_matches('/').to_owned())
        .filter(|o| o != "*")
        .and_then(|o| HeaderValue::from_str(&o).ok());
    let origins: Vec<HeaderValue> = TAURI_ORIGINS
        .into_iter()
        .map(HeaderValue::from_static)
        .chain(dev)
        .collect();
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([AUTHORIZATION, CONTENT_TYPE])
}

/// Guards against DNS rebinding: a page on another name that resolves to 127.0.0.1 sends its own
/// `Host`.
async fn check_host(State(port): State<u16>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default();
    let ok = [format!("127.0.0.1:{port}"), format!("localhost:{port}")]
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(host));
    if !ok {
        return error_response(
            StatusCode::FORBIDDEN,
            "invalid_host",
            "Use 127.0.0.1 or localhost as the host.",
        );
    }
    next.run(req).await
}

async fn check_key(State(s): State<Shared>, req: Request, next: Next) -> Response {
    let given = req
        .headers()
        .get(AUTHORIZATION)
        .and_then(|v| v.as_bytes().strip_prefix(b"Bearer "))
        .unwrap_or_default();
    let ok = !s.key.is_empty() && bool::from(given.ct_eq(s.key.as_bytes()));
    if !ok {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "invalid_api_key",
            "Incorrect API key. Copy it from the Use tab.",
        );
    }
    next.run(req).await
}

async fn models(State(s): State<Shared>) -> Json<Value> {
    let data: Vec<Value> = s
        .router
        .loom_ids()
        .into_iter()
        .map(|id| json!({ "id": id, "object": "model", "owned_by": "shareloom" }))
        .collect();
    Json(json!({ "object": "list", "data": data }))
}

/// The synced loom a `model` value names: trimmed and upper-cased.
fn loom_for(router: &dyn Router, model: &str) -> Option<String> {
    let wanted = model.trim().to_uppercase();
    router.loom_ids().into_iter().find(|id| *id == wanted)
}

async fn chat(State(s): State<Shared>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let body = match axum::body::to_bytes(body, BODY_LIMIT).await {
        Ok(body) => body,
        Err(e) => return body_error(&e),
    };
    let Ok(json) = serde_json::from_slice::<Value>(&body) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_json",
            "The request body isn't JSON.",
        );
    };
    let Some(loom_id) = json["model"]
        .as_str()
        .and_then(|model| loom_for(s.router.as_ref(), model))
    else {
        return error_response(StatusCode::NOT_FOUND, "model_not_found", MODEL_NOT_FOUND);
    };

    s.router.record_made(&loom_id);
    let mut all_busy = true;
    for target in s.router.targets(&loom_id).iter().take(MAX_ATTEMPTS) {
        match attempt(&s, &loom_id, target, &parts, body.clone()).await {
            Attempt::Answer(resp) => return resp,
            Attempt::Busy => {}
            Attempt::Failed => all_busy = false,
        }
    }
    if all_busy {
        error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "no_machine_serving",
            "No machine in this loom is serving right now.",
        )
    } else {
        error_response(
            StatusCode::BAD_GATEWAY,
            UPSTREAM_FAILED,
            "The serving machine didn't answer.",
        )
    }
}

enum Attempt {
    /// The answer, streaming; it goes to the client whatever its status.
    Answer(Response),
    /// A peer answered 503: busy or not serving.
    Busy,
    /// Nothing came back.
    Failed,
}

/// One try at `target`; anything but `Answer` failed before the first response byte.
async fn attempt(
    s: &Endpoint,
    loom_id: &str,
    target: &Target,
    parts: &Parts,
    body: Bytes,
) -> Attempt {
    let (host, bearer) = match target {
        Target::Local(port) => match s.router.local_key(*port) {
            Some(key) => (format!("127.0.0.1:{port}"), Some(key)),
            None => {
                log::warn!("loom {loom_id}: no key for the llama-server on port {port}");
                return Attempt::Failed;
            }
        },
        Target::Peer(..) => (PEER_HOST.to_owned(), None),
    };
    let io = match s.router.open_for(loom_id, target).await {
        Ok(io) => io,
        Err(e) => {
            log::debug!("loom {loom_id}: opening {target:?}: {e}");
            return Attempt::Failed;
        }
    };
    let guard = match target {
        Target::Local(_) => s
            .router
            .meter(loom_id)
            .map(|meter| meter.begin(Instant::now())),
        Target::Peer(..) => None,
    };
    let req = upstream_request(parts, body, &host, bearer.as_deref());
    let resp = match forward(io, req).await {
        Ok(resp) => resp,
        Err(e) => {
            log::debug!("loom {loom_id}: {target:?}: {e}");
            return Attempt::Failed;
        }
    };
    if let Target::Peer(..) = target {
        if let Some(load) = peer_load(resp.headers()) {
            s.router.record_peer_load(loom_id, target, load);
        }
        if resp.status() == StatusCode::SERVICE_UNAVAILABLE {
            // Its body is dropped, never streamed to the client.
            return Attempt::Busy;
        }
    }
    let on_end = match target {
        Target::Local(_) if resp.status().is_success() => {
            let router = s.router.clone();
            let loom_id = loom_id.to_owned();
            Some(Box::new(move |tokens: Option<u64>| {
                router.record_served(&loom_id, tokens.unwrap_or(0));
            }) as OnEnd)
        }
        _ => None,
    };
    Attempt::Answer(relay(resp, guard, on_end))
}

fn peer_load(headers: &HeaderMap) -> Option<f64> {
    headers
        .get(LOAD_HEADER)?
        .to_str()
        .ok()?
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|load| load.is_finite())
}

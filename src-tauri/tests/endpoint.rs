//! The local endpoint on loopback, against a fake upstream (axum emitting SSE chunks) and a fake
//! `Router`. Every endpoint binds `127.0.0.1:0`, except in `falls_back_when_4141_taken`, so tests
//! running in parallel never race for 4141–4150.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_REQUEST_HEADERS,
    ACCESS_CONTROL_REQUEST_METHOD, AUTHORIZATION, CONTENT_TYPE, COOKIE, HOST, ORIGIN,
};
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::FutureExt as _;
use futures_util::future::BoxFuture;
use http_body_util::{BodyExt as _, Full};
use hyper_util::rt::TokioIo;
use iroh::{EndpointId, SecretKey};
use serde_json::{Value, json};
use shareloom_app_lib::runtime::endpoint::{self, PREFERRED_PORT, Router, bind_with_fallback};
use shareloom_app_lib::runtime::internet::{LoadMeter, Target};
use shareloom_app_lib::runtime::proxy::{AsyncReadWrite, PeerHttpOpts, serve_peer_http_opts};
use shareloom_app_lib::runtime::transport::{Mode, PeerAddr};
use tokio::net::{TcpListener, TcpStream};

const KEY: &str = "sl-endpoint-key-under-test";
const LOCAL_KEY: &str = "fake-local-key";
const LOOM_A: &str = "LM-AAAA-AAAA";
const LOOM_B: &str = "LM-BBBB-BBBB";
const BUSY_MARKER: &str = "BUSY-MARKER";

/// What the fake upstream streams; the second chunk carries the usage.
const CHUNKS: [&str; 3] = [
    "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n",
    "data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}],\"usage\":{\"completion_tokens\":7}}\n\n",
    "data: [DONE]\n\n",
];

/// How the fake upstream answers `POST /v1/chat/completions`.
#[derive(Clone, Copy)]
enum Reply {
    /// The SSE `CHUNKS`, `gap` apart.
    Stream { gap: Duration },
    /// The first chunk, then the connection breaks.
    DropAfterFirst,
    /// 503 `busy` with `x-shareloom-load: 1`, as a busy peer answers.
    Busy,
}

/// A fake `llama-server` (or a fake peer): it records the headers of every request.
struct Upstream {
    port: u16,
    seen: Arc<Mutex<Vec<HeaderMap>>>,
}

impl Upstream {
    async fn start(reply: Reply) -> Upstream {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        let app = axum::Router::new().route(
            "/v1/chat/completions",
            axum::routing::post(move |headers: HeaderMap| {
                record.lock().unwrap().push(headers);
                async move { respond(reply) }
            }),
        );
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Upstream { port, seen }
    }

    fn seen(&self) -> Vec<HeaderMap> {
        self.seen.lock().unwrap().clone()
    }
}

fn sse(body: Body) -> Response {
    ([(CONTENT_TYPE, "text/event-stream")], body).into_response()
}

fn respond(reply: Reply) -> Response {
    match reply {
        Reply::Stream { gap } => {
            let chunks = futures_util::stream::unfold(0, move |i| async move {
                let chunk = CHUNKS.get(i)?;
                if i > 0 {
                    tokio::time::sleep(gap).await;
                }
                Some((
                    Ok::<_, Infallible>(Bytes::from_static(chunk.as_bytes())),
                    i + 1,
                ))
            });
            sse(Body::from_stream(chunks))
        }
        Reply::DropAfterFirst => {
            let chunks = futures_util::stream::unfold(0, |i| async move {
                match i {
                    0 => Some((Ok(Bytes::from_static(CHUNKS[0].as_bytes())), 1)),
                    1 => {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        Some((Err(std::io::Error::other("the machine went away")), 2))
                    }
                    _ => None,
                }
            });
            sse(Body::from_stream(chunks))
        }
        Reply::Busy => (
            StatusCode::SERVICE_UNAVAILABLE,
            [("x-shareloom-load", "1")],
            axum::Json(json!({ "error": { "code": "busy", "message": BUSY_MARKER } })),
        )
            .into_response(),
    }
}

/// A fixed routing table. `Target::Peer` connects to the port its node id maps to.
#[derive(Default)]
struct FakeRouter {
    looms: Vec<String>,
    targets: HashMap<String, Vec<Target>>,
    peers: HashMap<EndpointId, u16>,
    opens: AtomicUsize,
    made: Mutex<Vec<String>>,
    served: Mutex<Vec<(String, u64)>>,
    peer_loads: Mutex<Vec<(String, Target, f64)>>,
    meter: Arc<LoadMeter>,
}

impl FakeRouter {
    fn new(looms: &[&str]) -> FakeRouter {
        FakeRouter {
            looms: looms.iter().map(|l| l.to_string()).collect(),
            ..FakeRouter::default()
        }
    }

    fn route(mut self, loom: &str, targets: Vec<Target>) -> FakeRouter {
        self.targets.insert(loom.into(), targets);
        self
    }

    /// A peer target that reaches `port`.
    fn peer(&mut self, seed: u8, port: u16) -> Target {
        let node_id = SecretKey::from_bytes(&[seed; 32]).public();
        self.peers.insert(node_id, port);
        Target::Peer(
            Mode::Internet,
            PeerAddr {
                node_id,
                addr: None,
            },
        )
    }

    fn opens(&self) -> usize {
        self.opens.load(Ordering::SeqCst)
    }

    fn made(&self) -> Vec<String> {
        self.made.lock().unwrap().clone()
    }

    fn served(&self) -> Vec<(String, u64)> {
        self.served.lock().unwrap().clone()
    }
}

impl Router for FakeRouter {
    fn loom_ids(&self) -> Vec<String> {
        self.looms.clone()
    }

    fn targets(&self, loom_id: &str) -> Vec<Target> {
        self.targets.get(loom_id).cloned().unwrap_or_default()
    }

    fn open<'a>(&'a self, t: &'a Target) -> BoxFuture<'a, anyhow::Result<Box<dyn AsyncReadWrite>>> {
        async move {
            self.opens.fetch_add(1, Ordering::SeqCst);
            let port = match t {
                Target::Local(port) => *port,
                Target::Peer(_, peer) => self.peers[&peer.node_id],
            };
            let tcp = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
            Ok(Box::new(tcp) as Box<dyn AsyncReadWrite>)
        }
        .boxed()
    }

    fn record_made(&self, loom_id: &str) {
        self.made.lock().unwrap().push(loom_id.into());
    }

    fn local_key(&self, _port: u16) -> Option<String> {
        Some(LOCAL_KEY.into())
    }

    fn record_served(&self, loom_id: &str, tokens: u64) {
        self.served.lock().unwrap().push((loom_id.into(), tokens));
    }

    fn record_peer_load(&self, loom_id: &str, target: &Target, load: f64) {
        self.peer_loads
            .lock()
            .unwrap()
            .push((loom_id.into(), target.clone(), load));
    }

    fn meter(&self, _loom_id: &str) -> Option<Arc<LoadMeter>> {
        Some(self.meter.clone())
    }
}

/// Serves the endpoint on `127.0.0.1:0`; returns its port.
async fn start(router: FakeRouter, dev_origin: Option<&str>) -> (u16, Arc<FakeRouter>) {
    let router = Arc::new(router);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(endpoint::serve(
        listener,
        KEY.into(),
        router.clone(),
        dev_origin.map(String::from),
    ));
    (port, router)
}

/// A port nothing listens on.
async fn dead_port() -> u16 {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    listener.local_addr().unwrap().port()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

fn url(port: u16, path: &str) -> String {
    format!("http://127.0.0.1:{port}{path}")
}

fn chat(port: u16, model: &str) -> reqwest::RequestBuilder {
    client()
        .post(url(port, "/v1/chat/completions"))
        .bearer_auth(KEY)
        .json(&json!({
            "model": model,
            "stream": true,
            "messages": [{ "role": "user", "content": "Hi" }],
        }))
}

async fn error_code(resp: reqwest::Response) -> String {
    let body: Value = resp.json().await.unwrap();
    body["error"]["code"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).map(|v| v.to_str().unwrap())
}

/// Waits up to 2 s for `check`.
async fn eventually(mut check: impl FnMut() -> bool) -> bool {
    for _ in 0..200 {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    check()
}

fn stream_reply() -> Reply {
    Reply::Stream {
        gap: Duration::ZERO,
    }
}

#[tokio::test]
async fn rejects_missing_or_wrong_key() {
    let (port, router) = start(FakeRouter::new(&[LOOM_A]), None).await;
    for auth in [
        None,
        Some("Bearer wrong"),
        Some(KEY),
        Some("Bearer sl-endpoint-key"),
    ] {
        let mut req = client().get(url(port, "/v1/models"));
        if let Some(auth) = auth {
            req = req.header(AUTHORIZATION, auth);
        }
        let resp = req.send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "{auth:?}");
        assert_eq!(error_code(resp).await, "invalid_api_key", "{auth:?}");
    }
    let resp = client()
        .post(url(port, "/v1/chat/completions"))
        .json(&json!({ "model": LOOM_A }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    assert!(router.made().is_empty());

    let resp = client()
        .get(url(port, "/v1/models"))
        .bearer_auth(KEY)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK, "the right key");
}

#[tokio::test]
async fn rejects_foreign_host_header() {
    let (port, _router) = start(FakeRouter::new(&[LOOM_A]), None).await;
    let get = |host: String| {
        client()
            .get(url(port, "/v1/models"))
            .bearer_auth(KEY)
            .header(HOST, host)
            .send()
    };
    for host in ["evil.example".to_owned(), format!("evil.example:{port}")] {
        let resp = get(host.clone()).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{host}");
    }
    for host in [format!("127.0.0.1:{port}"), format!("localhost:{port}")] {
        let resp = get(host.clone()).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{host}");
    }
}

#[tokio::test]
async fn cors_allows_tauri_origin_only() {
    let dev = "http://localhost:1420";
    let (port, _router) = start(FakeRouter::new(&[LOOM_A]), Some(dev)).await;
    let preflight = |origin: &'static str| {
        client()
            .request(Method::OPTIONS, url(port, "/v1/chat/completions"))
            .header(ORIGIN, origin)
            .header(ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .header(ACCESS_CONTROL_REQUEST_HEADERS, "authorization,content-type")
            .send()
    };
    for origin in ["tauri://localhost", "http://tauri.localhost", dev] {
        let resp = preflight(origin).await.unwrap();
        assert!(resp.status().is_success(), "{origin}: {}", resp.status());
        assert_eq!(
            header(resp.headers(), ACCESS_CONTROL_ALLOW_ORIGIN.as_str()),
            Some(origin)
        );
        let allowed = header(resp.headers(), ACCESS_CONTROL_ALLOW_HEADERS.as_str())
            .unwrap()
            .to_ascii_lowercase();
        assert!(allowed.contains("authorization"), "{allowed}");
        assert!(allowed.contains("content-type"), "{allowed}");
    }
    for origin in ["https://evil.example", "http://localhost:3000", "null"] {
        let resp = preflight(origin).await.unwrap();
        assert_eq!(
            resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN),
            None,
            "{origin}"
        );
    }
    let resp = client()
        .get(url(port, "/v1/models"))
        .bearer_auth(KEY)
        .header(ORIGIN, "https://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN), None);

    let (port, _router) = start(FakeRouter::new(&[LOOM_A]), None).await;
    let resp = client()
        .request(Method::OPTIONS, url(port, "/v1/models"))
        .header(ORIGIN, dev)
        .header(ACCESS_CONTROL_REQUEST_METHOD, "GET")
        .send()
        .await
        .unwrap();
    assert_eq!(
        resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN),
        None,
        "the dev origin only when given"
    );
}

#[tokio::test]
async fn lists_loom_ids_as_models() {
    let (port, _router) = start(FakeRouter::new(&[LOOM_A, LOOM_B]), None).await;
    let resp = client()
        .get(url(port, "/v1/models"))
        .bearer_auth(KEY)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["object"], "list");
    let data = body["data"].as_array().unwrap();
    let ids: Vec<&str> = data.iter().map(|m| m["id"].as_str().unwrap()).collect();
    assert_eq!(ids, [LOOM_A, LOOM_B]);
    for model in data {
        assert_eq!(model["object"], "model");
        assert_eq!(model["owned_by"], "shareloom");
    }
}

#[tokio::test]
async fn lowercase_loom_id_resolves() {
    let upstream = Upstream::start(stream_reply()).await;
    let router = FakeRouter::new(&[LOOM_A]).route(LOOM_A, vec![Target::Local(upstream.port)]);
    let (port, router) = start(router, None).await;
    let resp = chat(port, "  lm-aaaa-aaaa ").send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.text().await.unwrap(), CHUNKS.concat());
    assert_eq!(router.made(), [LOOM_A]);
}

#[tokio::test]
async fn unknown_model_returns_404() {
    let upstream = Upstream::start(stream_reply()).await;
    let router = FakeRouter::new(&[LOOM_A]).route(LOOM_A, vec![Target::Local(upstream.port)]);
    let (port, router) = start(router, None).await;
    for model in ["LM-ZZZZ-ZZZZ", "qwen3-8b-q4km", ""] {
        let resp = chat(port, model).send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{model:?}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "model_not_found");
        assert_eq!(body["error"]["message"], "Use a loom ID from /v1/models");
    }
    assert!(router.made().is_empty());
    assert_eq!(router.opens(), 0);
    assert!(upstream.seen().is_empty());
}

#[tokio::test]
async fn streams_sse_chunks_incrementally() {
    let upstream = Upstream::start(Reply::Stream {
        gap: Duration::from_millis(200),
    })
    .await;
    let router = FakeRouter::new(&[LOOM_A]).route(LOOM_A, vec![Target::Local(upstream.port)]);
    let (port, router) = start(router, None).await;

    let started = Instant::now();
    let mut resp = chat(port, LOOM_A).send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let mut body = resp.chunk().await.unwrap().unwrap().to_vec();
    let first = started.elapsed();
    assert!(
        first < Duration::from_millis(300),
        "first chunk after {first:?}"
    );
    assert!(body.starts_with(CHUNKS[0].as_bytes()));
    assert_eq!(
        router.meter.in_flight(),
        1,
        "a local request holds the meter"
    );

    while let Some(chunk) = resp.chunk().await.unwrap() {
        body.extend_from_slice(&chunk);
    }
    assert!(started.elapsed() >= Duration::from_millis(400));
    assert_eq!(String::from_utf8(body).unwrap(), CHUNKS.concat());

    assert!(
        eventually(|| !router.served().is_empty()).await,
        "counted when the stream ends"
    );
    assert_eq!(router.served(), [(LOOM_A.to_owned(), 7)]);
    assert_eq!(
        router.made(),
        [LOOM_A],
        "served for itself: made and served"
    );
    assert!(eventually(|| router.meter.in_flight() == 0).await);
}

#[tokio::test]
async fn forwards_local_key_and_never_the_endpoint_key() {
    let local = Upstream::start(stream_reply()).await;
    let peer = Upstream::start(stream_reply()).await;
    let mut router = FakeRouter::new(&[LOOM_A, LOOM_B]);
    let to_peer = router.peer(1, peer.port);
    let router = router
        .route(LOOM_A, vec![Target::Local(local.port)])
        .route(LOOM_B, vec![to_peer]);
    let (port, _router) = start(router, None).await;

    for loom in [LOOM_A, LOOM_B] {
        let resp = chat(port, loom)
            .header(COOKIE, "session=secret")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{loom}");
        assert_eq!(resp.text().await.unwrap(), CHUNKS.concat());
    }

    let local_seen = local.seen();
    assert_eq!(local_seen.len(), 1);
    let local_host = format!("127.0.0.1:{}", local.port);
    assert_eq!(
        header(&local_seen[0], "authorization"),
        Some(format!("Bearer {LOCAL_KEY}").as_str())
    );
    assert_eq!(header(&local_seen[0], "host"), Some(local_host.as_str()));

    let peer_seen = peer.seen();
    assert_eq!(peer_seen.len(), 1);
    assert_eq!(
        header(&peer_seen[0], "authorization"),
        None,
        "nothing for a peer"
    );
    assert_eq!(header(&peer_seen[0], "host"), Some("shareloom"));

    for headers in local_seen.iter().chain(&peer_seen) {
        assert_eq!(headers.get(COOKIE), None);
        for (name, value) in headers {
            assert!(
                !value.to_str().unwrap_or_default().contains(KEY),
                "the endpoint key leaked in {name}"
            );
        }
    }
}

#[tokio::test]
async fn routes_to_next_target_when_first_fails_before_first_byte() {
    let upstream = Upstream::start(stream_reply()).await;
    let router = FakeRouter::new(&[LOOM_A]).route(
        LOOM_A,
        vec![
            Target::Local(dead_port().await),
            Target::Local(upstream.port),
        ],
    );
    let (port, router) = start(router, None).await;
    let resp = chat(port, LOOM_A).send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.text().await.unwrap(), CHUNKS.concat());
    assert_eq!(router.opens(), 2);
}

#[tokio::test]
async fn mid_stream_upstream_loss_ends_with_error_event() {
    let upstream = Upstream::start(Reply::DropAfterFirst).await;
    let router = FakeRouter::new(&[LOOM_A]).route(LOOM_A, vec![Target::Local(upstream.port)]);
    let (port, router) = start(router, None).await;

    let mut resp = chat(port, LOOM_A).send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let first = resp.chunk().await.unwrap().unwrap();
    assert!(first.starts_with(CHUNKS[0].as_bytes()));

    let rest = tokio::time::timeout(Duration::from_secs(2), async {
        let mut rest = first[CHUNKS[0].len()..].to_vec();
        while let Some(chunk) = resp.chunk().await.unwrap() {
            rest.extend_from_slice(&chunk);
        }
        rest
    })
    .await
    .expect("the stream ends within 2 s");
    let rest = String::from_utf8(rest).unwrap();
    assert!(
        rest.starts_with("data: {\"error\":{\"code\":\"upstream_failed\""),
        "{rest}"
    );
    let event: Value = serde_json::from_str(
        rest.strip_prefix("data: ")
            .and_then(|r| r.strip_suffix("\n\n"))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(event["error"]["message"], "The serving machine went away.");
    assert_eq!(router.opens(), 1, "no retry after the first byte");
}

#[tokio::test]
async fn no_target_returns_503_no_machine_serving() {
    let (port, router) = start(FakeRouter::new(&[LOOM_A]), None).await;
    let resp = chat(port, LOOM_A).send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(error_code(resp).await, "no_machine_serving");
    assert_eq!(router.made(), [LOOM_A]);
}

#[tokio::test]
async fn busy_peer_503_moves_to_next_target() {
    let busy = Upstream::start(Reply::Busy).await;
    let free = Upstream::start(stream_reply()).await;
    let mut router = FakeRouter::new(&[LOOM_A]);
    let first = router.peer(1, busy.port);
    let second = router.peer(2, free.port);
    let router = router.route(LOOM_A, vec![first.clone(), second]);
    let (port, router) = start(router, None).await;

    let resp = chat(port, LOOM_A).send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = resp.text().await.unwrap();
    assert_eq!(body, CHUNKS.concat());
    assert!(!body.contains(BUSY_MARKER));
    assert_eq!(router.opens(), 2);
    assert_eq!(busy.seen().len(), 1);
    assert_eq!(free.seen().len(), 1);
    assert_eq!(
        *router.peer_loads.lock().unwrap(),
        [(LOOM_A.to_owned(), first, 1.0)],
        "the busy peer's load header"
    );
}

#[tokio::test]
async fn all_peers_busy_returns_503_no_machine_serving() {
    let busy = Upstream::start(Reply::Busy).await;
    let also_busy = Upstream::start(Reply::Busy).await;
    let mut router = FakeRouter::new(&[LOOM_A]);
    let first = router.peer(1, busy.port);
    let second = router.peer(2, also_busy.port);
    let router = router.route(LOOM_A, vec![first, second]);
    let (port, _router) = start(router, None).await;

    let resp = chat(port, LOOM_A).send().await.unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "no_machine_serving");
    assert!(!body.to_string().contains(BUSY_MARKER));
}

#[tokio::test]
async fn lan_peer_http_queues_instead_of_refusing_when_busy() {
    let upstream = Upstream::start(stream_reply()).await;
    let meter = Arc::new(LoadMeter::new());
    let _in_flight = meter.begin(tokio::time::Instant::now());

    for refuse_when_busy in [false, true] {
        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let served = Arc::new(Mutex::new(Vec::new()));
        let record = served.clone();
        tokio::spawn(serve_peer_http_opts(
            server_io,
            upstream.port,
            LOCAL_KEY.into(),
            meter.clone(),
            PeerHttpOpts { refuse_when_busy },
            move |tokens| record.lock().unwrap().push(tokens),
        ));
        let (mut send, conn) = hyper::client::conn::http1::handshake(TokioIo::new(client_io))
            .await
            .unwrap();
        tokio::spawn(conn);
        let body = json!({ "model": LOOM_A, "stream": true, "messages": [] }).to_string();
        let req = Request::post("/v1/chat/completions")
            .header(HOST, "shareloom")
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(body)))
            .unwrap();
        let resp = send.send_request(req).await.unwrap();
        let load = header(resp.headers(), "x-shareloom-load").map(str::to_owned);
        assert!(
            load.is_some_and(|l| l.parse::<f64>().is_ok()),
            "x-shareloom-load on every answer"
        );
        let status = resp.status();
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        if refuse_when_busy {
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            let body: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["error"]["code"], "busy");
        } else {
            assert_eq!(status, StatusCode::OK, "a lan head queues the request");
            assert_eq!(body, CHUNKS.concat().as_bytes());
            assert!(eventually(|| !served.lock().unwrap().is_empty()).await);
            assert_eq!(*served.lock().unwrap(), [7]);
        }
    }
    let seen = upstream.seen();
    assert_eq!(
        seen.len(),
        1,
        "the refused request never reached llama-server"
    );
    assert_eq!(
        header(&seen[0], "authorization"),
        Some(format!("Bearer {LOCAL_KEY}").as_str())
    );
    let host = format!("127.0.0.1:{}", upstream.port);
    assert_eq!(header(&seen[0], "host"), Some(host.as_str()));
    assert_eq!(meter.in_flight(), 1, "only the test's own request is left");
}

#[tokio::test]
async fn falls_back_when_4141_taken() {
    // Held by this test; when something else (a running Shareloom) already has it, hold nothing.
    let held = TcpListener::bind((Ipv4Addr::LOCALHOST, PREFERRED_PORT))
        .await
        .ok();
    let listener = bind_with_fallback(PREFERRED_PORT).await.unwrap();
    let addr = listener.local_addr().unwrap();
    assert_eq!(addr.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST), "loopback only");
    if held.is_some() {
        assert_eq!(addr.port(), PREFERRED_PORT + 1);
    } else {
        let port = addr.port();
        assert!(
            (PREFERRED_PORT + 1..=PREFERRED_PORT + 9).contains(&port) || port > 32_767,
            "bound {port}"
        );
    }
}

/// Another tool on the wildcard address (Node's `listen(port)`, most dev servers) owns the port's
/// loopback traffic too. On macOS a `127.0.0.1` bind still succeeds beside it (`SO_REUSEADDR`) and
/// would take its clients, so the endpoint must move on to the next port.
#[tokio::test]
async fn falls_back_when_a_wildcard_listener_holds_the_port() {
    for wildcard in [
        IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        IpAddr::V6(Ipv6Addr::UNSPECIFIED),
    ] {
        let Some((port, _held)) = wildcard_holder(wildcard) else {
            eprintln!("skipped {wildcard}: no wildcard listener with a free next port");
            continue;
        };
        let listener = bind_with_fallback(port).await.unwrap();
        let addr = listener.local_addr().unwrap();
        assert_eq!(addr.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST), "loopback only");
        assert_eq!(addr.port(), port + 1, "{wildcard}:{port} is held");
    }
}

/// A listener on `ip:<ephemeral port>` whose next port is free.
fn wildcard_holder(ip: IpAddr) -> Option<(u16, std::net::TcpListener)> {
    for _ in 0..20 {
        let held = std::net::TcpListener::bind((ip, 0)).ok()?;
        let port = held.local_addr().ok()?.port();
        if port < u16::MAX && port_is_free(port + 1) {
            return Some((port, held));
        }
    }
    None
}

/// Nothing listens on `port`. A connect can pick `port` itself as its ephemeral source port and
/// connect to itself (TCP simultaneous open), which says nothing about a listener.
fn port_is_free(port: u16) -> bool {
    let bound = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok();
    let v6 = std::net::SocketAddr::from((Ipv6Addr::LOCALHOST, port));
    let listened = std::net::TcpStream::connect_timeout(&v6, Duration::from_millis(100))
        .is_ok_and(|s| s.local_addr().ok() != s.peer_addr().ok());
    bound && !listened
}

#[tokio::test]
async fn endpoint_binds_loopback_only() {
    let lan_ip = netdev::get_default_interface().ok().and_then(|iface| {
        iface
            .ipv4
            .iter()
            .map(|net| net.addr())
            .find(|ip| !ip.is_loopback())
    });
    let Some(lan_ip) = lan_ip else {
        eprintln!("skipped: this machine has no non-loopback IPv4 address");
        return;
    };
    let (port, _router) = start(FakeRouter::new(&[LOOM_A]), None).await;
    TcpStream::connect((Ipv4Addr::LOCALHOST, port))
        .await
        .expect("reachable on loopback");
    let lan =
        tokio::time::timeout(Duration::from_secs(2), TcpStream::connect((lan_ip, port))).await;
    assert!(!matches!(lan, Ok(Ok(_))), "reachable at {lan_ip}:{port}");
}

//! HTTP forwarding over any byte stream (a loopback TCP connection or an iroh `BiStream`), the
//! peer side of `ALPN_HTTP`, and token counting. No request or response body is ever logged.

use std::convert::Infallible;
use std::error::Error as StdError;
use std::net::Ipv4Addr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, ready};

use axum::body::Body;
use bytes::Bytes;
use http_body_util::{BodyExt as _, Full, LengthLimitError, Limited};
use hyper::body::{Body as HttpBody, Frame, Incoming};
use hyper::header::{
    AUTHORIZATION, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, COOKIE, EXPECT, HOST, HeaderMap,
    HeaderName, HeaderValue,
};
use hyper::http::request::Parts;
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::time::Instant;

use super::engine::ENGINE_BUILD;
use super::internet::{LoadGuard, LoadMeter, PeerStatus};
use super::transport::BiStream;
use super::types::LoomState;

pub const CHAT_PATH: &str = "/v1/chat/completions";
/// Answered with this machine's `PeerStatus`.
pub const STATUS_PATH: &str = "/shareloom/status";
/// This machine's load, rounded to 0.1, on every answer to a peer.
pub const LOAD_HEADER: &str = "x-shareloom-load";
/// The largest request body, here and on the local endpoint.
pub const BODY_LIMIT: usize = 4 << 20;
/// How much of a response's end is kept for `count_completion_tokens`.
const TAIL: usize = 64 * 1024;

pub(crate) const UPSTREAM_FAILED: &str = "upstream_failed";
const WENT_AWAY: &str = "The serving machine went away.";
const BUSY: &str = "busy";

/// A byte stream a request can be forwarded over: `TcpStream`, `BiStream`, a test's duplex.
pub trait AsyncReadWrite: AsyncRead + AsyncWrite + Send + Unpin {}

impl<T: AsyncRead + AsyncWrite + Send + Unpin + ?Sized> AsyncReadWrite for T {}

/// Forwarding failed before the response head arrived.
#[derive(Debug, thiserror::Error)]
pub enum ProxyError {
    #[error("upstream handshake: {0}")]
    Handshake(hyper::Error),
    #[error("upstream request: {0}")]
    Request(hyper::Error),
}

/// Sends `req` over `io` as HTTP/1.1 and returns the response once its head arrives; the body
/// streams as the caller reads it.
pub async fn forward(
    io: Box<dyn AsyncReadWrite>,
    req: Request<Full<Bytes>>,
) -> Result<Response<Incoming>, ProxyError> {
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(io))
        .await
        .map_err(ProxyError::Handshake)?;
    tokio::spawn(async move {
        if let Err(e) = conn.await {
            log::debug!("upstream connection: {e}");
        }
    });
    sender.send_request(req).await.map_err(ProxyError::Request)
}

/// The completion tokens of a response, from the end of its body: the last SSE `data:` JSON's
/// `usage.completion_tokens`, else its `timings.predicted_n`, else (no `data:` lines) the
/// non-stream JSON's `usage.completion_tokens`.
pub fn count_completion_tokens(body_tail: &[u8]) -> Option<u64> {
    let text = String::from_utf8_lossy(body_tail);
    let mut saw_data = false;
    for line in text.lines().rev() {
        let Some(data) = line.trim_start().strip_prefix("data:") else {
            continue;
        };
        saw_data = true;
        // `[DONE]` and a line the tail cut in two don't parse.
        let Ok(json) = serde_json::from_str::<Value>(data.trim()) else {
            continue;
        };
        if let Some(n) = json["usage"]["completion_tokens"]
            .as_u64()
            .or_else(|| json["timings"]["predicted_n"].as_u64())
        {
            return Some(n);
        }
    }
    if saw_data {
        return None;
    }
    let json: Value = serde_json::from_slice(body_tail.trim_ascii()).ok()?;
    json["usage"]["completion_tokens"].as_u64()
}

/// One SSE event carrying an OpenAI-shaped error, `data: {"error":{…}}` and a blank line.
pub fn sse_error_event(code: &str, message: &str) -> Bytes {
    let event = json!({ "error": { "code": code, "message": message, "type": "server_error" } });
    Bytes::from(format!("data: {event}\n\n"))
}

/// An OpenAI-shaped error answer, `{"error":{"message","type","code"}}`.
pub(crate) fn error_response(status: StatusCode, code: &str, message: &str) -> Response<Body> {
    let kind = if status.is_client_error() {
        "invalid_request_error"
    } else {
        "server_error"
    };
    let body = json!({ "error": { "message": message, "type": kind, "code": code } });
    let mut resp = Response::new(Body::from(body.to_string()));
    *resp.status_mut() = status;
    resp.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    resp
}

/// 413 when a request body went over `BODY_LIMIT`, else 400 (the client broke off).
pub(crate) fn body_error(e: &(dyn StdError + 'static)) -> Response<Body> {
    let mut cause = Some(e);
    while let Some(err) = cause {
        if err.is::<LengthLimitError>() {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "request_too_large",
                "The request body is over 4 MiB.",
            );
        }
        cause = err.source();
    }
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        "The request body could not be read.",
    )
}

/// Hop-by-hop headers (RFC 9110 §7.6.1) are never forwarded.
fn is_hop_by_hop(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

/// Removes the hop-by-hop headers, the ones `Connection` names, and those `also` picks.
fn strip_headers(headers: &mut HeaderMap, also: impl Fn(&HeaderName) -> bool) {
    let named: Vec<HeaderName> = headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|name| HeaderName::from_bytes(name.trim().as_bytes()).ok())
        .collect();
    let drop: Vec<HeaderName> = headers
        .keys()
        .filter(|name| is_hop_by_hop(name) || also(name))
        .cloned()
        .chain(named)
        .collect();
    for name in drop {
        headers.remove(name);
    }
}

/// The request to send upstream: the client's method, path and headers without its credentials,
/// cookies, `Host`, length and hop-by-hop headers; then `host`, and `Authorization` for `bearer`.
pub(crate) fn upstream_request(
    parts: &Parts,
    body: Bytes,
    host: &str,
    bearer: Option<&str>,
) -> Request<Full<Bytes>> {
    let mut headers = parts.headers.clone();
    strip_headers(&mut headers, |name| {
        [AUTHORIZATION, HOST, COOKIE, CONTENT_LENGTH, EXPECT].contains(name)
    });
    if let Ok(host) = HeaderValue::from_str(host) {
        headers.insert(HOST, host);
    }
    if let Some(key) = bearer
        && let Ok(mut value) = HeaderValue::from_str(&format!("Bearer {key}"))
    {
        value.set_sensitive(true);
        headers.insert(AUTHORIZATION, value);
    }
    let path = parts.uri.path_and_query().map_or("/", |pq| pq.as_str());
    let mut req = Request::new(Full::new(body));
    *req.method_mut() = parts.method.clone();
    *req.uri_mut() = path.parse().unwrap_or_else(|_| Uri::from_static("/"));
    *req.headers_mut() = headers;
    req
}

/// Called once when a relayed body ends cleanly, with its completion tokens.
pub(crate) type OnEnd = Box<dyn FnOnce(Option<u64>) + Send>;

/// `resp` with its body streamed through as it arrives, holding `guard` until the body is done.
/// A body that breaks off ends with `sse_error_event("upstream_failed", …)`. Upstream hop-by-hop,
/// CORS and load headers are dropped.
pub(crate) fn relay(
    resp: Response<Incoming>,
    guard: Option<LoadGuard>,
    on_end: Option<OnEnd>,
) -> Response<Body> {
    let (mut parts, inner) = resp.into_parts();
    strip_headers(&mut parts.headers, |name| {
        name.as_str() == LOAD_HEADER || name.as_str().starts_with("access-control-")
    });
    let body = Relay {
        inner,
        tail: Vec::new(),
        done: false,
        on_end,
        _guard: guard,
    };
    Response::from_parts(parts, Body::new(body))
}

struct Relay {
    inner: Incoming,
    tail: Vec<u8>,
    done: bool,
    on_end: Option<OnEnd>,
    _guard: Option<LoadGuard>,
}

impl Relay {
    fn keep(&mut self, data: &[u8]) {
        self.tail.extend_from_slice(data);
        if self.tail.len() > 2 * TAIL {
            let cut = self.tail.len() - TAIL;
            self.tail.drain(..cut);
        }
    }

    /// The body ended cleanly: `on_end` gets its completion tokens, once.
    fn finish(&mut self) {
        self.done = true;
        if let Some(on_end) = self.on_end.take() {
            let start = self.tail.len().saturating_sub(TAIL);
            on_end(count_completion_tokens(&self.tail[start..]));
        }
    }
}

impl HttpBody for Relay {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        let this = self.get_mut();
        if this.done {
            return Poll::Ready(None);
        }
        loop {
            match ready!(Pin::new(&mut this.inner).poll_frame(cx)) {
                Some(Ok(frame)) => {
                    // Trailers are dropped.
                    if let Ok(data) = frame.into_data() {
                        this.keep(&data);
                        // A body with a Content-Length (a non-stream answer) ends with its last
                        // bytes: hyper writes them and never polls for the end.
                        if this.inner.is_end_stream() {
                            this.finish();
                        }
                        return Poll::Ready(Some(Ok(Frame::data(data))));
                    }
                }
                Some(Err(e)) => {
                    log::debug!("upstream body broke off: {e}");
                    this.done = true;
                    this.on_end = None;
                    let event = sse_error_event(UPSTREAM_FAILED, WENT_AWAY);
                    return Poll::Ready(Some(Ok(Frame::data(event))));
                }
                None => {
                    this.finish();
                    return Poll::Ready(None);
                }
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.done
    }
}

/// How `serve_peer_http_opts` treats a chat request while a request is already in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeerHttpOpts {
    /// Answer 503 `busy` (an internet copy: the requester moves on to another copy); otherwise
    /// `llama-server` queues it (a split loom's head, lan or internet, serves every member).
    pub refuse_when_busy: bool,
}

struct PeerCtx {
    upstream_port: u16,
    upstream_key: String,
    meter: Arc<LoadMeter>,
    opts: PeerHttpOpts,
    on_served: Box<dyn Fn(u64) + Send + Sync>,
}

/// Serves a peer's `ALPN_HTTP` stream while this machine serves the loom, refusing when busy.
pub async fn serve_peer_http(
    s: BiStream,
    upstream_port: u16,
    upstream_key: String,
    meter: Arc<LoadMeter>,
    on_served: impl Fn(u64) + Send + Sync + 'static,
) {
    let opts = PeerHttpOpts {
        refuse_when_busy: true,
    };
    serve_peer_http_opts(s, upstream_port, upstream_key, meter, opts, on_served).await;
}

/// HTTP/1.1 on `s`: `GET /shareloom/status` and `POST /v1/chat/completions` (forwarded to the
/// `llama-server` on `upstream_port` with `upstream_key`); every other path is 404. Every answer
/// carries `x-shareloom-load`. `on_served` gets the tokens of each chat answer that completes.
pub async fn serve_peer_http_opts<S: AsyncRead + AsyncWrite + Send + Unpin + 'static>(
    s: S,
    upstream_port: u16,
    upstream_key: String,
    meter: Arc<LoadMeter>,
    opts: PeerHttpOpts,
    on_served: impl Fn(u64) + Send + Sync + 'static,
) {
    let ctx = Arc::new(PeerCtx {
        upstream_port,
        upstream_key,
        meter,
        opts,
        on_served: Box::new(on_served),
    });
    let service = hyper::service::service_fn(move |req: Request<Incoming>| {
        let ctx = ctx.clone();
        async move { Ok::<_, Infallible>(peer_request(&ctx, req).await) }
    });
    if let Err(e) = hyper::server::conn::http1::Builder::new()
        .serve_connection(TokioIo::new(s), service)
        .await
    {
        log::debug!("peer http connection: {e}");
    }
}

async fn peer_request(ctx: &Arc<PeerCtx>, req: Request<Incoming>) -> Response<Body> {
    let mut resp = match (req.method(), req.uri().path()) {
        (&Method::GET, STATUS_PATH) => peer_status(&ctx.meter),
        (&Method::POST, CHAT_PATH) => peer_chat(ctx, req).await,
        _ => error_response(StatusCode::NOT_FOUND, "not_found", "Not found."),
    };
    let load = ctx.meter.load(Instant::now());
    if let Ok(value) = HeaderValue::from_str(&format!("{load:.1}")) {
        resp.headers_mut().insert(LOAD_HEADER, value);
    }
    resp
}

fn peer_status(meter: &LoadMeter) -> Response<Body> {
    let status = PeerStatus {
        state: LoomState::Serving,
        load: meter.load(Instant::now()),
        engine: ENGINE_BUILD.into(),
    };
    let body = serde_json::to_string(&status).unwrap_or_default();
    let mut resp = Response::new(Body::from(body));
    resp.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    resp
}

async fn peer_chat(ctx: &Arc<PeerCtx>, req: Request<Incoming>) -> Response<Body> {
    if ctx.opts.refuse_when_busy && ctx.meter.busy() {
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            BUSY,
            "This machine is busy.",
        );
    }
    let guard = ctx.meter.begin(Instant::now());
    let (parts, body) = req.into_parts();
    let body = match Limited::new(body, BODY_LIMIT).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(e) => return body_error(&*e),
    };
    let tcp = match TcpStream::connect((Ipv4Addr::LOCALHOST, ctx.upstream_port)).await {
        Ok(tcp) => tcp,
        Err(e) => {
            log::debug!("llama-server on port {}: {e}", ctx.upstream_port);
            return error_response(StatusCode::BAD_GATEWAY, UPSTREAM_FAILED, WENT_AWAY);
        }
    };
    let _ = tcp.set_nodelay(true);
    let host = format!("127.0.0.1:{}", ctx.upstream_port);
    let upstream = upstream_request(&parts, body, &host, Some(&ctx.upstream_key));
    match forward(Box::new(tcp), upstream).await {
        Ok(resp) => {
            let on_end = resp.status().is_success().then(|| {
                let ctx = ctx.clone();
                Box::new(move |tokens: Option<u64>| (ctx.on_served)(tokens.unwrap_or(0))) as OnEnd
            });
            relay(resp, Some(guard), on_end)
        }
        Err(e) => {
            log::debug!("llama-server on port {}: {e}", ctx.upstream_port);
            error_response(StatusCode::BAD_GATEWAY, UPSTREAM_FAILED, WENT_AWAY)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_tokens_from_final_usage_chunk() {
        let tail = concat!(
            "ntent\":\"cut off by the tail\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],",
            "\"usage\":{\"completion_tokens\":42,\"prompt_tokens\":5},",
            "\"timings\":{\"predicted_n\":41}}\n\n",
            "data: [DONE]\n\n",
        );
        assert_eq!(count_completion_tokens(tail.as_bytes()), Some(42));
    }

    #[test]
    fn counts_tokens_from_timings_when_no_usage() {
        let tail = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],",
            "\"timings\":{\"predicted_n\":17}}\r\n\r\n",
            "data: [DONE]\r\n\r\n",
        );
        assert_eq!(count_completion_tokens(tail.as_bytes()), Some(17));
        let no_count = "data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\ndata: [DONE]\n\n";
        assert_eq!(count_completion_tokens(no_count.as_bytes()), None);
    }

    #[test]
    fn counts_tokens_from_non_stream_json() {
        let body = concat!(
            "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"Hi\"}}],",
            "\"usage\":{\"completion_tokens\":9,\"prompt_tokens\":3,\"total_tokens\":12}}",
        );
        assert_eq!(count_completion_tokens(body.as_bytes()), Some(9));
        assert_eq!(count_completion_tokens(b""), None);
        assert_eq!(count_completion_tokens(b"{\"truncated\":"), None);
    }

    /// A `llama-server` stand-in on loopback that answers every request with `body`, with a fixed
    /// Content-Length, as `llama-server` sends a non-stream answer.
    async fn upstream_answering(body: &'static str) -> u16 {
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                let service =
                    hyper::service::service_fn(move |_req: Request<Incoming>| async move {
                        Ok::<_, Infallible>(Response::new(Full::new(Bytes::from_static(
                            body.as_bytes(),
                        ))))
                    });
                tokio::spawn(
                    hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(tcp), service),
                );
            }
        });
        port
    }

    #[tokio::test]
    async fn peer_chat_counts_a_non_stream_answer() {
        let answer = concat!(
            "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"Hi\"}}],",
            "\"usage\":{\"completion_tokens\":9,\"prompt_tokens\":3,\"total_tokens\":12}}",
        );
        let port = upstream_answering(answer).await;
        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let served = Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = served.clone();
        tokio::spawn(serve_peer_http_opts(
            server_io,
            port,
            "sl-local-key".into(),
            Arc::new(LoadMeter::new()),
            PeerHttpOpts {
                refuse_when_busy: false,
            },
            move |tokens| record.lock().unwrap().push(tokens),
        ));
        let (mut send, conn) = hyper::client::conn::http1::handshake(TokioIo::new(client_io))
            .await
            .unwrap();
        tokio::spawn(conn);
        let req = Request::post(CHAT_PATH)
            .header(HOST, "shareloom")
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(
                b"{\"stream\":false,\"messages\":[]}",
            )))
            .unwrap();
        let resp = send.send_request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body, answer.as_bytes());
        for _ in 0..100 {
            if !served.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(*served.lock().unwrap(), [9], "the answer counts as served");
    }

    #[test]
    fn sse_error_event_is_one_openai_shaped_event() {
        let event = sse_error_event("upstream_failed", "The serving machine went away.");
        let text = std::str::from_utf8(&event).unwrap();
        let json = text
            .strip_prefix("data: ")
            .and_then(|t| t.strip_suffix("\n\n"))
            .unwrap();
        let json: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(json["error"]["code"], "upstream_failed");
        assert_eq!(json["error"]["message"], "The serving machine went away.");
        assert_eq!(json["error"]["type"], "server_error");
    }
}

//! Google sign-in for installed apps: the system browser, a loopback redirect and PKCE (RFC 7636).
//! The core returns Google's ID token; the webview signs in to Firebase with it.

use std::io;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::JoinSet;

use crate::error::CommandError;
use crate::tray;

pub const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
/// How long a sign-in waits for the browser to come back.
pub const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);

/// How long one loopback connection may take to send its request head. Browsers open idle
/// speculative connections; each is read in its own task, so this only bounds how long one lingers.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
/// The most of a request head the loopback listener reads.
const MAX_REQUEST_HEAD: u64 = 8 * 1024;
/// The token request's own timeout; the sign-in timeout covers only the wait for the browser.
const TOKEN_TIMEOUT: Duration = Duration::from_secs(30);

const SIGNED_IN: &str = "You’re signed in to Shareloom. You can close this tab.";
const NOT_FINISHED: &str = "Sign-in didn’t finish. Go back to Shareloom and try again.";
const NOT_FOUND: &str = "Not found.";

/// The Google OAuth client of type "Desktop app". Google treats its secret as non-confidential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleClient {
    pub client_id: String,
    pub client_secret: String,
}

impl GoogleClient {
    /// The client this build was made with (`SHARELOOM_GOOGLE_*`, forwarded by `build.rs`).
    pub fn from_build_env() -> Option<Self> {
        client_from(
            option_env!("SHARELOOM_GOOGLE_CLIENT_ID"),
            option_env!("SHARELOOM_GOOGLE_CLIENT_SECRET"),
        )
    }
}

/// `None` when either value is missing or empty.
fn client_from(id: Option<&str>, secret: Option<&str>) -> Option<GoogleClient> {
    let client_id = id.filter(|v| !v.is_empty())?;
    let client_secret = secret.filter(|v| !v.is_empty())?;
    Some(GoogleClient {
        client_id: client_id.to_owned(),
        client_secret: client_secret.to_owned(),
    })
}

#[derive(Debug, thiserror::Error)]
pub enum GoogleError {
    #[error("Google sign-in isn't set up in this build.")]
    NotConfigured,
    #[error("Google sign-in was cancelled.")]
    Cancelled,
    #[error("Google sign-in timed out.")]
    Timeout,
    #[error("Google sign-in was declined.")]
    AccessDenied,
    #[error("Couldn't open the browser: {0}")]
    Browser(String),
    #[error("Google didn't accept the sign-in ({0}).")]
    TokenExchange(String),
    #[error("Couldn't reach Google: {0}")]
    Network(String),
    #[error(transparent)]
    Io(#[from] io::Error),
}

impl GoogleError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured => "google/not-configured",
            Self::Cancelled => "google/cancelled",
            Self::Timeout => "google/timeout",
            Self::AccessDenied => "google/access-denied",
            Self::Browser(_) => "google/browser",
            Self::TokenExchange(_) => "google/token-exchange",
            Self::Network(_) => "google/network",
            Self::Io(_) => "io",
        }
    }
}

impl From<GoogleError> for CommandError {
    fn from(e: GoogleError) -> Self {
        Self::new(e.code(), e.to_string())
    }
}

pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

/// A fresh PKCE pair: the verifier is base64url (no padding) of 32 random bytes, 43 characters.
pub fn pkce() -> Pkce {
    let verifier = random_token();
    let challenge = challenge_for(&verifier);
    Pkce {
        verifier,
        challenge,
    }
}

/// The S256 challenge: base64url (no padding) of the verifier's SHA-256.
pub fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// The `state` that ties the browser's callback to this flow.
pub fn random_state() -> String {
    random_token()
}

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the OS random source failed");
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn authorization_url(
    client: &GoogleClient,
    redirect_uri: &str,
    challenge: &str,
    state: &str,
) -> String {
    let mut url = url::Url::parse(AUTH_URL).expect("AUTH_URL is a valid URL");
    url.query_pairs_mut()
        .append_pair("client_id", &client.client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", "openid email profile")
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state)
        .append_pair("prompt", "select_account");
    url.into()
}

/// What one request to the loopback listener means for the flow.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Callback {
    Code(String),
    Denied,
    /// Not this flow's callback: another path, a wrong or missing `state`, or not a GET.
    Ignore,
}

/// Reads a request line such as `GET /?state=…&code=4%2F0A… HTTP/1.1`. Values are percent-decoded.
pub fn parse_callback(request_line: &str, state: &str) -> Callback {
    let mut parts = request_line.split_whitespace();
    let (Some("GET"), Some(target)) = (parts.next(), parts.next()) else {
        return Callback::Ignore;
    };
    // Only origin-form targets: anything else could reparse as another host or port.
    if !target.starts_with('/') {
        return Callback::Ignore;
    }
    let Ok(url) = url::Url::parse(&format!("http://127.0.0.1{target}")) else {
        return Callback::Ignore;
    };
    if url.path() != "/" {
        return Callback::Ignore;
    }
    let (mut got_state, mut code, mut error) = (None, None, None);
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "state" => got_state = Some(value.into_owned()),
            "code" => code = Some(value.into_owned()),
            "error" => error = Some(value.into_owned()),
            _ => {}
        }
    }
    if got_state.as_deref() != Some(state) {
        return Callback::Ignore;
    }
    match (code, error) {
        (_, Some(_)) => Callback::Denied,
        (Some(code), None) if !code.is_empty() => Callback::Code(code),
        _ => Callback::Ignore,
    }
}

/// Answers loopback requests until this flow's callback arrives. Every connection is read in its own
/// task, so an idle one (a browser's speculative connection) never holds up the others. Dropping the
/// future aborts the connection tasks with it.
pub async fn wait_for_code(listener: TcpListener, state: &str) -> Result<String, GoogleError> {
    let state: Arc<str> = state.into();
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = accepted?;
                connections.spawn(answer(stream, Arc::clone(&state)));
            }
            Some(answered) = connections.join_next() => {
                if let Ok(Some(outcome)) = answered {
                    return outcome;
                }
            }
        }
    }
}

/// Reads one request and answers it with a small page. `None` unless it was this flow's callback.
async fn answer(mut stream: TcpStream, state: Arc<str>) -> Option<Result<String, GoogleError>> {
    let request_line = tokio::time::timeout(REQUEST_TIMEOUT, read_request_head(&mut stream))
        .await
        .ok()?
        .ok()?;
    let (status, message, outcome) = match parse_callback(&request_line, &state) {
        Callback::Code(code) => ("200 OK", SIGNED_IN, Some(Ok(code))),
        Callback::Denied => ("200 OK", NOT_FINISHED, Some(Err(GoogleError::AccessDenied))),
        Callback::Ignore => ("404 Not Found", NOT_FOUND, None),
    };
    // The callback counts even if the browser has gone before it gets the page.
    let _ = stream.write_all(page(status, message).as_bytes()).await;
    let _ = stream.shutdown().await;
    outcome
}

/// Returns the request line, reading the headers after it too: closing a socket with unread
/// data resets it, and the browser may then show an error instead of the page.
async fn read_request_head(stream: &mut TcpStream) -> io::Result<String> {
    let mut reader = BufReader::new(stream.take(MAX_REQUEST_HEAD));
    let mut request_line = String::new();
    reader.read_line(&mut request_line).await?;
    let mut header = String::new();
    loop {
        header.clear();
        if reader.read_line(&mut header).await? == 0 || header.trim().is_empty() {
            return Ok(request_line);
        }
    }
}

fn page(status: &str, message: &str) -> String {
    let body = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Shareloom</title></head>\
         <body style=\"font-family: system-ui, sans-serif; margin: 4rem; text-align: center\"><p>{message}</p></body></html>"
    );
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

#[derive(Deserialize)]
struct TokenReply {
    id_token: Option<String>,
    error: Option<String>,
}

/// Trades the authorization code for tokens and returns the ID token.
pub async fn exchange_code(
    http: &reqwest::Client,
    token_url: &str,
    client: &GoogleClient,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
) -> Result<String, GoogleError> {
    let response = http
        .post(token_url)
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("client_id", &client.client_id),
            ("client_secret", &client.client_secret),
            ("code_verifier", verifier),
            ("redirect_uri", redirect_uri),
        ])
        .send()
        .await
        .map_err(|e| GoogleError::Network(e.to_string()))?;
    let status = response.status();
    match response.json::<TokenReply>().await {
        Ok(TokenReply {
            id_token: Some(id_token),
            ..
        }) if status.is_success() => Ok(id_token),
        Ok(TokenReply {
            error: Some(error), ..
        }) => Err(GoogleError::TokenExchange(error)),
        _ => Err(GoogleError::TokenExchange(format!("HTTP {status}"))),
    }
}

/// The whole flow: a loopback listener, the browser, the callback, then the token exchange.
/// Ends with `Cancelled` when `cancel` receives, and with `Timeout` after `timeout`. A dropped
/// sender cancels nothing.
pub async fn sign_in(
    client: &GoogleClient,
    open: impl FnOnce(&str) -> Result<(), GoogleError>,
    mut cancel: oneshot::Receiver<()>,
    timeout: Duration,
) -> Result<String, GoogleError> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let redirect_uri = format!("http://127.0.0.1:{}", listener.local_addr()?.port());
    let Pkce {
        verifier,
        challenge,
    } = pkce();
    let state = random_state();
    open(&authorization_url(
        client,
        &redirect_uri,
        &challenge,
        &state,
    ))?;

    let code = tokio::select! {
        code = wait_for_code(listener, &state) => code?,
        Ok(()) = &mut cancel => return Err(GoogleError::Cancelled),
        () = tokio::time::sleep(timeout) => return Err(GoogleError::Timeout),
    };

    let http = reqwest::Client::builder()
        .timeout(TOKEN_TIMEOUT)
        .build()
        .map_err(|e| GoogleError::Network(e.to_string()))?;
    exchange_code(&http, TOKEN_URL, client, &code, &verifier, &redirect_uri).await
}

/// The cancel handle of the sign-in in progress, if any. Managed state.
#[derive(Default)]
pub struct GoogleSignIn {
    pub cancel: Mutex<Option<oneshot::Sender<()>>>,
}

impl GoogleSignIn {
    /// Starts a flow: cancels the one in progress and stores the new flow's sender.
    fn start(&self) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        let previous = self
            .cancel
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .replace(tx);
        if let Some(previous) = previous {
            let _ = previous.send(());
        }
        rx
    }

    /// Called once a flow's receiver is gone. Clears the slot only when it holds that flow's
    /// sender: a cancelled flow ends after its successor has stored its own, which must stay.
    fn finish(&self) {
        let mut slot = self.cancel.lock().unwrap_or_else(PoisonError::into_inner);
        if slot.as_ref().is_some_and(|tx| tx.is_closed()) {
            slot.take();
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleIdToken {
    pub id_token: String,
}

/// Signs in with Google in the system browser and returns the ID token. A second call cancels
/// the first, which then fails with `google/cancelled`.
#[tauri::command]
pub async fn google_sign_in<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, GoogleSignIn>,
) -> Result<GoogleIdToken, CommandError> {
    let client = GoogleClient::from_build_env().ok_or(GoogleError::NotConfigured)?;
    let cancel = state.start();
    let open = |url: &str| {
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|e| GoogleError::Browser(e.to_string()))
    };
    // `sign_in` consumes the receiver, so it is gone by the time `finish` runs.
    let result = sign_in(&client, open, cancel, SIGN_IN_TIMEOUT).await;
    state.finish();
    let id_token = result?;
    tray::show_main(&app);
    Ok(GoogleIdToken { id_token })
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::net::SocketAddr;
    use std::time::Duration;

    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::oneshot;
    use tokio::task::JoinHandle;

    use super::*;
    use crate::error::CommandError;

    fn test_client() -> GoogleClient {
        GoogleClient {
            client_id: "id.apps.googleusercontent.com".into(),
            client_secret: "secret".into(),
        }
    }

    /// Sends one GET to the loopback listener, the way a browser would, and returns the whole response.
    async fn get(addr: SocketAddr, target: &str) -> String {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let request = format!("GET {target} HTTP/1.1\r\nHost: {addr}\r\nAccept: text/html\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        response
    }

    async fn loopback() -> (TcpListener, SocketAddr) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        (listener, addr)
    }

    /// A token endpoint that answers one request with `status` and `body`, and hands back the
    /// request line and the form pairs it received.
    async fn fake_token_server(
        status: &'static str,
        body: &'static str,
    ) -> (String, JoinHandle<(String, Vec<(String, String)>)>) {
        let (listener, addr) = loopback().await;
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut request_line = String::new();
            reader.read_line(&mut request_line).await.unwrap();
            let mut content_length = 0;
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).await.unwrap();
                let header = header.trim_end();
                if header.is_empty() {
                    break;
                }
                if let Some((name, value)) = header.split_once(':')
                    && name.eq_ignore_ascii_case("content-length")
                {
                    content_length = value.trim().parse().unwrap();
                }
            }
            let mut form = vec![0; content_length];
            reader.read_exact(&mut form).await.unwrap();
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            reader
                .get_mut()
                .write_all(response.as_bytes())
                .await
                .unwrap();
            let pairs = url::form_urlencoded::parse(&form).into_owned().collect();
            (request_line, pairs)
        });
        (format!("http://{addr}/token"), server)
    }

    /// A client that never goes through a system proxy, so the fake servers on 127.0.0.1 are reached directly.
    fn direct_http() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    #[test]
    fn pkce_matches_rfc7636_appendix_b() {
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn verifier_is_43_url_safe_chars() {
        let Pkce {
            verifier,
            challenge,
        } = pkce();
        assert_eq!(verifier.len(), 43);
        assert!(
            verifier
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
            "{verifier}"
        );
        assert_eq!(challenge, challenge_for(&verifier));
        assert_ne!(verifier, pkce().verifier);
        assert_ne!(random_state(), random_state());
    }

    #[test]
    fn authorization_url_has_pkce_and_loopback() {
        let url = authorization_url(
            &test_client(),
            "http://127.0.0.1:4567",
            "the-challenge",
            "the-state",
        );
        let url = url::Url::parse(&url).unwrap();
        assert_eq!(
            url[..url::Position::AfterPath],
            *"https://accounts.google.com/o/oauth2/v2/auth"
        );
        let pairs: HashMap<String, String> = url.query_pairs().into_owned().collect();
        let expected: HashMap<String, String> = [
            ("client_id", "id.apps.googleusercontent.com"),
            ("redirect_uri", "http://127.0.0.1:4567"),
            ("response_type", "code"),
            ("scope", "openid email profile"),
            ("code_challenge", "the-challenge"),
            ("code_challenge_method", "S256"),
            ("state", "the-state"),
            ("prompt", "select_account"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        assert_eq!(pairs, expected);
        assert!(!url.as_str().contains("secret"));
    }

    #[test]
    fn parse_callback_cases() {
        assert_eq!(
            parse_callback("GET /?state=s&code=c HTTP/1.1", "s"),
            Callback::Code("c".into())
        );
        assert_eq!(
            parse_callback("GET /?state=s&code=4%2F0Ab-x_Y HTTP/1.1", "s"),
            Callback::Code("4/0Ab-x_Y".into())
        );
        assert_eq!(
            parse_callback("GET /?state=s&error=access_denied HTTP/1.1", "s"),
            Callback::Denied
        );
        assert_eq!(
            parse_callback("GET /favicon.ico HTTP/1.1", "s"),
            Callback::Ignore
        );
        assert_eq!(
            parse_callback("GET /?state=other&code=c HTTP/1.1", "s"),
            Callback::Ignore
        );
    }

    #[tokio::test]
    async fn listener_returns_the_code_after_ignoring_strays() {
        let (listener, addr) = loopback().await;
        let waiting = tokio::spawn(wait_for_code(listener, "s"));

        assert!(get(addr, "/favicon.ico").await.starts_with("HTTP/1.1 404"));
        assert!(
            get(addr, "/?state=other&code=x")
                .await
                .starts_with("HTTP/1.1 404")
        );
        let page = get(addr, "/?state=s&code=c").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert!(page.contains("You’re signed in to Shareloom. You can close this tab."));

        assert_eq!(waiting.await.unwrap().unwrap(), "c");
    }

    #[tokio::test]
    async fn listener_is_not_blocked_by_an_idle_connection() {
        let (listener, addr) = loopback().await;
        let waiting = tokio::spawn(wait_for_code(listener, "s"));

        // A browser's speculative connection: open, and never send a request line.
        let _idle = TcpStream::connect(addr).await.unwrap();
        let code = tokio::time::timeout(Duration::from_secs(2), async {
            get(addr, "/?state=s&code=c").await;
            waiting.await.unwrap()
        })
        .await
        .expect("the idle connection blocked the callback");
        assert_eq!(code.unwrap(), "c");
    }

    #[tokio::test]
    async fn listener_reports_access_denied() {
        let (listener, addr) = loopback().await;
        let waiting = tokio::spawn(wait_for_code(listener, "s"));

        let page = get(addr, "/?state=s&error=access_denied").await;
        assert!(page.contains("Sign-in didn’t finish. Go back to Shareloom and try again."));
        assert!(matches!(
            waiting.await.unwrap(),
            Err(GoogleError::AccessDenied)
        ));
    }

    #[tokio::test]
    async fn exchange_posts_pkce_fields_and_returns_the_id_token() {
        let (token_url, server) =
            fake_token_server("200 OK", r#"{"id_token":"tok","access_token":"at"}"#).await;
        let token = exchange_code(
            &direct_http(),
            &token_url,
            &test_client(),
            "4/0Ab-x_Y",
            "the-verifier",
            "http://127.0.0.1:4567",
        )
        .await
        .unwrap();
        assert_eq!(token, "tok");

        let (request_line, mut pairs) = server.await.unwrap();
        assert!(request_line.starts_with("POST /token "), "{request_line}");
        pairs.sort();
        let mut expected: Vec<(String, String)> = [
            ("client_id", "id.apps.googleusercontent.com"),
            ("client_secret", "secret"),
            ("code", "4/0Ab-x_Y"),
            ("code_verifier", "the-verifier"),
            ("grant_type", "authorization_code"),
            ("redirect_uri", "http://127.0.0.1:4567"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        expected.sort();
        assert_eq!(pairs, expected);
    }

    #[tokio::test]
    async fn exchange_error_is_token_exchange() {
        let (token_url, server) =
            fake_token_server("400 Bad Request", r#"{"error":"invalid_grant"}"#).await;
        let error = exchange_code(
            &direct_http(),
            &token_url,
            &test_client(),
            "c",
            "v",
            "http://127.0.0.1:4567",
        )
        .await
        .unwrap_err();
        assert!(matches!(error, GoogleError::TokenExchange(_)), "{error:?}");
        assert_eq!(CommandError::from(error).code, "google/token-exchange");
        server.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn sign_in_times_out() {
        // The sender is dropped at once: a dropped sender must not look like a cancel.
        let (_, cancel) = oneshot::channel();
        let result = sign_in(&test_client(), |_| Ok(()), cancel, SIGN_IN_TIMEOUT).await;
        assert!(matches!(result, Err(GoogleError::Timeout)), "{result:?}");
        assert_eq!(
            CommandError::from(GoogleError::Timeout).code,
            "google/timeout"
        );
    }

    #[tokio::test]
    async fn sign_in_is_cancelled() {
        let (tx, cancel) = oneshot::channel();
        let open = move |url: &str| {
            assert!(url.starts_with(AUTH_URL));
            tx.send(()).unwrap();
            Ok(())
        };
        let result = sign_in(&test_client(), open, cancel, SIGN_IN_TIMEOUT).await;
        assert!(matches!(result, Err(GoogleError::Cancelled)), "{result:?}");
        assert_eq!(
            CommandError::from(GoogleError::Cancelled).code,
            "google/cancelled"
        );
    }

    #[tokio::test]
    async fn sign_in_fails_when_the_browser_does_not_open() {
        let (_tx, cancel) = oneshot::channel();
        let open = |_: &str| Err(GoogleError::Browser("no browser".into()));
        let result = sign_in(&test_client(), open, cancel, SIGN_IN_TIMEOUT).await;
        let error = result.unwrap_err();
        assert_eq!(CommandError::from(error).code, "google/browser");
    }

    #[tokio::test]
    async fn a_second_sign_in_cancels_the_first_and_stays_cancellable() {
        let flows = GoogleSignIn::default();
        let first = flows.start();
        let second = flows.start(); // the second click
        let result = sign_in(&test_client(), |_| Ok(()), first, SIGN_IN_TIMEOUT).await;
        assert!(matches!(result, Err(GoogleError::Cancelled)), "{result:?}");

        // The first flow ends after the second has stored its sender: the slot keeps the second's.
        flows.finish();
        let _third = flows.start();
        assert_eq!(
            second.await,
            Ok(()),
            "the second flow must stay cancellable"
        );
    }

    #[test]
    fn a_finished_flow_clears_its_own_sender() {
        let flows = GoogleSignIn::default();
        drop(flows.start());
        flows.finish();
        assert!(flows.cancel.lock().unwrap().is_none());
    }

    #[test]
    fn missing_client_is_not_configured() {
        assert_eq!(client_from(None, Some("s")), None);
        assert_eq!(client_from(Some(""), Some("s")), None);
        assert_eq!(client_from(Some("i"), None), None);
        assert_eq!(client_from(Some("i"), Some("")), None);
        assert_eq!(
            client_from(Some("i"), Some("s")),
            Some(GoogleClient {
                client_id: "i".into(),
                client_secret: "s".into(),
            })
        );
        assert_eq!(
            CommandError::from(GoogleError::NotConfigured).code,
            "google/not-configured"
        );
    }

    #[test]
    fn error_codes() {
        let codes = [
            (GoogleError::AccessDenied, "google/access-denied"),
            (GoogleError::Network("down".into()), "google/network"),
            (GoogleError::Io(std::io::Error::other("disk")), "io"),
        ];
        for (error, code) in codes {
            assert_eq!(CommandError::from(error).code, code);
        }
    }

    #[test]
    fn id_token_serialises_as_camel_case() {
        let token = GoogleIdToken {
            id_token: "tok".into(),
        };
        assert_eq!(
            serde_json::to_value(token).unwrap(),
            serde_json::json!({ "idToken": "tok" })
        );
    }
}

//! Resumable, verified model downloads (`runtime::models`) against local servers: wiremock serves a
//! deterministic 3 MiB body in one piece and honours `Range`; a small axum server streams the same
//! body slowly, for the tests that need it to arrive over time.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use sha2::{Digest, Sha256};
use shareloom_app_lib::runtime::catalogue::{CatalogueModel, model};
use shareloom_app_lib::runtime::models::{DownloadError, ModelStore, download_verified};
use tokio_util::sync::CancellationToken;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

const LEN: usize = 3 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;
const CHUNK: usize = 64 * 1024;

fn body() -> Vec<u8> {
    (0..LEN)
        .map(|i| (i % 251) as u8 ^ (i >> 16) as u8)
        .collect()
}

fn sha_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn plenty(_: &Path) -> io::Result<u64> {
    Ok(1 << 50)
}

fn one_mib(_: &Path) -> io::Result<u64> {
    Ok(MIB)
}

/// `n` from a `Range: bytes=n-` header.
fn range_start(headers: &HeaderMap) -> Option<usize> {
    headers
        .get(header::RANGE)?
        .to_str()
        .ok()?
        .strip_prefix("bytes=")?
        .strip_suffix('-')?
        .parse()
        .ok()
}

/// Serves `body`: a `Range` gets 206 with `Content-Range`, or 416 when it starts at or past the end;
/// with `honour_range` false every request gets a 200 with the whole body.
struct Ranged {
    body: Arc<Vec<u8>>,
    honour_range: bool,
}

impl Respond for Ranged {
    fn respond(&self, request: &Request) -> ResponseTemplate {
        let len = self.body.len();
        match range_start(&request.headers).filter(|_| self.honour_range) {
            Some(start) if start >= len => {
                ResponseTemplate::new(416).insert_header("content-range", format!("bytes */{len}"))
            }
            Some(start) => ResponseTemplate::new(206)
                .insert_header("content-range", format!("bytes {start}-{}/{len}", len - 1))
                .set_body_bytes(self.body[start..].to_vec()),
            None => ResponseTemplate::new(200).set_body_bytes(self.body.to_vec()),
        }
    }
}

async fn wiremock_server(honour_range: bool) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(Ranged {
            body: Arc::new(body()),
            honour_range,
        })
        .mount(&server)
        .await;
    server
}

async fn requests(server: &MockServer) -> Vec<Request> {
    server.received_requests().await.unwrap()
}

/// A server that streams `body()` in 64 KiB chunks, 15 ms apart (about 1 s for 3 MiB), honours `Range`
/// like `Ranged`, and counts requests. Returns the model URL and the counter.
async fn slow_server() -> (String, Arc<AtomicUsize>) {
    let count = Arc::new(AtomicUsize::new(0));
    let body = Arc::new(body());
    let app = axum::Router::new().route(
        "/model.gguf",
        axum::routing::get({
            let count = count.clone();
            move |headers: HeaderMap| {
                count.fetch_add(1, Ordering::SeqCst);
                let body = body.clone();
                async move {
                    let start = range_start(&headers).unwrap_or(0);
                    let len = body.len();
                    let rest = len - start;
                    let stream = futures_util::stream::unfold(start, move |at| {
                        let body = body.clone();
                        async move {
                            if at >= len {
                                return None;
                            }
                            tokio::time::sleep(Duration::from_millis(15)).await;
                            let end = (at + CHUNK).min(len);
                            Some((
                                Ok::<_, io::Error>(Bytes::copy_from_slice(&body[at..end])),
                                end,
                            ))
                        }
                    });
                    let mut response = Response::builder()
                        .status(if start > 0 {
                            StatusCode::PARTIAL_CONTENT
                        } else {
                            StatusCode::OK
                        })
                        .header(header::CONTENT_LENGTH, rest);
                    if start > 0 {
                        response = response.header(
                            header::CONTENT_RANGE,
                            format!("bytes {start}-{}/{len}", len - 1),
                        );
                    }
                    response.body(Body::from_stream(stream)).unwrap()
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}/model.gguf"), count)
}

fn test_model(url: &str, sha256: &str) -> CatalogueModel {
    CatalogueModel {
        id: "test-model".into(),
        name: "Test model".into(),
        family: "Test".into(),
        gguf_url: url.into(),
        sha256: sha256.into(),
        size_gb: 0.003,
        layers: 1,
        memory_gb: 0.1,
        license: "MIT".into(),
    }
}

/// `<root>/models` and `<root>/downloads`, as in the app data dir.
struct Dirs {
    _root: tempfile::TempDir,
    models: PathBuf,
    downloads: PathBuf,
}

fn dirs() -> Dirs {
    let root = tempfile::tempdir().unwrap();
    let models = root.path().join("models");
    let downloads = root.path().join("downloads");
    std::fs::create_dir_all(&models).unwrap();
    Dirs {
        _root: root,
        models,
        downloads,
    }
}

impl Dirs {
    fn store(&self, free_space: fn(&Path) -> io::Result<u64>) -> ModelStore {
        ModelStore::new(self.models.clone(), self.downloads.clone(), free_space)
    }
    fn gguf(&self) -> PathBuf {
        self.models.join("test-model.gguf")
    }
    fn part(&self) -> PathBuf {
        self.models.join("test-model.gguf.part")
    }
    fn meta(&self) -> PathBuf {
        self.downloads.join("test-model.json")
    }
}

type Events = Arc<Mutex<Vec<(u64, u64)>>>;

/// Collects every progress event.
fn recorder() -> (Events, impl Fn(u64, u64) + Send + Sync + 'static) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    (events, move |done, total| {
        sink.lock().unwrap().push((done, total))
    })
}

#[tokio::test]
async fn downloads_and_verifies_sha256() {
    let server = wiremock_server(true).await;
    let d = dirs();
    let m = test_model(&format!("{}/model.gguf", server.uri()), &sha_hex(&body()));
    let (events, on_progress) = recorder();
    let path = d
        .store(plenty)
        .ensure(&m, CancellationToken::new(), on_progress)
        .await
        .unwrap();
    assert_eq!(path, d.gguf());
    assert_eq!(sha_hex(&std::fs::read(&path).unwrap()), sha_hex(&body()));
    assert_eq!(
        events.lock().unwrap().last(),
        Some(&(LEN as u64, LEN as u64))
    );
    assert!(!d.part().exists());
}

#[tokio::test]
async fn resumes_from_partial_file_with_range() {
    let server = wiremock_server(true).await;
    let d = dirs();
    std::fs::write(d.part(), &body()[..MIB as usize]).unwrap();
    let m = test_model(&format!("{}/model.gguf", server.uri()), &sha_hex(&body()));
    let (events, on_progress) = recorder();
    d.store(plenty)
        .ensure(&m, CancellationToken::new(), on_progress)
        .await
        .unwrap();
    let received = requests(&server).await;
    assert_eq!(received.len(), 1);
    assert_eq!(received[0].headers.get("range").unwrap(), "bytes=1048576-");
    assert!(events.lock().unwrap()[0].0 >= MIB);
    assert_eq!(sha_hex(&std::fs::read(d.gguf()).unwrap()), sha_hex(&body()));
}

#[tokio::test]
async fn restarts_when_server_ignores_range() {
    let server = wiremock_server(false).await;
    let d = dirs();
    std::fs::write(d.part(), &body()[..MIB as usize]).unwrap();
    let m = test_model(&format!("{}/model.gguf", server.uri()), &sha_hex(&body()));
    d.store(plenty)
        .ensure(&m, CancellationToken::new(), |_, _| {})
        .await
        .unwrap();
    let file = std::fs::read(d.gguf()).unwrap();
    assert_eq!(file.len(), LEN);
    assert_eq!(sha_hex(&file), sha_hex(&body()));
}

#[tokio::test]
async fn verifies_a_whole_part_without_downloading() {
    let server = wiremock_server(true).await;
    let d = dirs();
    let url = format!("{}/model.gguf", server.uri());
    std::fs::write(d.part(), body()).unwrap();
    std::fs::create_dir_all(&d.downloads).unwrap();
    std::fs::write(
        d.meta(),
        serde_json::json!({ "url": url, "total": 3145728 }).to_string(),
    )
    .unwrap();
    let m = test_model(&url, &sha_hex(&body()));
    let result = d
        .store(plenty)
        .ensure(&m, CancellationToken::new(), |_, _| {})
        .await;
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(sha_hex(&std::fs::read(d.gguf()).unwrap()), sha_hex(&body()));
    assert_eq!(requests(&server).await.len(), 0);
}

#[tokio::test]
async fn treats_416_as_complete_part() {
    let server = wiremock_server(true).await;
    let d = dirs();
    std::fs::write(d.part(), body()).unwrap();
    let m = test_model(&format!("{}/model.gguf", server.uri()), &sha_hex(&body()));
    let result = d
        .store(plenty)
        .ensure(&m, CancellationToken::new(), |_, _| {})
        .await;
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(sha_hex(&std::fs::read(d.gguf()).unwrap()), sha_hex(&body()));
    let received = requests(&server).await;
    assert_eq!(received.len(), 1);
    assert_eq!(received[0].headers.get("range").unwrap(), "bytes=3145728-");
}

#[tokio::test]
async fn hash_mismatch_deletes_part_and_errors() {
    let server = wiremock_server(true).await;
    let d = dirs();
    let m = test_model(&format!("{}/model.gguf", server.uri()), &"0".repeat(64));
    let result = d
        .store(plenty)
        .ensure(&m, CancellationToken::new(), |_, _| {})
        .await;
    assert!(
        matches!(result, Err(DownloadError::HashMismatch)),
        "{result:?}"
    );
    assert!(!d.gguf().exists());
    assert!(!d.part().exists());
}

#[tokio::test]
async fn refuses_when_disk_too_small() {
    let server = wiremock_server(true).await;
    let d = dirs();
    let m = test_model(&format!("{}/model.gguf", server.uri()), &sha_hex(&body()));
    let result = d
        .store(one_mib)
        .ensure(&m, CancellationToken::new(), |_, _| {})
        .await;
    assert!(
        matches!(result, Err(DownloadError::NotEnoughDisk { .. })),
        "{result:?}"
    );
    assert_eq!(requests(&server).await.len(), 0);
}

#[tokio::test]
async fn cancel_keeps_part_for_resume() {
    let (url, _) = slow_server().await;
    let d = dirs();
    let cancel = CancellationToken::new();
    let on_first = cancel.clone();
    let result = download_verified(
        &reqwest::Client::new(),
        &url,
        &sha_hex(&body()),
        &d.gguf(),
        &d.meta(),
        plenty,
        cancel,
        move |_, _| on_first.cancel(),
    )
    .await;
    assert!(
        matches!(result, Err(DownloadError::Cancelled)),
        "{result:?}"
    );
    assert!(std::fs::metadata(d.part()).unwrap().len() > 0);
    assert!(!d.gguf().exists());
}

#[tokio::test]
async fn models_dir_holds_only_gguf_and_part() {
    fn names(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect()
    }
    fn model_file(name: &str) -> bool {
        name.ends_with(".gguf") || name.ends_with(".gguf.part")
    }
    let (url, _) = slow_server().await;
    let d = dirs();
    let m = test_model(&url, &sha_hex(&body()));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let during = seen.clone();
    let models = d.models.clone();
    d.store(plenty)
        .ensure(&m, CancellationToken::new(), move |_, _| {
            during.lock().unwrap().extend(names(&models))
        })
        .await
        .unwrap();
    let during = seen.lock().unwrap().clone();
    assert!(!during.is_empty());
    assert!(during.iter().all(|n| model_file(n)), "{during:?}");
    let after = names(&d.models);
    assert_eq!(after, vec!["test-model.gguf".to_owned()]);
}

#[tokio::test]
async fn ensure_with_the_file_on_disk_makes_no_request() {
    let server = wiremock_server(true).await;
    let d = dirs();
    std::fs::write(d.gguf(), b"gguf").unwrap();
    let m = test_model(&format!("{}/model.gguf", server.uri()), &sha_hex(&body()));
    let path = d
        .store(plenty)
        .ensure(&m, CancellationToken::new(), |_, _| {})
        .await
        .unwrap();
    assert_eq!(path, d.gguf());
    assert!(requests(&server).await.is_empty());
}

#[test]
fn delete_removes_file_part_meta_and_leaves_the_rpc_cache() {
    let d = dirs();
    let rpc_cache = d.models.parent().unwrap().join("rpc-cache");
    std::fs::create_dir_all(rpc_cache.join("nested")).unwrap();
    std::fs::write(rpc_cache.join("nested").join("tensors"), [0; 7]).unwrap();
    // An engine-written upload and a pre-seeded file: neither is touched.
    let rpc = rpc_cache.join("rpc");
    std::fs::create_dir_all(&rpc).unwrap();
    std::fs::write(rpc.join("0123456789abcdef"), [0; 5]).unwrap();
    std::fs::write(rpc.join("fedcba9876543210"), [0; 11]).unwrap();
    std::fs::write(rpc.join("seeded.json"), r#"["fedcba9876543210"]"#).unwrap();
    std::fs::create_dir_all(&d.downloads).unwrap();
    std::fs::write(d.gguf(), [0; 100]).unwrap();
    std::fs::write(d.part(), [0; 20]).unwrap();
    std::fs::write(d.meta(), [0; 3]).unwrap();
    let other = d.models.join("other.gguf");
    std::fs::write(&other, [0; 5]).unwrap();
    let store = d.store(plenty);
    assert_eq!(store.delete("test-model").unwrap(), 123); // 100 + 20 + 3: no cache bytes
    assert!(!d.gguf().exists() && !d.part().exists() && !d.meta().exists());
    assert!(rpc_cache.join("nested").exists());
    assert!(rpc.join("0123456789abcdef").exists());
    assert!(rpc.join("fedcba9876543210").exists());
    assert!(other.exists());
    assert_eq!(store.delete("test-model").unwrap(), 0); // missing files are not errors
}

#[tokio::test]
async fn progress_is_throttled() {
    let (url, count) = slow_server().await;
    let d = dirs();
    let m = test_model(&url, &sha_hex(&body()));
    let (events, on_progress) = recorder();
    d.store(plenty)
        .ensure(&m, CancellationToken::new(), on_progress)
        .await
        .unwrap();
    let events = events.lock().unwrap().clone();
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert!(events.len() < 10, "{} events: {events:?}", events.len());
    assert_eq!(events.last(), Some(&(LEN as u64, LEN as u64)));
}

#[tokio::test]
#[ignore = "needs the network"]
async fn real_hf_url_supports_range() {
    let m = model("qwen3-8b-q4km").unwrap();
    let response = reqwest::Client::new()
        .get(&m.gguf_url)
        .header(reqwest::header::RANGE, format!("bytes=0-{}", MIB - 1))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
}

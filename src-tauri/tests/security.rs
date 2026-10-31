//! The security suite on the real engine: what listens, who may connect, where lan traffic goes, what
//! the logs hold, and how fast an empty sync releases the sidecars. Each test starts its machines with
//! `Runtime::start_for_tests` (own dirs, engine copy and key); peers carry an explicit `127.0.0.1`
//! `nodeAddr`, so nothing depends on mDNS. Ignored: they need `npm run sidecars -- --target <host
//! triple>` and download the fixture model (19 MB) once.

mod common;

use std::fs;
use std::io::Write as _;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::StreamExt as _;
use iroh::endpoint::TransportAddrUsage;
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayUrl, SecretKey, TransportAddr};
use serde_json::json;
use shareloom_app_lib::machine::identity;
use shareloom_app_lib::runtime::catalogue::CatalogueModel;
use shareloom_app_lib::runtime::engine::ENGINE_BUILD;
use shareloom_app_lib::runtime::supervisor::{Runtime, TestDirs};
use shareloom_app_lib::runtime::transport::{
    ALPN_HTTP, Hello, Mode, OpenError, PeerAddr, Transport, is_lan_path_ip,
};
use shareloom_app_lib::runtime::{
    HeadRef, LoomState, LoomStatus, ModelConfig, NetworkMode, Peer, RunWhen, RuntimeLoom,
};
use shareloom_relay::iroh::{IrohSettings, spawn_relay_http};
use tempfile::TempDir;

const LAN_LOOM: &str = "LM-7K2Q-9XWD";
const NET_LOOM: &str = "LM-3MPA-4RTV";
const MARKER: &str = "SL-MARKER-7f3a";
/// The engine loads in a few seconds on a GPU; a CPU-only CI runner is slower.
const SERVING_WITHIN: Duration = Duration::from_secs(120);

/// One test at a time: each runs up to three engine processes per machine.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// stories15M: 6 layers, about 0.1 GB with its 8192-token cache.
fn fixture() -> CatalogueModel {
    CatalogueModel {
        id: "fixture-stories15m".into(),
        name: "stories15M".into(),
        family: "llama".into(),
        gguf_url: common::FIXTURE_URL.into(),
        sha256: common::FIXTURE_SHA256.into(),
        size_gb: common::FIXTURE_SIZE as f64 / 1e9,
        layers: 6,
        memory_gb: 0.5,
        license: "MIT".into(),
    }
}

/// A test machine: its runtime, ids and dirs.
struct Machine {
    name: &'static str,
    machine_id: String,
    node_id: EndpointId,
    log_dir: PathBuf,
    runtime: Arc<Runtime>,
    dir: TempDir,
}

impl Machine {
    /// Its own dirs, engine copy and key, and the fixture model preseeded as ready.
    async fn start(name: &'static str, relay: Option<RelayUrl>) -> Machine {
        let dir = tempfile::tempdir().expect("a temp dir");
        let data_dir = dir.path().join("data");
        let model_dir = dir.path().join("models");
        let log_dir = dir.path().join("logs");
        let machine_id = identity::load_or_create_in(&data_dir)
            .expect("the machine identity")
            .machine_id;
        fs::create_dir_all(&model_dir).expect("the model dir");
        fs::copy(
            common::fixture_model(),
            model_dir.join(format!("{}.gguf", fixture().id)),
        )
        .expect("preseed the fixture model");
        let engine = common::fixture_engine(&dir.path().join("engine"));
        let secret = SecretKey::generate();
        let node_id = secret.public();
        let dirs = TestDirs {
            data_dir,
            model_dir,
            log_dir: log_dir.clone(),
            models: vec![fixture()],
        };
        let runtime = Runtime::start_for_tests(dirs, engine, secret, relay).await;
        Machine {
            name,
            machine_id,
            node_id,
            log_dir,
            runtime,
            dir,
        }
    }

    fn model_file(&self) -> PathBuf {
        self.dir
            .path()
            .join("models")
            .join(format!("{}.gguf", fixture().id))
    }

    fn transport(&self) -> &Transport {
        self.runtime.transport()
    }

    fn endpoint(&self) -> Endpoint {
        self.transport().endpoint().expect("the endpoint is bound")
    }

    /// This machine as a peer sees it; `nodeAddr` is its loopback address once its endpoint is bound.
    fn peer(&self) -> Peer {
        let node_addr = self.transport().endpoint().map(|endpoint| {
            let port = endpoint
                .bound_sockets()
                .into_iter()
                .find(SocketAddr::is_ipv4)
                .expect("an IPv4 socket")
                .port();
            let addr =
                EndpointAddr::new(self.node_id).with_ip_addr((Ipv4Addr::LOCALHOST, port).into());
            serde_json::to_string(&addr).expect("an EndpointAddr in JSON")
        });
        Peer {
            uid: format!("uid-{}", self.name),
            machine_id: self.machine_id.clone(),
            node_id: self.node_id.to_string(),
            node_addr,
            given_memory_gb: Some(1.0),
            online: true,
        }
    }

    fn peer_addr(&self) -> PeerAddr {
        PeerAddr::from_peer(&self.peer()).expect("a peer address")
    }

    fn loom(&self, loom_id: &str) -> LoomStatus {
        self.runtime
            .status()
            .looms
            .into_iter()
            .find(|l| l.loom_id == loom_id)
            .unwrap_or_else(|| panic!("{} has no loom {loom_id}", self.name))
    }

    /// Polls the loom's status until `done`, for at most `SERVING_WITHIN`.
    async fn wait_for(&self, loom_id: &str, done: impl Fn(&LoomStatus) -> bool) -> LoomStatus {
        let deadline = tokio::time::Instant::now() + SERVING_WITHIN;
        loop {
            let status = self.loom(loom_id);
            if done(&status) {
                return status;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{} loom {loom_id}: {status:?}\n{}",
                self.name,
                logs(&self.log_dir)
            );
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    async fn serving(&self, loom_id: &str) -> LoomStatus {
        self.wait_for(loom_id, |s| s.state == LoomState::Serving)
            .await
    }

    /// Its processes have started (or failed): no longer loading.
    async fn settled(&self, loom_id: &str) -> LoomStatus {
        self.wait_for(loom_id, |s| s.state != LoomState::Loading)
            .await
    }

    /// A chat request through this machine's local endpoint.
    fn chat(&self, loom_id: &str, prompt: &str, stream: bool) -> reqwest::RequestBuilder {
        let info = self.runtime.endpoint_info();
        client()
            .post(format!("{}/chat/completions", info.url))
            .bearer_auth(info.api_key)
            .json(&json!({
                "model": loom_id,
                "messages": [{ "role": "user", "content": prompt }],
                "max_tokens": 64,
                "temperature": 0,
                "stream": stream,
            }))
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(120))
        .build()
        .expect("an HTTP client")
}

fn config() -> ModelConfig {
    ModelConfig {
        memory_gb: 1.0,
        gpu_cap_pct: 80,
        run_when: RunWhen::Always,
        paused: false,
    }
}

/// The lan loom with `head` as its head, as a member whose peers are `peers` syncs it.
fn lan_loom(head: &Machine, peers: Vec<Peer>) -> RuntimeLoom {
    RuntimeLoom {
        loom_id: LAN_LOOM.into(),
        network: NetworkMode::Lan,
        model_id: fixture().id,
        config: config(),
        peers,
        head: Some(HeadRef {
            machine_id: head.machine_id.clone(),
        }),
    }
}

fn internet_loom() -> RuntimeLoom {
    RuntimeLoom {
        loom_id: NET_LOOM.into(),
        network: NetworkMode::Internet,
        model_id: fixture().id,
        config: config(),
        peers: Vec::new(),
        head: None,
    }
}

fn hello(loom_id: &str) -> Hello {
    Hello {
        v: 1,
        loom_id: loom_id.into(),
        engine: ENGINE_BUILD.into(),
        layers: None,
    }
}

/// `a` a worker and `b` the head of the lan loom, both serving, each with the other's address.
/// `a_extra` are more looms `a` syncs.
async fn lan_pair(a: &Machine, b: &Machine, a_extra: &[RuntimeLoom]) {
    let with_extra = |loom: RuntimeLoom| {
        let mut looms = vec![loom];
        looms.extend_from_slice(a_extra);
        looms
    };
    // A binds first, so B's sync can carry A's address; then A learns B's. B's head opens its
    // tunnels once, with the workers it saw when armed, so A's worker must be up by then.
    a.runtime
        .sync(with_extra(lan_loom(b, vec![b.peer()])))
        .await;
    let worker = a.settled(LAN_LOOM).await;
    assert_eq!(
        (worker.state, worker.error.as_deref()),
        (LoomState::Idle, None),
        "A's worker waits for its head: {worker:?}"
    );
    b.runtime.sync(vec![lan_loom(b, vec![a.peer()])]).await;
    a.runtime
        .sync(with_extra(lan_loom(b, vec![b.peer()])))
        .await;
    let head = b.serving(LAN_LOOM).await;
    assert!(head.is_head, "{head:?}");
    let worker = a.serving(LAN_LOOM).await;
    assert!(!worker.is_head, "{worker:?}");
}

/// Every log file under `dir`, for failure messages.
fn logs(dir: &Path) -> String {
    files(dir)
        .into_iter()
        .filter_map(|path| {
            let text = fs::read_to_string(&path).ok()?;
            Some(format!("--- {}\n{text}", path.display()))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Every file under `dir`, recursively.
fn files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .flat_map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                files(&path)
            } else {
                vec![path]
            }
        })
        .collect()
}

/// Collects the app's own log records (this crate's targets, every level) into one file, as the
/// app's log plugin writes them into its log dir.
struct FileLogger(Mutex<Option<fs::File>>);

impl log::Log for FileLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.target().starts_with("shareloom_app_lib")
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        if let Some(file) = self.0.lock().unwrap().as_mut() {
            let _ = writeln!(
                file,
                "{} {}: {}",
                record.level(),
                record.target(),
                record.args()
            );
        }
    }

    fn flush(&self) {}
}

static APP_LOG: OnceLock<&'static FileLogger> = OnceLock::new();

/// The app's log records go to a file while this lives.
struct AppLog(&'static FileLogger);

impl Drop for AppLog {
    fn drop(&mut self) {
        *self.0.0.lock().unwrap() = None;
    }
}

/// Sends the app's log records to `path` until the guard drops.
fn app_log_to(path: &Path) -> AppLog {
    let logger = APP_LOG.get_or_init(|| {
        let logger: &'static FileLogger = Box::leak(Box::new(FileLogger(Mutex::new(None))));
        log::set_logger(logger).expect("one logger per test binary");
        log::set_max_level(log::LevelFilter::Trace);
        logger
    });
    fs::create_dir_all(path.parent().expect("a log dir")).expect("create the log dir");
    *logger.0.lock().unwrap() = Some(fs::File::create(path).expect("the app log file"));
    AppLog(logger)
}

/// The TCP sockets listening in this process and in `children`.
fn tcp_listeners(children: &[u32]) -> Vec<(u32, SocketAddr)> {
    let me = std::process::id();
    let mut found: Vec<(u32, SocketAddr)> = listeners::get_all()
        .expect("the listening sockets")
        .into_iter()
        .filter(|l| l.protocol == listeners::Protocol::TCP)
        .filter(|l| l.process.pid == me || children.contains(&l.process.pid))
        .map(|l| (l.process.pid, l.socket))
        .collect();
    found.sort();
    found
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_no_sidecar_listens_on_non_loopback() {
    let _one = SERIAL.lock().await;
    let relay = spawn_relay_http(&IrohSettings {
        http_bind: "127.0.0.1:0".parse().unwrap(),
        quic_bind: "127.0.0.1:0".parse().unwrap(),
        cert: None,
        client_rx_bytes_per_second: 2_097_152,
    })
    .await
    .expect("a local iroh relay");
    let relay_url: RelayUrl = format!("http://{}", relay.http_addr().expect("the relay address"))
        .parse()
        .unwrap();
    let a = Machine::start("a", Some(relay_url.clone())).await;
    let b = Machine::start("b", Some(relay_url)).await;

    lan_pair(&a, &b, &[internet_loom()]).await;
    a.serving(NET_LOOM).await;

    let children = a.runtime.child_pids();
    assert_eq!(
        children.len(),
        2,
        "A runs its internet copy and its lan worker: {children:?}"
    );
    let found = tcp_listeners(&children);
    for pid in &children {
        assert!(
            found.iter().any(|(p, _)| p == pid),
            "sidecar {pid} listens: {found:?}"
        );
    }
    let exposed: Vec<_> = found
        .iter()
        .filter(|(_, socket)| !socket.ip().is_loopback())
        .collect();
    assert!(exposed.is_empty(), "listening beyond loopback: {exposed:?}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_non_member_node_is_refused_end_to_end() {
    let _one = SERIAL.lock().await;
    let a = Machine::start("a", None).await;
    let b = Machine::start("b", None).await;

    // B serves the loom alone, and its sync leaves A out.
    b.runtime.sync(vec![lan_loom(&b, Vec::new())]).await;
    b.serving(LAN_LOOM).await;
    a.runtime.sync(vec![lan_loom(&b, vec![b.peer()])]).await;

    let http = a
        .transport()
        .open(Mode::Lan, &b.peer_addr(), ALPN_HTTP, &hello(LAN_LOOM))
        .await;
    assert!(
        matches!(http, Err(OpenError::Refused(_))),
        "an HTTP stream: {:?}",
        http.err()
    );
    let rpc = a
        .transport()
        .rpc_tunnel(&b.peer_addr(), hello(LAN_LOOM))
        .await
        .expect_err("an RPC tunnel to a machine that left A out");
    assert!(
        matches!(rpc.downcast_ref::<OpenError>(), Some(OpenError::Refused(_))),
        "an RPC tunnel: {rpc:?}"
    );
    let chat = a
        .chat(LAN_LOOM, "Once upon a time", false)
        .send()
        .await
        .expect("A's endpoint answers");
    assert!(
        !chat.status().is_success(),
        "a chat through A reached B: {}",
        chat.status()
    );
    assert_eq!(b.loom(LAN_LOOM).usage.requests_served, 0);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_lan_loom_never_uses_relay_or_public_address() {
    let _one = SERIAL.lock().await;
    let a = Machine::start("a", None).await;
    let b = Machine::start("b", None).await;
    lan_pair(&a, &b, &[]).await;

    assert_eq!(a.transport().internet_addr(), None);
    let own = a.endpoint().addr();
    assert!(
        own.addrs
            .iter()
            .all(|t| !matches!(t, TransportAddr::Relay(_))),
        "the lan endpoint's address has a relay: {own:?}"
    );

    // A fresh peer id, so no cached connection hides the dial.
    let stranger = SecretKey::generate().public();
    let public = PeerAddr {
        node_id: stranger,
        addr: Some(EndpointAddr::new(stranger).with_ip_addr("203.0.113.7:4433".parse().unwrap())),
    };
    let guarded = a
        .transport()
        .open(Mode::Lan, &public, ALPN_HTTP, &hello(LAN_LOOM))
        .await;
    assert!(
        matches!(guarded, Err(OpenError::Guard)),
        "a public address: {:?}",
        guarded.err()
    );

    let resp = a
        .chat(LAN_LOOM, "Once upon a time", true)
        .send()
        .await
        .expect("the chat starts");
    assert!(resp.status().is_success(), "{}", resp.status());
    let mut body = resp.bytes_stream();
    let first = body
        .next()
        .await
        .expect("a first chunk")
        .expect("the chunk");
    assert!(!first.is_empty());
    // While the answer streams: every live path between A and B stays on the local network (a LAN IP,
    // or a global IPv6 address on this host's own link).
    for (from, to) in [(&a, &b), (&b, &a)] {
        let info = from
            .endpoint()
            .remote_info(to.node_id)
            .await
            .unwrap_or_else(|| panic!("{} knows {}", from.name, to.name));
        let active: Vec<TransportAddr> = info
            .addrs()
            .filter(|i| matches!(i.usage(), TransportAddrUsage::Active))
            .map(|i| i.addr().clone())
            .collect();
        assert!(
            !active.is_empty(),
            "{} has no live path to {}",
            from.name,
            to.name
        );
        assert!(
            active
                .iter()
                .all(|addr| matches!(addr, TransportAddr::Ip(s) if is_lan_path_ip(s.ip()))),
            "{} → {} paths: {active:?}",
            from.name,
            to.name
        );
    }
    while let Some(chunk) = body.next().await {
        chunk.expect("the rest of the stream");
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_prompt_text_never_in_logs() {
    let _one = SERIAL.lock().await;
    let a = Machine::start("a", None).await;
    let b = Machine::start("b", None).await;
    let _app_log = app_log_to(&a.log_dir.join("Shareloom.log"));
    lan_pair(&a, &b, &[]).await;

    let prompt = format!("Once upon a time {MARKER} lived a fox");
    for stream in [false, true] {
        let resp = a
            .chat(LAN_LOOM, &prompt, stream)
            .send()
            .await
            .expect("the chat");
        assert!(resp.status().is_success(), "{}", resp.status());
        let body = resp.text().await.expect("the answer");
        assert!(!body.is_empty());
    }
    // B, the head, ran both (it counts each once its answer has gone out).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while b.loom(LAN_LOOM).usage.requests_served < 2 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        b.loom(LAN_LOOM).usage.requests_served,
        2,
        "{:?}",
        b.loom(LAN_LOOM)
    );

    let logged: Vec<PathBuf> = [&a.log_dir, &b.log_dir]
        .into_iter()
        .flat_map(|dir| files(dir))
        .collect();
    assert!(
        logged
            .iter()
            .any(|p| p.to_string_lossy().contains("llama-server")),
        "the engine logs exist: {logged:?}"
    );
    for path in &logged {
        let bytes = fs::read(path).expect("a log file");
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            !text.contains(MARKER),
            "{} holds the prompt",
            path.display()
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_empty_sync_releases_sidecars_within_10s() {
    let _one = SERIAL.lock().await;
    let a = Machine::start("a", None).await;
    let b = Machine::start("b", None).await;
    lan_pair(&a, &b, &[internet_loom()]).await;
    a.serving(NET_LOOM).await;
    assert_eq!(a.runtime.child_pids().len(), 2);
    assert_eq!(b.runtime.child_pids().len(), 1);

    let started = tokio::time::Instant::now();
    tokio::join!(a.runtime.sync(Vec::new()), b.runtime.sync(Vec::new()));
    let deadline = started + Duration::from_secs(10);
    let left = loop {
        let left: Vec<u32> = [&a, &b]
            .into_iter()
            .flat_map(|m| m.runtime.child_pids())
            .collect();
        if left.is_empty() || tokio::time::Instant::now() >= deadline {
            break left;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert!(
        left.is_empty(),
        "still running 10 s after the empty sync: {left:?}"
    );
    for machine in [&a, &b] {
        assert!(
            machine.model_file().is_file(),
            "{} kept its model file",
            machine.name
        );
    }

    // Windows locks a running executable's file: a rename proves the sidecars let go of it.
    #[cfg(windows)]
    for machine in [&a, &b] {
        let engine = machine.dir.path().join("engine");
        for name in ["shareloom-llama-server.exe", "shareloom-rpc-server.exe"] {
            let from = engine.join(name);
            let to = engine.join(format!("{name}.old"));
            fs::rename(&from, &to).unwrap_or_else(|e| panic!("rename {}: {e}", from.display()));
            fs::rename(&to, &from).expect("rename it back");
        }
    }
}

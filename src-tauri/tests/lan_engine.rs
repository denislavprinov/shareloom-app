//! A lan split over the iroh tunnel on loopback: a head and a worker, each with its own `Transport`
//! and `LanRunner`, serve the fixture model together. Peers carry an explicit `127.0.0.1` `nodeAddr`,
//! so nothing depends on mDNS. Ignored: it needs `npm run sidecars -- --target <host triple>` and
//! downloads 19 MB once.

mod common;

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use futures_util::future::BoxFuture;
use iroh::{EndpointAddr, EndpointId, SecretKey};
use serde_json::json;
use shareloom_app_lib::runtime::catalogue::CatalogueModel;
use shareloom_app_lib::runtime::engine::{Engine, EngineDevice};
use shareloom_app_lib::runtime::gate::Gate;
use shareloom_app_lib::runtime::lan::{LanEnv, LanRunner, list_rpc_devices};
use shareloom_app_lib::runtime::reasons::NOT_SERVING;
use shareloom_app_lib::runtime::sidecar::{
    BackoffPolicy, Health, LlamaServerArgs, ProcEvent, ProcSpec, RpcServerArgs, Supervised,
    spawn_env,
};
use shareloom_app_lib::runtime::transport::{
    Allowlist, BiStream, Hello, Inbound, LocalTunnel, Mode, PeerAddr, SharedAllowlist, Transport,
};
use shareloom_app_lib::runtime::{
    HeadRef, LoomState, ModelConfig, NetworkMode, Peer, RunWhen, RuntimeLoom,
};
use tokio::sync::mpsc;

const LOOM: &str = "LM-7K2Q-9XWD";

/// The real engine and transport, as the supervisor wires them.
struct Env {
    machine_id: String,
    transport: Transport,
    engine: Engine,
    model: PathBuf,
    data_dir: PathBuf,
    log_dir: PathBuf,
    tunnels: Mutex<HashMap<u16, LocalTunnel>>,
    /// Each head launch's `--api-key`, by port.
    keys: Arc<Mutex<HashMap<u16, String>>>,
}

impl Env {
    fn spec(&self, program: &Path, args: Vec<String>, health: Health, log_name: &str) -> ProcSpec {
        let (env, cwd) = spawn_env(&self.engine, &self.data_dir, std::env::vars());
        ProcSpec {
            program: program.to_owned(),
            args,
            env,
            cwd,
            health,
            log_name: log_name.into(),
        }
    }
}

impl LanEnv for Env {
    async fn open_tunnel(&self, peer: &PeerAddr, hello: Hello) -> anyhow::Result<u16> {
        let tunnel = self.transport.rpc_tunnel(peer, hello).await?;
        let port = tunnel.port;
        self.tunnels.lock().unwrap().insert(port, tunnel);
        Ok(port)
    }

    async fn rpc_device_names(&self, ports: &[u16]) -> anyhow::Result<Vec<String>> {
        list_rpc_devices(&self.engine, ports).await
    }

    async fn local_gpu(&self) -> Option<String> {
        let devices = self.engine.devices().await.ok()?;
        devices
            .into_iter()
            .find(EngineDevice::is_accelerator)
            .map(|d| d.name)
    }

    fn spawn_head(&self, mut args: LlamaServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
        // stories15M has no chat template of its own; `-lv 4` logs where each buffer loads.
        args.extra
            .extend(["--chat-template", "chatml", "-lv", "4"].map(str::to_owned));
        self.keys
            .lock()
            .unwrap()
            .insert(args.port, args.api_key.clone());
        let health = Health::Http {
            port: args.port,
            path: "/health",
        };
        let spec = self.spec(&self.engine.server, args.to_args(), health, "llama-server");
        Supervised::spawn(spec, BackoffPolicy::default(), &self.log_dir, events)
    }

    fn spawn_worker(&self, args: RpcServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
        let health = Health::Tcp { port: args.port };
        let spec = self.spec(&self.engine.rpc, args.to_args(), health, "rpc-server");
        Supervised::spawn(spec, BackoffPolicy::default(), &self.log_dir, events)
    }

    fn close_tunnel(&self, port: u16) {
        self.tunnels.lock().unwrap().remove(&port);
    }

    fn machine_id(&self) -> &str {
        &self.machine_id
    }

    fn model_path(&self, _model: &CatalogueModel) -> PathBuf {
        self.model.clone()
    }
}

type Runner = Arc<tokio::sync::Mutex<LanRunner<Env>>>;

/// Hands RPC streams to the worker's runner, as the supervisor's `Inbound` does.
#[derive(Default)]
struct RpcInbound {
    runner: Mutex<Option<Runner>>,
}

impl Inbound for RpcInbound {
    fn rpc(
        &self,
        _loom_id: String,
        hello: Hello,
        s: BiStream,
    ) -> BoxFuture<'static, Result<(), String>> {
        let runner = self.runner.lock().unwrap().clone();
        Box::pin(async move {
            let Some(runner) = runner else {
                return Err(NOT_SERVING.into());
            };
            let serve = runner.lock().await.on_rpc_stream(hello, s);
            serve.await
        })
    }

    fn http(
        &self,
        _mode: Mode,
        _loom_id: String,
        _peer: EndpointId,
        _s: BiStream,
    ) -> BoxFuture<'static, ()> {
        Box::pin(async {})
    }
}

struct Node {
    machine_id: &'static str,
    id: EndpointId,
    allow: SharedAllowlist,
    inbound: Arc<RpcInbound>,
    transport: Transport,
}

impl Node {
    async fn lan(machine_id: &'static str) -> anyhow::Result<Node> {
        let secret = SecretKey::generate();
        let id = secret.public();
        let allow: SharedAllowlist = Arc::new(RwLock::new(Allowlist::default()));
        let inbound = Arc::new(RpcInbound::default());
        let transport = Transport::start(secret, allow.clone(), inbound.clone()).await?;
        transport.set_modes(true, false).await?;
        Ok(Node {
            machine_id,
            id,
            allow,
            inbound,
            transport,
        })
    }

    /// This node as the other one sees it, with its loopback address as `nodeAddr`.
    fn peer(&self, given_gb: f64) -> Peer {
        let endpoint = self.transport.endpoint().expect("endpoint bound");
        let port = endpoint
            .bound_sockets()
            .into_iter()
            .find(SocketAddr::is_ipv4)
            .expect("an IPv4 socket")
            .port();
        let addr = EndpointAddr::new(self.id).with_ip_addr((Ipv4Addr::LOCALHOST, port).into());
        Peer {
            uid: format!("uid-{}", self.machine_id),
            machine_id: self.machine_id.into(),
            node_id: self.id.to_string(),
            node_addr: Some(serde_json::to_string(&addr).unwrap()),
            given_memory_gb: Some(given_gb),
            online: true,
        }
    }

    fn env(&self, engine: &Engine, model: &Path, dir: &Path) -> Env {
        Env {
            machine_id: self.machine_id.into(),
            transport: self.transport.clone(),
            engine: engine.clone(),
            model: model.to_owned(),
            data_dir: dir.join(self.machine_id).join("data"),
            log_dir: dir.join(self.machine_id).join("logs"),
            tunnels: Mutex::default(),
            keys: Arc::default(),
        }
    }

    /// The allowlist a sync of `loom` gives this node.
    fn sync(&self, loom: &RuntimeLoom) {
        *self.allow.write().unwrap() =
            Allowlist::from_looms(std::slice::from_ref(loom), self.machine_id);
    }
}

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

fn lan_loom(head: &Node, peers: Vec<Peer>) -> RuntimeLoom {
    RuntimeLoom {
        loom_id: LOOM.into(),
        network: NetworkMode::Lan,
        model_id: fixture().id,
        config: ModelConfig {
            memory_gb: 1.0,
            gpu_cap_pct: 80,
            run_when: RunWhen::Always,
            paused: false,
        },
        peers,
        head: Some(HeadRef {
            machine_id: head.machine_id.into(),
        }),
    }
}

/// Polls `status` until `done`, for at most `limit`.
async fn wait_for(
    limit: Duration,
    mut status: impl AsyncFnMut() -> (LoomState, Option<[u32; 2]>, bool, Option<String>),
    done: impl Fn(&(LoomState, Option<[u32; 2]>, bool, Option<String>)) -> bool,
) -> (LoomState, Option<[u32; 2]>, bool, Option<String>) {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        let now = status().await;
        if done(&now) || tokio::time::Instant::now() >= deadline {
            return now;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn logs(dir: &Path) -> String {
    ["head", "worker"]
        .iter()
        .flat_map(|who| ["llama-server", "rpc-server"].map(|name| (who, name)))
        .filter_map(|(who, name)| {
            let path = dir
                .join(format!("machine-{who}"))
                .join("logs")
                .join("engine")
                .join(format!("{name}.log"));
            let log = std::fs::read_to_string(path).ok()?;
            Some(format!("--- {who} {name}\n{log}"))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_lan_split_over_tunnel_serves_fixture() -> anyhow::Result<()> {
    let model_path = common::fixture_model();
    let dir = tempfile::tempdir()?;
    let engine = common::fixture_engine(&dir.path().join("engine"));
    let model = fixture();

    let head = Node::lan("machine-head").await?;
    let worker = Node::lan("machine-worker").await?;
    let head_loom = lan_loom(&head, vec![worker.peer(1.0)]);
    let worker_loom = lan_loom(&head, vec![head.peer(1.0)]);
    head.sync(&head_loom);
    worker.sync(&worker_loom);

    let worker_runner: Runner = Arc::new(tokio::sync::Mutex::new(LanRunner::new(
        LOOM.into(),
        worker.env(&engine, &model_path, dir.path()),
    )));
    *worker.inbound.runner.lock().unwrap() = Some(worker_runner.clone());
    worker_runner
        .lock()
        .await
        .apply(&worker_loom, &model, &Gate::Run, false)
        .await;
    let ready = wait_for(
        Duration::from_secs(30),
        async || worker_runner.lock().await.status(),
        |s| s.0 != LoomState::Loading,
    )
    .await;
    assert_eq!(
        ready,
        (LoomState::Idle, None, false, None),
        "{}",
        logs(dir.path())
    );

    let head_env = head.env(&engine, &model_path, dir.path());
    let keys = head_env.keys.clone();
    let mut head_runner = LanRunner::new(LOOM.into(), head_env);
    head_runner
        .apply(&head_loom, &model, &Gate::Run, true)
        .await;
    let serving = wait_for(
        Duration::from_secs(120),
        async || head_runner.status(),
        |s| !matches!(s.0, LoomState::Loading),
    )
    .await;
    assert_eq!(
        serving.0,
        LoomState::Serving,
        "{serving:?}\n{}",
        logs(dir.path())
    );
    assert_eq!(
        serving.1,
        Some([0, 2]),
        "the head runs half of the 6 layers"
    );
    assert!(serving.2);

    let port = head_runner.head_port().expect("the head's port");
    let key = keys.lock().unwrap()[&port].clone();
    let chat = json!({
        "model": LOOM,
        "messages": [{ "role": "user", "content": "Once upon a time" }],
        "max_tokens": 16,
        "temperature": 0
    });
    let answer: serde_json::Value = reqwest::Client::builder()
        .no_proxy()
        .build()?
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .bearer_auth(&key)
        .json(&chat)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let content = answer["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or_default();
    assert!(!content.trim().is_empty(), "{answer}\n{}", logs(dir.path()));

    let (state, layers, is_head, _) = worker_runner.lock().await.status();
    assert_eq!(state, LoomState::Serving);
    assert_eq!(layers, Some([3, 5]), "the worker runs the other half");
    assert!(!is_head);
    let head_log = std::fs::read_to_string(
        dir.path()
            .join("machine-head")
            .join("logs")
            .join("engine")
            .join("llama-server.log"),
    )?;
    // `load_tensors: RPC0[127.0.0.1:<tunnel port>] model buffer size = … MiB`
    assert!(
        head_log
            .lines()
            .any(|l| l.contains("RPC0[127.0.0.1:") && l.contains("model buffer size")),
        "the worker's layers load over the tunnel:\n{}",
        logs(dir.path())
    );

    head_runner.stop().await;
    worker_runner.lock().await.stop().await;
    Ok(())
}

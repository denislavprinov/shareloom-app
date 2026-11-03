//! The split test env shared by `lan_engine.rs` and `split_engine.rs`: a head and a worker, each with
//! its own `Transport` and `LanRunner`, wired to the real engine as the supervisor wires them. Peers
//! carry an explicit `nodeAddr`, so nothing depends on mDNS.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::Context as _;
use futures_util::future::BoxFuture;
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayUrl, SecretKey};
use shareloom_app_lib::runtime::catalogue::CatalogueModel;
use shareloom_app_lib::runtime::engine::{Engine, EngineDevice};
use shareloom_app_lib::runtime::lan::{
    LanEnv, LanRunner, list_rpc_devices, output_on_worker_override, rpc_list_timeout,
};
use shareloom_app_lib::runtime::reasons::NOT_SERVING;
use shareloom_app_lib::runtime::rpc_cache::{self, LayerSet, OutputTensor, cache_dir};
use shareloom_app_lib::runtime::sidecar::{
    BackoffPolicy, Health, LlamaServerArgs, ProcEvent, ProcSpec, RpcServerArgs, Supervised,
    spawn_env,
};
use shareloom_app_lib::runtime::transport::{
    Allowlist, BiStream, HeadHold, Hello, Inbound, LocalTunnel, Mode, PeerAddr, PeerLink,
    SharedAllowlist, Transport,
};
use shareloom_app_lib::runtime::{LoomState, Peer, RuntimeLoom};
use tokio::sync::mpsc;

/// The real engine and transport, as the supervisor wires them for a lan loom (`Mode::Lan`) or a
/// split internet loom (`Mode::Internet`).
pub struct Env {
    pub machine_id: String,
    pub transport: Transport,
    pub engine: Engine,
    pub model: PathBuf,
    pub data_dir: PathBuf,
    pub log_dir: PathBuf,
    pub mode: Mode,
    pub tunnels: Mutex<HashMap<u16, LocalTunnel>>,
    /// Each head launch's `--api-key`, by port.
    pub keys: Arc<Mutex<HashMap<u16, String>>>,
    /// The head this worker or standby holds a connection to.
    pub hold: Mutex<Option<HeadHold>>,
    /// Places the output as an older head does: on the last worker.
    pub output_on_worker: bool,
    /// More `llama-server` flags for the head.
    pub head_extra: Vec<String>,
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

    /// A split internet loom's processes ride out relay reconnects and path changes.
    fn backoff(&self) -> BackoffPolicy {
        if self.mode == Mode::Internet {
            BackoffPolicy::internet()
        } else {
            BackoffPolicy::default()
        }
    }
}

impl LanEnv for Env {
    async fn open_tunnel(&self, peer: &PeerAddr, hello: Hello) -> anyhow::Result<u16> {
        let tunnel = self.transport.rpc_tunnel(self.mode, peer, hello).await?;
        let port = tunnel.port;
        self.tunnels.lock().unwrap().insert(port, tunnel);
        Ok(port)
    }

    async fn rpc_device_names(&self, ports: &[u16]) -> anyhow::Result<Vec<String>> {
        let timeout = rpc_list_timeout(self.mode == Mode::Internet);
        list_rpc_devices(&self.engine, ports, timeout).await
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
        args.extra.extend(self.head_extra.iter().cloned());
        self.keys
            .lock()
            .unwrap()
            .insert(args.port, args.api_key.clone());
        let health = Health::Http {
            port: args.port,
            path: "/health",
        };
        let spec = self.spec(&self.engine.server, args.to_args(), health, "llama-server");
        Supervised::spawn(spec, self.backoff(), &self.log_dir, events)
    }

    fn spawn_worker(&self, args: RpcServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
        let health = Health::Tcp { port: args.port };
        let mut spec = self.spec(&self.engine.rpc, args.to_args(), health, "rpc-server");
        if self.mode == Mode::Internet {
            // The split tests read the tensor cache's `cache hit` / `cache miss` lines (`LOG_DBG2`).
            spec.env.retain(|(key, _)| key != "GGML_RPC_DEBUG");
            spec.env.push(("GGML_RPC_DEBUG".into(), "2".into()));
        }
        Supervised::spawn(spec, self.backoff(), &self.log_dir, events)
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

    /// As the app does: `set`'s tensors from this machine's model file into
    /// `<data>/rpc-cache/rpc`, on a blocking thread. Only a split internet loom's worker calls it.
    async fn preseed(&self, _model: &CatalogueModel, set: LayerSet) -> anyhow::Result<()> {
        let model = self.model.clone();
        let dir = cache_dir(&self.data_dir);
        tokio::task::spawn_blocking(move || rpc_cache::seed(&model, &dir, &set))
            .await
            .context("the pre-seed task")??;
        Ok(())
    }

    /// As the app does, on this env's model file. `output_on_worker` stands in for the dev override's
    /// variable: the tests of a binary share one environment, and CI runs them in parallel.
    async fn output_tensor(&self, _model: &CatalogueModel) -> Option<OutputTensor> {
        if output_on_worker_override(self.output_on_worker.then_some(OsStr::new("1"))) {
            return None;
        }
        let model = self.model.clone();
        tokio::task::spawn_blocking(move || rpc_cache::head_output_tensor(&model))
            .await
            .expect("the tensor table task")
    }

    /// Never from the variable, as `output_on_worker` above: a test that wants the flag passes it in
    /// `head_extra`.
    fn swa_full(&self) -> bool {
        false
    }

    fn hold_head(&self, head: &PeerAddr) {
        *self.hold.lock().unwrap() = Some(self.transport.hold(head.clone(), "split test".into()));
    }

    fn release_head(&self) {
        self.hold.lock().unwrap().take();
    }

    async fn dial(&self, peer: &PeerAddr) {
        if let Err(e) = self.transport.dial(self.mode, peer).await {
            log::debug!("{}: no dial to {}: {e}", self.machine_id, peer.node_id);
        }
    }

    fn link(&self, node: &EndpointId) -> PeerLink {
        self.transport.link(self.mode, *node)
    }

    fn rpc_open(&self, node: &EndpointId) -> bool {
        self.transport.rpc_open(self.mode, *node)
    }
}

pub type Runner = Arc<tokio::sync::Mutex<LanRunner<Env>>>;

/// Hands RPC streams to the worker's runner, as the supervisor's `Inbound` does.
#[derive(Default)]
pub struct RpcInbound {
    pub runner: Mutex<Option<Runner>>,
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

pub struct Node {
    pub machine_id: &'static str,
    pub id: EndpointId,
    pub allow: SharedAllowlist,
    pub inbound: Arc<RpcInbound>,
    pub transport: Transport,
    pub mode: Mode,
    /// The relay an internet node's `nodeAddr` names.
    pub relay: Option<RelayUrl>,
}

impl Node {
    /// A lan-mode node: no relay.
    pub async fn lan(machine_id: &'static str) -> anyhow::Result<Node> {
        Node::start(machine_id, Mode::Lan, None, false).await
    }

    /// An internet-mode node on `relay`, with its IP transports too.
    pub async fn internet(machine_id: &'static str, relay: RelayUrl) -> anyhow::Result<Node> {
        Node::start(machine_id, Mode::Internet, Some(relay), false).await
    }

    /// An internet-mode node on `relay` without IP transports: every path to it is a relay path.
    pub async fn relay_only(machine_id: &'static str, relay: RelayUrl) -> anyhow::Result<Node> {
        Node::start(machine_id, Mode::Internet, Some(relay), true).await
    }

    async fn start(
        machine_id: &'static str,
        mode: Mode,
        relay: Option<RelayUrl>,
        relay_only: bool,
    ) -> anyhow::Result<Node> {
        let secret = SecretKey::generate();
        let id = secret.public();
        let allow: SharedAllowlist = Arc::new(RwLock::new(Allowlist::default()));
        let inbound = Arc::new(RpcInbound::default());
        let (a, i) = (allow.clone(), inbound.clone());
        let transport = match (&relay, relay_only) {
            (None, _) => Transport::start(secret, a, i).await?,
            (Some(url), false) => Transport::start_with_relay(secret, a, i, url.clone()).await?,
            (Some(url), true) => Transport::start_relay_only(secret, a, i, url.clone()).await?,
        };
        transport
            .set_modes(mode == Mode::Lan, mode == Mode::Internet)
            .await?;
        Ok(Node {
            machine_id,
            id,
            allow,
            inbound,
            transport,
            mode,
            relay,
        })
    }

    pub fn endpoint(&self) -> Endpoint {
        self.transport.endpoint().expect("endpoint bound")
    }

    /// This node as the other one sees it: its loopback address as `nodeAddr`, plus its relay URL
    /// for an internet node.
    pub fn peer(&self, given_gb: f64) -> Peer {
        let port = self
            .endpoint()
            .bound_sockets()
            .into_iter()
            .find(SocketAddr::is_ipv4)
            .expect("an IPv4 socket")
            .port();
        let addr = self
            .relay_addr()
            .with_ip_addr((Ipv4Addr::LOCALHOST, port).into());
        self.peer_at(addr, given_gb)
    }

    /// This node with its relay URL alone as `nodeAddr` (a relay-only node has no bound socket).
    pub fn peer_by_relay(&self, given_gb: f64) -> Peer {
        self.peer_at(self.relay_addr(), given_gb)
    }

    fn relay_addr(&self) -> EndpointAddr {
        let addr = EndpointAddr::new(self.id);
        match &self.relay {
            Some(url) => addr.with_relay_url(url.clone()),
            None => addr,
        }
    }

    fn peer_at(&self, addr: EndpointAddr, given_gb: f64) -> Peer {
        Peer {
            uid: format!("uid-{}", self.machine_id),
            machine_id: self.machine_id.into(),
            node_id: self.id.to_string(),
            node_addr: Some(serde_json::to_string(&addr).unwrap()),
            given_memory_gb: Some(given_gb),
            online: true,
            ready: true,
        }
    }

    /// Its env under `dir`: `<dir>/<machine>/data` and `<dir>/<machine>/logs`.
    pub fn env(&self, engine: &Engine, model: &Path, dir: &Path) -> Env {
        Env {
            machine_id: self.machine_id.into(),
            transport: self.transport.clone(),
            engine: engine.clone(),
            model: model.to_owned(),
            data_dir: dir.join(self.machine_id).join("data"),
            log_dir: dir.join(self.machine_id).join("logs"),
            mode: self.mode,
            tunnels: Mutex::default(),
            keys: Arc::default(),
            hold: Mutex::default(),
            output_on_worker: false,
            head_extra: Vec::new(),
        }
    }

    /// The allowlist a sync of `loom` gives this node.
    pub fn sync(&self, loom: &RuntimeLoom) {
        *self.allow.write().unwrap() =
            Allowlist::from_looms(std::slice::from_ref(loom), self.machine_id);
    }
}

pub type Status = (LoomState, Option<[u32; 2]>, bool, Option<String>);

/// Polls `status` until `done`, for at most `limit`.
pub async fn wait_for(
    limit: Duration,
    mut status: impl AsyncFnMut() -> Status,
    done: impl Fn(&Status) -> bool,
) -> Status {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        let now = status().await;
        if done(&now) || tokio::time::Instant::now() >= deadline {
            return now;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// An engine log of `machine-<who>` under `dir`, empty when there is none yet.
pub fn engine_log(dir: &Path, who: &str, name: &str) -> String {
    let path = dir
        .join(format!("machine-{who}"))
        .join("logs")
        .join("engine")
        .join(format!("{name}.log"));
    std::fs::read_to_string(path).unwrap_or_default()
}

/// Every engine log of the head and the worker, for failure messages.
pub fn logs(dir: &Path) -> String {
    ["head", "worker"]
        .iter()
        .flat_map(|who| ["llama-server", "rpc-server"].map(|name| (who, name)))
        .filter_map(|(who, name)| {
            let log = engine_log(dir, who, name);
            (!log.is_empty()).then(|| format!("--- {who} {name}\n{log}"))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

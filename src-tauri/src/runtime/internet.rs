//! Internet mode: each serving member runs a whole copy of the model, and every request goes to this
//! machine or to the least loaded peer that serves it (`rank_targets`).

use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use iroh::EndpointId;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use super::catalogue::CatalogueModel;
use super::gate::{DRAIN_SECS, Gate};
use super::sidecar::{LlamaServerArgs, Ngl, ProcEvent, Supervised, free_loopback_port};
use super::transport::{Mode, PeerAddr};
use super::types::{LoomState, RuntimeLoom, reasons};

/// Requests one `llama-server` runs at once (`-np 1`).
pub const PARALLEL_SLOTS: u32 = 1;
/// How often the supervisor asks each online peer for its `PeerStatus`.
pub const STATUS_POLL: Duration = Duration::from_secs(10);
/// A peer status older than this no longer routes.
pub const PEER_STALE: Duration = Duration::from_secs(30);

/// `load` is the busy fraction of this window.
const LOAD_WINDOW: Duration = Duration::from_secs(60);
/// Memory amounts are tenths of a GB; differences below this are rounding.
const GB_EPSILON: f64 = 1e-6;

/// The requests one loom's copy is running: how many now, and how busy it was over the last 60 s.
pub struct LoadMeter {
    busy: Arc<watch::Sender<Busy>>,
}

/// One request on a `LoadMeter`; dropping it ends the request.
#[must_use = "dropping the guard ends the request"]
pub struct LoadGuard {
    busy: Arc<watch::Sender<Busy>>,
}

#[derive(Default)]
pub(crate) struct Busy {
    pub(crate) in_flight: u32,
    /// When at least one request was in flight, oldest first. The last span is open (`None`) while
    /// requests run.
    spans: VecDeque<(Instant, Option<Instant>)>,
}

impl Busy {
    /// Forgets the spans that ended before the window.
    fn prune(&mut self, now: Instant) {
        let Some(cutoff) = now.checked_sub(LOAD_WINDOW) else {
            return;
        };
        while let Some(&(_, Some(end))) = self.spans.front()
            && end <= cutoff
        {
            self.spans.pop_front();
        }
    }
}

impl LoadMeter {
    pub fn new() -> LoadMeter {
        LoadMeter {
            busy: Arc::new(watch::Sender::new(Busy::default())),
        }
    }

    pub fn begin(&self, now: Instant) -> LoadGuard {
        self.busy.send_modify(|busy| {
            if busy.in_flight == 0 {
                busy.spans.push_back((now, None));
            }
            busy.in_flight += 1;
            busy.prune(now);
        });
        LoadGuard {
            busy: self.busy.clone(),
        }
    }

    pub fn in_flight(&self) -> u32 {
        self.busy.borrow().in_flight
    }

    pub fn busy(&self) -> bool {
        self.in_flight() >= PARALLEL_SLOTS
    }

    /// The fraction of the last 60 s with a request in flight, rounded to 0.1.
    pub fn load(&self, now: Instant) -> f64 {
        let busy = self.busy.borrow();
        let cutoff = now.checked_sub(LOAD_WINDOW);
        let busy_for: Duration = busy
            .spans
            .iter()
            .map(|&(start, end)| {
                let start = cutoff.map_or(start, |cutoff| start.max(cutoff));
                end.unwrap_or(now).min(now).saturating_duration_since(start)
            })
            .sum();
        let fraction = (busy_for.as_secs_f64() / LOAD_WINDOW.as_secs_f64()).min(1.0);
        (fraction * 10.0).round() / 10.0
    }

    /// Wakes on every request's start and end.
    pub(crate) fn watch(&self) -> watch::Receiver<Busy> {
        self.busy.subscribe()
    }
}

impl Default for LoadMeter {
    fn default() -> LoadMeter {
        LoadMeter::new()
    }
}

impl Drop for LoadGuard {
    fn drop(&mut self) {
        let now = Instant::now();
        self.busy.send_modify(|busy| {
            busy.in_flight = busy.in_flight.saturating_sub(1);
            if busy.in_flight == 0
                && let Some((_, end)) = busy.spans.back_mut()
            {
                *end = Some(now);
            }
            busy.prune(now);
        });
    }
}

/// What a peer answers on `GET /shareloom/status`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PeerStatus {
    pub state: LoomState,
    pub load: f64,
    pub engine: String,
}

/// The last status of each peer, with the round trip that fetched it.
#[derive(Default)]
pub struct PeerLoads {
    seen: BTreeMap<EndpointId, (PeerStatus, u32, Instant)>,
}

impl PeerLoads {
    pub fn update(&mut self, node: EndpointId, s: PeerStatus, rtt_ms: u32, now: Instant) {
        self.seen.insert(node, (s, rtt_ms, now));
        self.seen
            .retain(|_, (_, _, at)| now.saturating_duration_since(*at) <= PEER_STALE);
    }

    /// The statuses seen within `PEER_STALE`, by node id.
    pub fn fresh(&self, now: Instant) -> Vec<(EndpointId, PeerStatus, u32)> {
        self.seen
            .iter()
            .filter(|(_, (_, _, at))| now.saturating_duration_since(*at) <= PEER_STALE)
            .map(|(node, (s, rtt, _))| (*node, s.clone(), *rtt))
            .collect()
    }
}

/// Where a request goes: this machine's `llama-server` port, or a peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Local(u16),
    Peer(Mode, PeerAddr),
}

/// This machine's ready copy (`InternetRunner::own`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OwnServing {
    pub port: u16,
    pub load: f64,
    pub busy: bool,
}

/// This machine when it serves and isn't busy; then the serving peers by load, round trip and node
/// id; then this machine's busy copy as the last resort.
pub fn rank_targets(own: Option<OwnServing>, peers: &[(PeerAddr, PeerStatus, u32)]) -> Vec<Target> {
    let mut serving: Vec<&(PeerAddr, PeerStatus, u32)> = peers
        .iter()
        .filter(|(_, s, _)| s.state == LoomState::Serving)
        .collect();
    serving.sort_by(|(a, a_status, a_rtt), (b, b_status, b_rtt)| {
        a_status
            .load
            .total_cmp(&b_status.load)
            .then(a_rtt.cmp(b_rtt))
            .then_with(|| a.node_id.cmp(&b.node_id))
    });
    let mut targets = Vec::with_capacity(serving.len() + 1);
    if let Some(own) = own.filter(|o| !o.busy) {
        targets.push(Target::Local(own.port));
    }
    targets.extend(
        serving
            .into_iter()
            .map(|(peer, _, _)| Target::Peer(Mode::Internet, peer.clone())),
    );
    if let Some(own) = own.filter(|o| o.busy) {
        targets.push(Target::Local(own.port));
    }
    targets
}

/// Starts `llama-server` under supervision, its events sent to the sender. `args.model` is the file
/// name, `<modelId>.gguf`: the closure places it in the model dir.
pub type SpawnServer =
    Box<dyn Fn(LlamaServerArgs, mpsc::Sender<ProcEvent>) -> Supervised + Send + Sync>;

/// Where the process stands, from its `ProcEvent`s.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Proc {
    Starting,
    Ready,
    Restarting,
    GaveUp,
}

impl Proc {
    /// The state and reason of a process that isn't ready.
    fn unready(self) -> (LoomState, Option<String>) {
        match self {
            Proc::Restarting => (LoomState::Loading, Some(reasons::ENGINE_RESTARTING.into())),
            Proc::GaveUp => (LoomState::Error, Some(reasons::ENGINE_GAVE_UP.into())),
            Proc::Starting | Proc::Ready => (LoomState::Loading, None),
        }
    }
}

struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// The loom's `llama-server`.
struct ServerProc {
    id: u64,
    proc: Supervised,
    health: Proc,
    port: u16,
    model_id: String,
    _throttle: AbortOnDrop,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Current {
    Stopped,
    /// A drain may still hold the process.
    Paused,
    Idle(Option<String>),
    Serving,
}

struct State {
    current: Current,
    server: Option<ServerProc>,
    cap_pct: u8,
    last_id: u64,
}

type Shared = Arc<Mutex<State>>;

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One internet loom on this machine: a whole copy of the model in `llama-server`, its load, and the
/// peers' last statuses.
pub struct InternetRunner {
    loom_id: String,
    local_gpu: Option<String>,
    spawn: SpawnServer,
    meter: Arc<LoadMeter>,
    peer_loads: Mutex<PeerLoads>,
    state: Shared,
    drain: Option<AbortOnDrop>,
}

impl InternetRunner {
    /// `local_gpu` is the first accelerator `Engine::devices` lists; `None` means the CPU only.
    pub fn new(loom_id: String, local_gpu: Option<String>, spawn: SpawnServer) -> InternetRunner {
        InternetRunner {
            loom_id,
            local_gpu,
            spawn,
            meter: Arc::new(LoadMeter::new()),
            peer_loads: Mutex::new(PeerLoads::default()),
            state: Arc::new(Mutex::new(State {
                current: Current::Stopped,
                server: None,
                cap_pct: 100,
                last_id: 0,
            })),
            drain: None,
        }
    }

    /// Returns quickly. Serves when the model is ready and the given memory covers it; a pause
    /// drains, and any other change stops the process at once.
    pub async fn apply(
        &mut self,
        loom: &RuntimeLoom,
        model: &CatalogueModel,
        gate: &Gate,
        model_ready: bool,
    ) {
        {
            let mut state = lock(&self.state);
            state.cap_pct = loom.config.gpu_cap_pct;
            if let Some(server) = &state.server {
                server
                    .proc
                    .throttle()
                    .set(state.cap_pct, self.meter.in_flight() > 0);
            }
        }
        if matches!(gate, Gate::Pause { .. }) {
            self.pause();
        } else if loom.config.memory_gb + GB_EPSILON < model.memory_gb {
            let gb = model.memory_gb.ceil() as u32;
            let reason = reasons::GIVE_AT_LEAST.replace("{n}", &gb.to_string());
            self.halt(Current::Idle(Some(reason))).await;
        } else if !model_ready {
            self.halt(Current::Idle(None)).await;
        } else {
            self.serve(model).await;
        }
    }

    /// Stops the process at once, without a drain (the loom left the sync).
    pub async fn stop(&mut self) {
        self.halt(Current::Stopped).await;
    }

    /// A paused runner reports `paused` with no reason of its own.
    pub fn status(&self) -> (LoomState, Option<String>) {
        let state = lock(&self.state);
        match &state.current {
            Current::Stopped => (LoomState::Idle, None),
            Current::Paused => (LoomState::Paused, None),
            Current::Idle(reason) => (LoomState::Idle, reason.clone()),
            Current::Serving => match &state.server {
                Some(server) if server.health == Proc::Ready => (LoomState::Serving, None),
                Some(server) => server.health.unready(),
                None => (LoomState::Loading, None),
            },
        }
    }

    /// This machine's copy while it is ready and not paused.
    pub fn own(&self) -> Option<OwnServing> {
        let state = lock(&self.state);
        let server = state
            .server
            .as_ref()
            .filter(|s| state.current == Current::Serving && s.health == Proc::Ready)?;
        Some(OwnServing {
            port: server.port,
            load: self.meter.load(Instant::now()),
            busy: self.meter.busy(),
        })
    }

    pub fn meter(&self) -> &LoadMeter {
        &self.meter
    }

    /// The same meter as `meter`, for the tasks that serve requests.
    pub fn meter_handle(&self) -> Arc<LoadMeter> {
        self.meter.clone()
    }

    pub fn peer_loads(&self) -> &Mutex<PeerLoads> {
        &self.peer_loads
    }

    /// New requests go elsewhere at once; the process stops when none is in flight, or after
    /// `DRAIN_SECS`.
    fn pause(&mut self) {
        let id = {
            let mut state = lock(&self.state);
            if state.current == Current::Paused {
                return;
            }
            state.current = Current::Paused;
            state.server.as_ref().map(|s| s.id)
        };
        if let Some(id) = id {
            let task = tokio::spawn(drain(self.state.clone(), id, self.meter.watch()));
            self.drain = Some(AbortOnDrop(task));
        }
    }

    /// Aborts a drain and stops the process.
    async fn halt(&mut self, current: Current) {
        self.drain = None;
        let server = {
            let mut state = lock(&self.state);
            state.current = current;
            state.server.take()
        };
        if let Some(server) = server {
            server.proc.stop().await;
        }
    }

    /// Keeps a process of the same model, a draining one included; replaces any other.
    async fn serve(&mut self, model: &CatalogueModel) {
        self.drain = None;
        let old = {
            let mut state = lock(&self.state);
            state.current = Current::Serving;
            if state
                .server
                .as_ref()
                .is_some_and(|s| s.model_id == model.id)
            {
                return;
            }
            state.server.take()
        };
        if let Some(old) = old {
            old.proc.stop().await;
        }
        let port = match free_loopback_port() {
            Ok(port) => port,
            Err(e) => {
                log::warn!(
                    "internet loom {}: no port for llama-server: {e}",
                    self.loom_id
                );
                return;
            }
        };
        let args = LlamaServerArgs {
            model: PathBuf::from(format!("{}.gguf", model.id)),
            port,
            api_key: launch_key(),
            ngl: if self.local_gpu.is_some() {
                Ngl::All
            } else {
                Ngl::Layers(0)
            },
            rpc: Vec::new(),
            devices: self.local_gpu.iter().cloned().collect(),
            tensor_split: Vec::new(),
            ctx_checkpoints: 4,
            extra: Vec::new(),
        };
        let (events, rx) = mpsc::channel(16);
        let busy = self.meter.watch();
        let mut state = lock(&self.state);
        state.last_id += 1;
        let id = state.last_id;
        let proc = (self.spawn)(args, events);
        proc.throttle()
            .set(state.cap_pct, self.meter.in_flight() > 0);
        let throttle = tokio::spawn(throttle_server(self.state.clone(), id, busy));
        state.server = Some(ServerProc {
            id,
            proc,
            health: Proc::Starting,
            port,
            model_id: model.id.clone(),
            _throttle: AbortOnDrop(throttle),
        });
        drop(state);
        tokio::spawn(watch(self.state.clone(), id, rx));
    }
}

/// Stops the paused runner's process once no request is in flight, or after `DRAIN_SECS`.
async fn drain(state: Shared, id: u64, mut busy: watch::Receiver<Busy>) {
    let idle = busy.wait_for(|b| b.in_flight == 0);
    let _ = tokio::time::timeout(Duration::from_secs(DRAIN_SECS), idle).await;
    let server = {
        let mut state = lock(&state);
        if state.current != Current::Paused {
            return;
        }
        state.server.take_if(|s| s.id == id)
    };
    if let Some(server) = server {
        server.proc.stop().await;
    }
}

/// Caps the process at the loom's GPU cap while a request is in flight.
async fn throttle_server(state: Shared, id: u64, mut busy: watch::Receiver<Busy>) {
    while busy.changed().await.is_ok() {
        let active = busy.borrow_and_update().in_flight > 0;
        let state = lock(&state);
        let Some(server) = state.server.as_ref().filter(|s| s.id == id) else {
            return;
        };
        server.proc.throttle().set(state.cap_pct, active);
    }
}

/// Follows the process's events into its health while it is still this runner's process.
async fn watch(state: Shared, id: u64, mut events: mpsc::Receiver<ProcEvent>) {
    while let Some(event) = events.recv().await {
        let health = match event {
            ProcEvent::Ready => Proc::Ready,
            ProcEvent::Restarting { .. } => Proc::Restarting,
            ProcEvent::GaveUp { .. } => Proc::GaveUp,
            ProcEvent::Exited => return,
        };
        match lock(&state).server.as_mut().filter(|s| s.id == id) {
            Some(server) => server.health = health,
            None => return,
        }
    }
}

/// A fresh `--api-key` for every `llama-server` launch.
fn launch_key() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the OS random source failed");
    hex::encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::net::Ipv4Addr;

    use iroh::SecretKey;
    use tokio::net::TcpListener;

    use crate::runtime::catalogue;
    use crate::runtime::engine::ENGINE_BUILD;
    use crate::runtime::sidecar::{BackoffPolicy, Health, ProcSpec, inherited_env};
    use crate::runtime::types::{Layout, ModelConfig, NetworkMode, RunWhen};

    const LOOM: &str = "LM-7K2Q-9XWD";
    /// 13.6 GB.
    const MODEL: &str = "gpt-oss-20b-mxfp4";

    fn node(seed: u8) -> EndpointId {
        SecretKey::from_bytes(&[seed; 32]).public()
    }

    fn peer(seed: u8) -> PeerAddr {
        PeerAddr {
            node_id: node(seed),
            addr: None,
        }
    }

    fn to_peer(seed: u8) -> Target {
        Target::Peer(Mode::Internet, peer(seed))
    }

    fn status(state: LoomState, load: f64) -> PeerStatus {
        PeerStatus {
            state,
            load,
            engine: ENGINE_BUILD.into(),
        }
    }

    fn serving(load: f64) -> PeerStatus {
        status(LoomState::Serving, load)
    }

    fn own(port: u16, load: f64, busy: bool) -> Option<OwnServing> {
        Some(OwnServing { port, load, busy })
    }

    fn internet_loom(memory_gb: f64) -> RuntimeLoom {
        RuntimeLoom {
            loom_id: LOOM.into(),
            network: NetworkMode::Internet,
            layout: Layout::Copies,
            model_id: MODEL.into(),
            config: ModelConfig {
                memory_gb,
                gpu_cap_pct: 80,
                run_when: RunWhen::Always,
                paused: false,
            },
            peers: Vec::new(),
            head: None,
        }
    }

    fn model() -> &'static CatalogueModel {
        catalogue::model(MODEL).unwrap()
    }

    #[derive(Default)]
    struct Spawned {
        args: Vec<LlamaServerArgs>,
        events: Vec<ProcEvent>,
    }

    type SharedSpawned = Arc<Mutex<Spawned>>;

    fn spawned(s: &SharedSpawned) -> MutexGuard<'_, Spawned> {
        s.lock().unwrap()
    }

    fn exited(s: &SharedSpawned) -> usize {
        spawned(s)
            .events
            .iter()
            .filter(|e| **e == ProcEvent::Exited)
            .count()
    }

    /// Records every launch and the events of its process. The process is `sleep 30`, ready once a
    /// TCP connect to its port succeeds: the fake listens there, standing in for `llama-server`.
    fn fake_spawn() -> (SpawnServer, SharedSpawned) {
        let record = SharedSpawned::default();
        let logs = Arc::new(tempfile::tempdir().unwrap());
        let shared = record.clone();
        let spawn = move |args: LlamaServerArgs, events: mpsc::Sender<ProcEvent>| {
            let port = args.port;
            spawned(&shared).args.push(args);
            let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
            listener.set_nonblocking(true).unwrap();
            let listener = TcpListener::from_std(listener).unwrap();
            tokio::spawn(async move { while listener.accept().await.is_ok() {} });
            let (tee, mut rx) = mpsc::channel::<ProcEvent>(16);
            let shared = shared.clone();
            tokio::spawn(async move {
                while let Some(event) = rx.recv().await {
                    spawned(&shared).events.push(event.clone());
                    let _ = events.send(event).await;
                }
            });
            let (program, args) = long_running();
            let spec = ProcSpec {
                program,
                args,
                env: inherited_env().collect(),
                cwd: std::env::temp_dir(),
                health: Health::Tcp { port },
                log_name: "fake".into(),
            };
            Supervised::spawn(spec, BackoffPolicy::default(), logs.path(), tee)
        };
        (Box::new(spawn), record)
    }

    #[cfg(unix)]
    fn long_running() -> (PathBuf, Vec<String>) {
        ("sleep".into(), vec!["30".into()])
    }

    #[cfg(windows)]
    fn long_running() -> (PathBuf, Vec<String>) {
        (
            "cmd".into(),
            vec!["/C".into(), "ping -n 31 127.0.0.1 >NUL".into()],
        )
    }

    /// Lets the runner's ready tasks run, without moving the clock.
    async fn settle() {
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
    }

    /// Waits for `check`, giving real time to process and socket events: with the clock paused, a
    /// sleep alone would jump past them.
    async fn eventually(mut check: impl FnMut() -> bool) -> bool {
        for _ in 0..500 {
            if check() {
                return true;
            }
            tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(5)))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        check()
    }

    #[tokio::test(start_paused = true)]
    async fn load_is_busy_fraction_over_window() {
        let meter = LoadMeter::new();
        let base = Instant::now();
        assert_eq!(meter.load(base), 0.0);
        let request = meter.begin(base);
        tokio::time::advance(Duration::from_secs(30)).await;
        drop(request);
        tokio::time::advance(Duration::from_secs(30)).await;
        assert_eq!(meter.load(Instant::now()), 0.5);

        tokio::time::advance(Duration::from_secs(30)).await;
        assert_eq!(meter.load(Instant::now()), 0.0, "out of the window");
        let _request = meter.begin(Instant::now());
        tokio::time::advance(Duration::from_secs(12)).await;
        assert_eq!(
            meter.load(Instant::now()),
            0.2,
            "a request in flight counts up to now"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn load_rounds_to_tenth() {
        let meter = LoadMeter::new();
        let request = meter.begin(Instant::now());
        tokio::time::advance(Duration::from_secs(20)).await;
        drop(request);
        assert_eq!(meter.load(Instant::now()), 0.3, "20 s of 60");

        let request = meter.begin(Instant::now());
        tokio::time::advance(Duration::from_secs(20)).await;
        drop(request);
        assert_eq!(meter.load(Instant::now()), 0.7, "40 s of 60");

        tokio::time::advance(Duration::from_secs(58)).await;
        assert_eq!(meter.load(Instant::now()), 0.0, "2 s of 60");
    }

    #[tokio::test(start_paused = true)]
    async fn busy_when_slots_full() {
        let meter = LoadMeter::new();
        assert!(!meter.busy());
        let first = meter.begin(Instant::now());
        assert_eq!(meter.in_flight(), 1);
        assert!(meter.busy(), "{PARALLEL_SLOTS} slot");
        let second = meter.begin(Instant::now());
        assert_eq!(meter.in_flight(), 2);
        tokio::time::advance(Duration::from_secs(6)).await;
        drop(first);
        assert!(meter.busy());
        drop(second);
        assert_eq!(meter.in_flight(), 0);
        assert!(!meter.busy());
        assert_eq!(
            meter.load(Instant::now()),
            0.1,
            "overlapping requests count once"
        );
    }

    #[test]
    fn prefers_own_machine_when_serving_and_not_busy() {
        let peers = [(peer(1), serving(0.0), 5)];
        assert_eq!(
            rank_targets(own(4242, 0.9, false), &peers),
            [Target::Local(4242), to_peer(1)],
            "whatever its load"
        );
    }

    #[test]
    fn skips_own_when_paused_or_busy() {
        let peers = [(peer(1), serving(0.4), 30)];
        // A paused or draining runner has no `own()`.
        assert_eq!(rank_targets(None, &peers), [to_peer(1)]);
        assert_eq!(
            rank_targets(own(4242, 1.0, true), &peers),
            [to_peer(1), Target::Local(4242)]
        );
    }

    #[test]
    fn orders_peers_by_lowest_load_then_rtt() {
        let peers = [
            (peer(1), serving(0.5), 10),
            (peer(2), serving(0.1), 80),
            (peer(3), serving(0.1), 20),
            (peer(4), status(LoomState::Loading, 0.0), 1),
            (peer(5), status(LoomState::Paused, 0.0), 1),
        ];
        assert_eq!(
            rank_targets(None, &peers),
            [to_peer(3), to_peer(2), to_peer(1)],
            "(0.1, 20), (0.1, 80), (0.5, 10); only serving peers"
        );

        let (low, high) = if node(6) < node(7) { (6, 7) } else { (7, 6) };
        let tied = [
            (peer(high), serving(0.2), 15),
            (peer(low), serving(0.2), 15),
        ];
        assert_eq!(
            rank_targets(None, &tied),
            [to_peer(low), to_peer(high)],
            "then by node id"
        );
    }

    #[test]
    fn ignores_stale_peer_status() {
        let mut loads = PeerLoads::default();
        let base = Instant::now();
        loads.update(node(1), serving(0.1), 40, base);
        loads.update(node(2), serving(0.3), 60, base + Duration::from_secs(10));
        let now = base + Duration::from_secs(31);

        let fresh = loads.fresh(now);
        assert_eq!(
            fresh,
            [(node(2), serving(0.3), 60)],
            "node 1 was last seen 31 s ago"
        );
        let peers: Vec<(PeerAddr, PeerStatus, u32)> = fresh
            .into_iter()
            .map(|(node_id, s, rtt)| {
                (
                    PeerAddr {
                        node_id,
                        addr: None,
                    },
                    s,
                    rtt,
                )
            })
            .collect();
        assert_eq!(rank_targets(None, &peers), [to_peer(2)]);

        loads.update(node(1), serving(0.1), 45, now);
        assert_eq!(loads.fresh(now).len(), 2, "a new status is fresh again");
    }

    #[test]
    fn falls_back_to_own_busy_copy_when_no_peer() {
        assert_eq!(
            rank_targets(own(4242, 1.0, true), &[]),
            [Target::Local(4242)]
        );
        let not_serving = [(peer(1), status(LoomState::Loading, 0.0), 5)];
        assert_eq!(
            rank_targets(own(4242, 1.0, true), &not_serving),
            [Target::Local(4242)]
        );
        assert!(rank_targets(None, &not_serving).is_empty());
    }

    /// The supervisor drives runners from spawned tasks.
    #[test]
    fn runner_futures_are_send() {
        fn send<T: Send>(_: &T) {}
        fn check(r: &mut InternetRunner, loom: &RuntimeLoom, model: &CatalogueModel) {
            send(&r.apply(loom, model, &Gate::Run, true));
            send(&r.stop());
        }
        let _ = check;
    }

    #[tokio::test(start_paused = true)]
    async fn insufficient_config_memory_reports_give_at_least() {
        let (spawn, record) = fake_spawn();
        let mut runner = InternetRunner::new(LOOM.into(), Some("MTL0".into()), spawn);
        assert_eq!(model().memory_gb, 13.6);

        runner
            .apply(&internet_loom(10.0), model(), &Gate::Run, true)
            .await;
        assert_eq!(
            runner.status(),
            (LoomState::Idle, Some("Needs 14 GB on this machine".into()))
        );
        assert_eq!(runner.own(), None);
        assert!(spawned(&record).args.is_empty());

        runner
            .apply(&internet_loom(13.6), model(), &Gate::Run, true)
            .await;
        assert_eq!(
            runner.status(),
            (LoomState::Loading, None),
            "exactly enough"
        );
        assert_eq!(spawned(&record).args.len(), 1);
        runner.stop().await;
    }

    /// What a copy launches with.
    async fn copy_args() -> Vec<String> {
        let (spawn, record) = fake_spawn();
        let mut runner = InternetRunner::new(LOOM.into(), Some("MTL0".into()), spawn);
        runner
            .apply(&internet_loom(16.0), model(), &Gate::Run, true)
            .await;
        let args = spawned(&record).args[0].to_args();
        runner.stop().await;
        args
    }

    /// The value after each `flag`, so a flag given twice can't pass as once.
    fn flag_values<'a>(args: &'a [String], flag: &str) -> Vec<&'a str> {
        args.windows(2)
            .filter(|w| w[0] == flag)
            .map(|w| w[1].as_str())
            .collect()
    }

    #[tokio::test(start_paused = true)]
    async fn every_llama_server_pins_cache_ram() {
        assert_eq!(flag_values(&copy_args().await, "--cache-ram"), ["0"]);
    }

    #[tokio::test(start_paused = true)]
    async fn every_head_pins_checkpoints() {
        assert_eq!(flag_values(&copy_args().await, "--ctx-checkpoints"), ["4"]);
    }

    #[tokio::test(start_paused = true)]
    async fn pause_drains_before_stopping() {
        let (spawn, record) = fake_spawn();
        let mut runner = InternetRunner::new(LOOM.into(), Some("MTL0".into()), spawn);
        let loom = internet_loom(16.0);
        let pause = Gate::Pause {
            reason: Some(reasons::ON_BATTERY),
        };

        runner.apply(&loom, model(), &Gate::Run, true).await;
        assert_eq!(runner.status(), (LoomState::Loading, None));
        assert_eq!(runner.own(), None, "not before it is ready");
        let port = {
            let record = spawned(&record);
            let args = &record.args[0];
            assert_eq!(args.ngl, Ngl::All);
            assert_eq!(args.devices, ["MTL0"]);
            assert!(args.rpc.is_empty() && args.tensor_split.is_empty());
            assert_eq!(args.model, PathBuf::from(format!("{MODEL}.gguf")));
            args.port
        };
        assert!(eventually(|| runner.status() == (LoomState::Serving, None)).await);
        assert_eq!(
            runner.own(),
            Some(OwnServing {
                port,
                load: 0.0,
                busy: false
            })
        );

        // A request in flight keeps the process through the pause.
        let request = runner.meter().begin(Instant::now());
        assert!(runner.own().unwrap().busy);
        runner.apply(&loom, model(), &pause, true).await;
        assert_eq!(runner.own(), None, "new requests go elsewhere at once");
        assert_eq!(runner.status(), (LoomState::Paused, None));
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(exited(&record), 0, "still draining");

        // Resumed mid-drain, the same process serves again.
        runner.apply(&loom, model(), &Gate::Run, true).await;
        assert_eq!(runner.status(), (LoomState::Serving, None));
        assert_eq!(runner.own().map(|o| o.port), Some(port));
        assert_eq!(spawned(&record).args.len(), 1);

        runner.apply(&loom, model(), &pause, true).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(exited(&record), 0);
        drop(request);
        assert!(
            eventually(|| exited(&record) == 1).await,
            "stops once nothing is in flight"
        );

        // A request that outlasts the drain: the process stops after DRAIN_SECS.
        runner.apply(&loom, model(), &Gate::Run, true).await;
        assert!(eventually(|| runner.status() == (LoomState::Serving, None)).await);
        assert_eq!(spawned(&record).args.len(), 2);
        let _request = runner.meter().begin(Instant::now());
        runner.apply(&loom, model(), &pause, true).await;
        tokio::time::sleep(Duration::from_secs(DRAIN_SECS - 1)).await;
        settle().await;
        assert_eq!(exited(&record), 1, "the drain waits up to DRAIN_SECS");
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(eventually(|| exited(&record) == 2).await);
        assert_eq!(runner.status(), (LoomState::Paused, None));
        assert_eq!(runner.own(), None);
    }

    #[tokio::test(start_paused = true)]
    async fn stop_does_not_drain() {
        let (spawn, record) = fake_spawn();
        let mut runner = InternetRunner::new(LOOM.into(), None, spawn);
        runner
            .apply(&internet_loom(16.0), model(), &Gate::Run, true)
            .await;
        {
            let record = spawned(&record);
            assert_eq!(
                record.args[0].ngl,
                Ngl::Layers(0),
                "no accelerator: the CPU"
            );
            assert!(record.args[0].devices.is_empty());
        }
        assert!(eventually(|| runner.status() == (LoomState::Serving, None)).await);

        let _request = runner.meter().begin(Instant::now());
        let (clock, wall) = (Instant::now(), std::time::Instant::now());
        runner.stop().await;
        assert!(
            clock.elapsed() < Duration::from_secs(DRAIN_SECS),
            "no drain"
        );
        assert!(wall.elapsed() < Duration::from_secs(6));
        assert_eq!(runner.status(), (LoomState::Idle, None));
        assert_eq!(runner.own(), None);
        assert!(eventually(|| exited(&record) == 1).await);
    }
}

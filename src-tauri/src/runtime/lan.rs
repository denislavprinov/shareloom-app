//! Lan looms: the layer split, this machine's role in a loom (head, worker or idle), and the runner
//! that keeps the head's `llama-server` or the worker's `ggml-rpc-server` running.

use std::collections::hash_map::DefaultHasher;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::io;
use std::iter;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

use anyhow::{Context as _, ensure};
use futures_util::StreamExt as _;
use futures_util::future::join_all;
use futures_util::stream::FuturesUnordered;
use iroh::EndpointId;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use super::catalogue::CatalogueModel;
use super::engine::{ENGINE_BUILD, Engine, EngineDevice, parse_devices};
use super::gate::Gate;
use super::internet::{Busy, LoadMeter};
use super::sidecar::{
    self, LlamaServerArgs, Ngl, ProcEvent, RpcServerArgs, Supervised, free_loopback_port,
};
use super::transport::{BiStream, Hello, PeerAddr, accept_hello};
use super::types::{LoomState, RuntimeLoom, reasons};

/// A head reloads once its fingerprint has been stable this long.
const DEBOUNCE: Duration = Duration::from_secs(5);
/// A worker whose tunnel isn't open within this long is left out of the split.
const TUNNEL_TIMEOUT: Duration = Duration::from_secs(10);
/// A reload that left workers out probes them after this, doubling up to `RETRY_MAX`.
const RETRY_FIRST: Duration = Duration::from_secs(30);
const RETRY_MAX: Duration = Duration::from_secs(8 * 60);
/// After the head's process crashed while it had workers, re-split at most this many times before it
/// is ready again; after that its own restarts (and give-up) take over.
const CRASH_RESPLITS: u32 = 2;
/// A worker's GPU cap applies while tunnel bytes flowed this recently.
const TRAFFIC_WINDOW: Duration = Duration::from_secs(1);
const THROTTLE_EVERY: Duration = Duration::from_millis(250);
/// `--rpc … --list-devices` reaches every worker through its tunnel.
const RPC_LIST_TIMEOUT: Duration = Duration::from_secs(30);
const HELLO_V: u8 = 1;
/// Memory amounts are tenths of a GB; differences below this are rounding.
const GB_EPSILON: f64 = 1e-6;

/// One member of a split and the memory it gives the loom.
#[derive(Debug, Clone, PartialEq)]
pub struct SplitMember {
    pub machine_id: String,
    pub given_gb: f64,
}

/// How a model's layers spread over the head and its workers. `ranges` holds each member's inclusive
/// `[first, last]` layers, the head first; `ngl` and `tensor_split` are the head's `-ngl` and `-ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SplitPlan {
    pub ngl: Ngl,
    pub tensor_split: Vec<u32>,
    pub ranges: Vec<(String, [u32; 2])>,
}

/// Splits `total_layers` in proportion to the given memory: the head first, then the workers by
/// machine id, each with at least one layer and contiguous from layer 0. A GPU head offloads every
/// layer (`-dev <gpu>,<rpc…>`, every count in `-ts`); a CPU-only head keeps its own layers, the first
/// ones, on the CPU and offloads the workers' (`-dev <rpc…>`, the workers' counts in `-ts`).
pub fn plan_split(
    total_layers: u32,
    head: &SplitMember,
    head_has_gpu: bool,
    workers: &[SplitMember],
) -> SplitPlan {
    let mut members: Vec<&SplitMember> = workers.iter().collect();
    members.sort_by(|a, b| a.machine_id.cmp(&b.machine_id));
    members.insert(0, head);
    let givens: Vec<f64> = members.iter().map(|m| m.given_gb).collect();
    let counts = layer_counts(total_layers, &givens);
    let mut first = 0;
    let ranges = members
        .iter()
        .zip(&counts)
        .map(|(member, &count)| {
            let range = [first, (first + count).saturating_sub(1)];
            first += count;
            (member.machine_id.clone(), range)
        })
        .collect();
    let (ngl, tensor_split) = if head_has_gpu {
        (Ngl::All, counts)
    } else {
        (Ngl::Layers(total_layers - counts[0]), counts[1..].to_vec())
    };
    SplitPlan {
        ngl,
        tensor_split,
        ranges,
    }
}

/// Largest remainder of `total × given / Σgiven` (equal shares when nothing is given; ties go to the
/// earlier member). A member left at 0 then takes a layer from the member with the most, the later
/// one on a tie.
fn layer_counts(total: u32, givens: &[f64]) -> Vec<u32> {
    let weights: Vec<f64> = givens.iter().map(|g| g.max(0.0)).collect();
    let sum: f64 = weights.iter().sum();
    let quotas: Vec<f64> = weights
        .iter()
        .map(|w| {
            if sum > 0.0 {
                f64::from(total) * w / sum
            } else {
                f64::from(total) / weights.len() as f64
            }
        })
        .collect();
    let mut counts: Vec<u32> = quotas.iter().map(|q| q.floor() as u32).collect();
    let left = total.saturating_sub(counts.iter().sum::<u32>());
    let remainder = |i: usize| quotas[i] - quotas[i].floor();
    let mut by_remainder: Vec<usize> = (0..counts.len()).collect();
    by_remainder.sort_by(|&a, &b| remainder(b).total_cmp(&remainder(a)));
    for &i in by_remainder.iter().cycle().take(left as usize) {
        counts[i] += 1;
    }
    while let Some(empty) = counts.iter().position(|&n| n == 0) {
        // `max_by_key` returns the last of equal maxima.
        let Some((most, &n)) = counts.iter().enumerate().max_by_key(|&(_, &n)| n) else {
            break;
        };
        if n <= 1 {
            break;
        }
        counts[most] -= 1;
        counts[empty] += 1;
    }
    counts
}

/// The whole GB by which the given memory falls short of the model's, `None` when it covers it.
pub fn memory_short_gb(model_gb: f64, givens: &[f64]) -> Option<u32> {
    let short = model_gb - givens.iter().sum::<f64>();
    (short > GB_EPSILON).then(|| (short - GB_EPSILON).ceil() as u32)
}

/// A worker the head splits the model with.
#[derive(Debug, Clone, PartialEq)]
pub struct LanWorker {
    pub machine_id: String,
    pub peer: PeerAddr,
    pub given_gb: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum LanRole {
    /// This machine is the loom's head and has the model; `workers` are ordered by machine id.
    Head {
        workers: Vec<LanWorker>,
    },
    /// Another online member is the head; this machine runs layers for it.
    Worker {
        head: PeerAddr,
    },
    Idle {
        reason: &'static str,
    },
}

/// This machine's part in a lan loom. The head's workers are the online peers that give memory: Plan 2
/// counts a paused peer as online, and it refuses the tunnel, so the head drops it.
pub fn lan_role(loom: &RuntimeLoom, my_machine_id: &str, model_ready: bool) -> LanRole {
    let waiting = LanRole::Idle {
        reason: reasons::WAITING_FOR_HEAD,
    };
    let Some(head) = &loom.head else {
        return waiting;
    };
    if head.machine_id == my_machine_id {
        if !model_ready {
            return waiting;
        }
        let mut workers: Vec<LanWorker> = loom
            .peers
            .iter()
            .filter(|p| p.online)
            .filter_map(|p| {
                let given_gb = p.given_memory_gb.filter(|&g| g > 0.0)?;
                match PeerAddr::from_peer(p) {
                    Ok(peer) => Some(LanWorker {
                        machine_id: p.machine_id.clone(),
                        peer,
                        given_gb,
                    }),
                    Err(e) => {
                        log::warn!("lan loom {}: {e}", loom.loom_id);
                        None
                    }
                }
            })
            .collect();
        workers.sort_by(|a, b| a.machine_id.cmp(&b.machine_id));
        return LanRole::Head { workers };
    }
    let Some(head) = loom
        .peers
        .iter()
        .find(|p| p.online && p.machine_id == head.machine_id)
    else {
        return waiting;
    };
    match PeerAddr::from_peer(head) {
        Ok(head) => LanRole::Worker { head },
        Err(e) => {
            log::warn!("lan loom {}: {e}", loom.loom_id);
            waiting
        }
    }
}

/// What a head's split depends on: the role's kind, the head machine, the members' given memory
/// (rounded to 0.5 GB) and the model. Addresses, uids and load never enter it, so presence churn
/// never reloads the head.
pub fn fingerprint(loom: &RuntimeLoom, role: &LanRole) -> u64 {
    let half_gb = |gb: f64| (gb * 2.0).round() as i64;
    let head = loom.head.as_ref().map(|h| h.machine_id.as_str());
    let kind: u8 = match role {
        LanRole::Head { .. } => 0,
        LanRole::Worker { .. } => 1,
        LanRole::Idle { .. } => 2,
    };
    let mut members: Vec<(&str, i64)> = match role {
        LanRole::Head { workers } => workers
            .iter()
            .map(|w| (w.machine_id.as_str(), half_gb(w.given_gb)))
            .chain(head.map(|h| (h, half_gb(loom.config.memory_gb))))
            .collect(),
        LanRole::Worker { .. } | LanRole::Idle { .. } => loom
            .peers
            .iter()
            .filter(|p| p.online)
            .filter_map(|p| Some((p.machine_id.as_str(), half_gb(p.given_memory_gb?))))
            .collect(),
    };
    members.sort_unstable();
    let mut hasher = DefaultHasher::new();
    (kind, head, members, &loom.model_id).hash(&mut hasher);
    hasher.finish()
}

/// What the runner needs from the rest of the runtime: tunnels, the engine's devices and processes,
/// and this machine's identity and files. The supervisor implements it; tests use a fake.
///
/// The async methods return `Send` futures (an impl may still write `async fn`): the supervisor
/// drives the runner from spawned tasks.
pub trait LanEnv: Send + Sync {
    /// A loopback port tunnelled to the worker `peer`, every stream starting with `hello`. The env
    /// keeps the tunnel open until `close_tunnel`.
    fn open_tunnel(
        &self,
        peer: &PeerAddr,
        hello: Hello,
    ) -> impl Future<Output = anyhow::Result<u16>> + Send;
    /// The `-dev` name of each tunnel port's RPC device, in the order of `ports` (`list_rpc_devices`).
    fn rpc_device_names(
        &self,
        ports: &[u16],
    ) -> impl Future<Output = anyhow::Result<Vec<String>>> + Send;
    /// The first accelerator `Engine::devices` lists (`MTL0`, `Vulkan0`, `CUDA0`); `None` means the
    /// CPU only.
    fn local_gpu(&self) -> impl Future<Output = Option<String>> + Send;
    /// `llama-server` under supervision, its events sent to `events`.
    fn spawn_head(&self, args: LlamaServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised;
    /// `ggml-rpc-server` under supervision, its events sent to `events`.
    fn spawn_worker(&self, args: RpcServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised;
    /// Drops the tunnel `open_tunnel` returned `port` for.
    fn close_tunnel(&self, port: u16);
    /// This machine's id, which tells whether it is the loom's head.
    fn machine_id(&self) -> &str;
    /// The ready model file, `<model_dir>/<modelId>.gguf`.
    fn model_path(&self, model: &CatalogueModel) -> PathBuf;
}

/// Each port's RPC device name: the first device named `RPC<i>` whose description is
/// `127.0.0.1:<port>` (b11669 prints `  RPC0: 127.0.0.1:50060 (12124 MiB, 12123 MiB free)`).
pub fn rpc_names(devices: &[EngineDevice], ports: &[u16]) -> anyhow::Result<Vec<String>> {
    ports
        .iter()
        .map(|port| {
            let addr = format!("127.0.0.1:{port}");
            devices
                .iter()
                .find(|d| d.name.starts_with("RPC") && d.description == addr)
                .map(|d| d.name.clone())
                .with_context(|| format!("no RPC device for {addr}"))
        })
        .collect()
}

/// `llama-server --rpc 127.0.0.1:<ports> --list-devices` (`--rpc` first), mapped by `rpc_names`. It
/// reaches every worker through its tunnel.
pub async fn list_rpc_devices(engine: &Engine, ports: &[u16]) -> anyhow::Result<Vec<String>> {
    let servers: Vec<String> = ports.iter().map(|p| format!("127.0.0.1:{p}")).collect();
    let mut command = tokio::process::Command::new(&engine.server);
    command
        .args(["--rpc", &servers.join(","), "--list-devices"])
        .env_clear()
        .envs(sidecar::engine_env(engine, sidecar::inherited_env()))
        .env("GGML_RPC_NO_RDMA", "1")
        .current_dir(&engine.lib_dir)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    sidecar::no_window(&mut command);
    let output = tokio::time::timeout(RPC_LIST_TIMEOUT, command.output())
        .await
        .context("--rpc --list-devices timed out")?
        .with_context(|| format!("run {}", engine.server.display()))?;
    ensure!(
        output.status.success(),
        "--rpc --list-devices failed ({}): {}",
        output.status,
        String::from_utf8_lossy(&output.stderr).trim()
    );
    rpc_names(
        &parse_devices(&String::from_utf8_lossy(&output.stdout)),
        ports,
    )
}

/// Where a process stands, from its `ProcEvent`s.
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

/// Tunnel ports, closed through the env when this drops (also when a reload is aborted).
struct Tunnels {
    ports: Vec<u16>,
    close: Arc<dyn Fn(u16) + Send + Sync>,
}

impl Tunnels {
    fn new<E: LanEnv + 'static>(env: &Arc<E>) -> Tunnels {
        let env = env.clone();
        Tunnels {
            ports: Vec::new(),
            close: Arc::new(move |port| env.close_tunnel(port)),
        }
    }
}

impl Drop for Tunnels {
    fn drop(&mut self) {
        for &port in &self.ports {
            (self.close)(port);
        }
    }
}

struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// The head's `llama-server` and the tunnels to its workers.
struct HeadProc {
    id: u64,
    proc: Supervised,
    health: Proc,
    /// It was `Ready` at least once.
    was_ready: bool,
    port: u16,
    range: [u32; 2],
    tunnels: Tunnels,
    throttle: AbortOnDrop,
}

/// The worker's `ggml-rpc-server`, for the head `head`.
struct WorkerProc {
    id: u64,
    proc: Supervised,
    health: Proc,
    port: u16,
    head: EndpointId,
    /// From the head's `Hello`.
    layers: Option<[u32; 2]>,
    traffic: Arc<Traffic>,
    throttle: AbortOnDrop,
}

async fn stop_head(head: Option<HeadProc>) {
    if let Some(HeadProc {
        proc,
        tunnels,
        throttle,
        ..
    }) = head
    {
        drop(throttle);
        proc.stop().await;
        drop(tunnels);
    }
}

async fn stop_worker(worker: Option<WorkerProc>) {
    if let Some(WorkerProc { proc, throttle, .. }) = worker {
        drop(throttle);
        proc.stop().await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Current {
    Stopped,
    Paused,
    Idle(&'static str),
    Head,
    Worker,
}

struct State {
    current: Current,
    /// Bumped by every arm, pause, stop and role change: a reload of an older epoch changes nothing.
    epoch: u64,
    /// A head reload is armed and hasn't spawned or stopped short yet.
    reloading: bool,
    /// The last reload found the memory short: `NEEDS_MORE_ONLINE`, filled in.
    short: Option<String>,
    head: Option<HeadProc>,
    worker: Option<WorkerProc>,
    cap_pct: u8,
    last_id: u64,
}

impl State {
    fn next_id(&mut self) -> u64 {
        self.last_id += 1;
        self.last_id
    }
}

type Shared = Arc<Mutex<State>>;

fn lock(state: &Mutex<State>) -> MutexGuard<'_, State> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One lan loom on this machine: the head's `llama-server` over its workers' tunnels, or this
/// machine's `ggml-rpc-server` for another head.
pub struct LanRunner<E: LanEnv> {
    loom_id: String,
    env: Arc<E>,
    /// The loom's requests to the head's `llama-server`; its GPU cap applies while one is in flight.
    meter: Arc<LoadMeter>,
    state: Shared,
    /// The fingerprint of the head reload armed last; cleared by `stop`, a pause and a role change.
    armed: Option<u64>,
    reload: Option<AbortOnDrop>,
}

impl<E: LanEnv + 'static> LanRunner<E> {
    pub fn new(loom_id: String, env: E) -> LanRunner<E> {
        LanRunner::with_meter(loom_id, env, Arc::new(LoadMeter::new()))
    }

    /// `meter` is the loom's: every request the head's `llama-server` runs (the endpoint's own and the
    /// members') holds a guard on it.
    pub fn with_meter(loom_id: String, env: E, meter: Arc<LoadMeter>) -> LanRunner<E> {
        LanRunner {
            loom_id,
            env: Arc::new(env),
            meter,
            state: Arc::new(Mutex::new(State {
                current: Current::Stopped,
                epoch: 0,
                reloading: false,
                short: None,
                head: None,
                worker: None,
                cap_pct: 100,
                last_id: 0,
            })),
            armed: None,
            reload: None,
        }
    }

    /// Returns quickly. A head arms a reload when its fingerprint changed (it runs 5 s later, and an
    /// equal fingerprint changes nothing); a worker starts its `rpc-server` at once and keeps it
    /// across head changes; a pause or any other role stops what runs.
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
            if let Some(head) = &state.head {
                head.proc
                    .throttle()
                    .set(state.cap_pct, self.meter.in_flight() > 0);
            }
        }
        if matches!(gate, Gate::Pause { .. }) {
            self.halt(Current::Paused).await;
            return;
        }
        let role = lan_role(loom, self.env.machine_id(), model_ready);
        let print = fingerprint(loom, &role);
        match role {
            LanRole::Idle { reason } => self.halt(Current::Idle(reason)).await,
            LanRole::Worker { head } => {
                self.leave_head().await;
                self.run_worker(head.node_id).await;
            }
            LanRole::Head { workers } => {
                let worker = lock(&self.state).worker.take();
                stop_worker(worker).await;
                if self.armed != Some(print) {
                    self.arm(print, loom, model, workers);
                }
            }
        }
    }

    /// Stops everything at once, without a drain (the loom left the sync).
    pub async fn stop(&mut self) {
        self.halt(Current::Stopped).await;
    }

    /// `(state, layers, is_head, error)`. A paused runner reports `paused` with no reason of its own.
    pub fn status(&self) -> (LoomState, Option<[u32; 2]>, bool, Option<String>) {
        let state = lock(&self.state);
        match state.current {
            Current::Stopped => (LoomState::Idle, None, false, None),
            Current::Paused => (LoomState::Paused, None, false, None),
            Current::Idle(reason) => (LoomState::Idle, None, false, Some(reason.into())),
            Current::Head => match (&state.short, &state.head) {
                (Some(short), _) => (LoomState::Idle, None, true, Some(short.clone())),
                (None, Some(head)) if !state.reloading => match head.health {
                    Proc::Ready => (LoomState::Serving, Some(head.range), true, None),
                    other => {
                        let (s, error) = other.unready();
                        (s, Some(head.range), true, error)
                    }
                },
                (None, _) => (LoomState::Loading, None, true, None),
            },
            Current::Worker => match &state.worker {
                Some(worker) => match (worker.health, worker.layers) {
                    (Proc::Ready, Some(layers)) => (LoomState::Serving, Some(layers), false, None),
                    (Proc::Ready, None) => (LoomState::Idle, None, false, None),
                    (other, _) => {
                        let (s, error) = other.unready();
                        (s, None, false, error)
                    }
                },
                None => (LoomState::Loading, None, false, None),
            },
        }
    }

    /// The head's `llama-server` port once it is ready (also while a reload waits out its 5 s).
    pub fn head_port(&self) -> Option<u16> {
        let state = lock(&self.state);
        state
            .head
            .as_ref()
            .filter(|h| state.current == Current::Head && h.health == Proc::Ready)
            .map(|h| h.port)
    }

    /// A stream from the loom's head (the transport checked who sent it): records `hello.layers`, then
    /// pipes the stream to the local `rpc-server` until it closes. `Err(NOT_SERVING)` before any reply
    /// while paused or without a ready `rpc-server`. The future doesn't borrow the runner, so a
    /// long-lived stream never holds it.
    pub fn on_rpc_stream(
        &self,
        hello: Hello,
        s: BiStream,
    ) -> impl Future<Output = Result<(), String>> + Send + use<E> {
        let admitted = {
            let mut state = lock(&self.state);
            let working = state.current == Current::Worker;
            match state.worker.as_mut() {
                Some(worker) if working && worker.health == Proc::Ready => {
                    if hello.layers.is_some() {
                        worker.layers = hello.layers;
                    }
                    Ok((worker.port, worker.traffic.clone()))
                }
                _ => Err(reasons::NOT_SERVING.to_owned()),
            }
        };
        async move {
            let (port, traffic) = admitted?;
            let mut s = s;
            accept_hello(&mut s).await.map_err(|e| e.to_string())?;
            pipe_metered(s, port, traffic)
                .await
                .map_err(|e| e.to_string())
        }
    }

    /// Aborts a pending reload and stops both processes (the head's tunnels go with it).
    async fn halt(&mut self, current: Current) {
        self.reload = None;
        self.armed = None;
        let (head, worker) = {
            let mut state = lock(&self.state);
            state.epoch += 1;
            state.current = current;
            state.reloading = false;
            state.short = None;
            (state.head.take(), state.worker.take())
        };
        tokio::join!(stop_head(head), stop_worker(worker));
    }

    async fn leave_head(&mut self) {
        self.reload = None;
        self.armed = None;
        let head = {
            let mut state = lock(&self.state);
            state.epoch += 1;
            state.reloading = false;
            state.short = None;
            state.head.take()
        };
        stop_head(head).await;
    }

    fn arm(
        &mut self,
        print: u64,
        loom: &RuntimeLoom,
        model: &CatalogueModel,
        workers: Vec<LanWorker>,
    ) {
        self.armed = Some(print);
        let epoch = {
            let mut state = lock(&self.state);
            state.epoch += 1;
            state.current = Current::Head;
            state.reloading = true;
            state.short = None;
            state.epoch
        };
        let job = Reload {
            loom_id: self.loom_id.clone(),
            head: SplitMember {
                machine_id: self.env.machine_id().to_owned(),
                given_gb: loom.config.memory_gb,
            },
            workers,
            model: model.clone(),
        };
        // Replacing the handle aborts the reload armed before.
        let task = tokio::spawn(head_loop(
            self.env.clone(),
            self.state.clone(),
            epoch,
            job,
            self.meter.clone(),
        ));
        self.reload = Some(AbortOnDrop(task));
    }

    async fn run_worker(&mut self, head: EndpointId) {
        {
            let mut state = lock(&self.state);
            state.current = Current::Worker;
            if let Some(worker) = state.worker.as_mut() {
                if worker.head != head {
                    // A new head assigns its own layers.
                    worker.head = head;
                    worker.layers = None;
                }
                return;
            }
        }
        let device = self.env.local_gpu().await;
        let port = match free_loopback_port() {
            Ok(port) => port,
            Err(e) => {
                log::warn!("lan loom {}: no port for the rpc-server: {e}", self.loom_id);
                return;
            }
        };
        let (events, rx) = mpsc::channel(16);
        let traffic = Arc::new(Traffic::new());
        let mut state = lock(&self.state);
        let id = state.next_id();
        let proc = self
            .env
            .spawn_worker(RpcServerArgs { port, device }, events);
        let throttle = tokio::spawn(throttle_worker(self.state.clone(), id, traffic.clone()));
        state.worker = Some(WorkerProc {
            id,
            proc,
            health: Proc::Starting,
            port,
            head,
            layers: None,
            traffic,
            throttle: AbortOnDrop(throttle),
        });
        drop(state);
        tokio::spawn(watch(self.state.clone(), id, rx, None));
    }
}

/// What a head reload splits, as it was when armed.
struct Reload {
    loom_id: String,
    head: SplitMember,
    workers: Vec<LanWorker>,
    model: CatalogueModel,
}

impl Reload {
    fn givens(&self, workers: &[LanWorker]) -> Vec<f64> {
        iter::once(self.head.given_gb)
            .chain(workers.iter().map(|w| w.given_gb))
            .collect()
    }

    fn split(&self, head_has_gpu: bool, workers: &[LanWorker]) -> SplitPlan {
        let members: Vec<SplitMember> = workers
            .iter()
            .map(|w| SplitMember {
                machine_id: w.machine_id.clone(),
                given_gb: w.given_gb,
            })
            .collect();
        plan_split(self.model.layers, &self.head, head_has_gpu, &members)
    }

    fn short(&self, workers: &[LanWorker]) -> Option<u32> {
        memory_short_gb(self.model.memory_gb, &self.givens(workers))
    }

    /// The armed workers that aren't in `open`.
    fn left_out(&self, open: &[LanWorker]) -> Vec<LanWorker> {
        self.workers
            .iter()
            .filter(|w| !open.iter().any(|o| o.machine_id == w.machine_id))
            .cloned()
            .collect()
    }
}

/// A head's reloads, until the next arm, pause or stop. The first runs after the 5 s debounce. Another
/// follows (debounced too) when the head's process crashes while it has workers: a worker that paused
/// or left takes its RPC device with it, and the head's fingerprint can't see a pause. And one runs at
/// once when a worker the last reload left out accepts a probe (after 30 s, doubling up to 8 min); a
/// worker that keeps refusing never stops the running head.
async fn head_loop<E: LanEnv + 'static>(
    env: Arc<E>,
    state: Shared,
    epoch: u64,
    job: Reload,
    meter: Arc<LoadMeter>,
) {
    let mut debounce = true;
    let mut retry = RETRY_FIRST;
    let mut crash_resplits = 0;
    loop {
        if debounce {
            tokio::time::sleep(DEBOUNCE).await;
        }
        let (head, left_out) = match reload(&env, &state, epoch, &job, &meter).await {
            Reloaded::Superseded => return,
            Reloaded::NoPort => {
                tokio::time::sleep(retry).await;
                retry = (retry * 2).min(RETRY_MAX);
                debounce = false;
                continue;
            }
            Reloaded::Short { left_out } => (None, left_out),
            Reloaded::Spawned { id, lost, left_out } => (Some((id, lost)), left_out),
        };
        if left_out.is_empty() {
            retry = RETRY_FIRST;
            // Nobody to probe, and no head with workers to watch (alone, or short with every
            // worker): only a new fingerprint changes anything.
            if !matches!(head, Some((_, Some(_)))) {
                return;
            }
        }
        loop {
            let crashed = async {
                match &head {
                    Some((_, Some(lost))) => lost.notified().await,
                    _ => std::future::pending().await,
                }
            };
            let probe_due = async {
                if left_out.is_empty() {
                    std::future::pending().await
                } else {
                    tokio::time::sleep(retry).await;
                }
            };
            tokio::select! {
                () = crashed => {
                    let Some((id, _)) = &head else { return };
                    let was_ready = {
                        let state = lock(&state);
                        match state.head.as_ref().filter(|h| state.epoch == epoch && h.id == *id) {
                            Some(head) => head.was_ready,
                            None => return,
                        }
                    };
                    if was_ready {
                        crash_resplits = 0;
                    }
                    if crash_resplits < CRASH_RESPLITS {
                        crash_resplits += 1;
                        log::info!("lan loom {}: the head stopped, splitting again", job.loom_id);
                        debounce = true;
                        break;
                    }
                }
                () = probe_due => {
                    let accepted = any_accepts(&env, &job, &left_out).await;
                    retry = (retry * 2).min(RETRY_MAX);
                    if accepted {
                        debounce = false;
                        break;
                    }
                }
            }
        }
        if !begin_resplit(&state, epoch) {
            return;
        }
    }
}

/// How a reload ended.
enum Reloaded {
    /// A newer arm, a pause or a stop took over.
    Superseded,
    /// The head runs as `id`. `lost` (only with workers) is notified when its process crashes;
    /// `left_out` are the armed workers it couldn't reach.
    Spawned {
        id: u64,
        lost: Option<Arc<Notify>>,
        left_out: Vec<LanWorker>,
    },
    /// The memory is short (`NEEDS_MORE_ONLINE`); `left_out` might make it up.
    Short { left_out: Vec<LanWorker> },
    /// No free port for `llama-server`: the whole reload runs again later.
    NoPort,
}

/// The head reports `loading` while it splits again; false when the epoch moved on.
fn begin_resplit(state: &Mutex<State>, epoch: u64) -> bool {
    let mut state = lock(state);
    if state.epoch != epoch {
        return false;
    }
    state.reloading = true;
    state.short = None;
    true
}

/// One reload: the tunnels (steps 1–2), the memory check (3) and the new `llama-server` (4), capped at
/// the loom's GPU cap while `meter` has a request in flight.
async fn reload<E: LanEnv + 'static>(
    env: &Arc<E>,
    state: &Shared,
    epoch: u64,
    job: &Reload,
    meter: &Arc<LoadMeter>,
) -> Reloaded {
    // ggml-rpc-server serves one client at a time: the old head lets go of its workers first, or the
    // new tunnels' device listing would wait for it.
    let old = {
        let mut state = lock(state);
        if state.epoch != epoch {
            return Reloaded::Superseded;
        }
        state.head.take()
    };
    stop_head(old).await;
    let gpu = env.local_gpu().await;
    // Short even with every worker: no tunnel to open.
    if let Some(gb) = job.short(&job.workers) {
        return short(state, epoch, gb, Vec::new());
    }
    let (mut plan, mut tunnels, mut workers) = open_split(env, job, gpu.is_some()).await;
    if let Some(gb) = job.short(&workers) {
        return short(state, epoch, gb, job.left_out(&workers));
    }
    let mut names = Vec::new();
    if !tunnels.ports.is_empty() {
        match env.rpc_device_names(&tunnels.ports).await {
            Ok(found) => names = found,
            Err(e) => {
                log::warn!(
                    "lan loom {}: no RPC devices, serving alone: {e}",
                    job.loom_id
                );
                tunnels = Tunnels::new(env);
                workers.clear();
                plan = job.split(gpu.is_some(), &[]);
                if let Some(gb) = job.short(&[]) {
                    return short(state, epoch, gb, job.left_out(&[]));
                }
            }
        }
    }
    let left_out = job.left_out(&workers);
    let port = match free_loopback_port() {
        Ok(port) => port,
        Err(e) => {
            log::warn!("lan loom {}: no port for llama-server: {e}", job.loom_id);
            return Reloaded::NoPort;
        }
    };
    let args = LlamaServerArgs {
        model: env.model_path(&job.model),
        port,
        api_key: launch_key(),
        ngl: plan.ngl,
        rpc: tunnels.ports.clone(),
        devices: gpu.into_iter().chain(names).collect(),
        tensor_split: plan.tensor_split,
        extra: Vec::new(),
    };
    let (events, rx) = mpsc::channel(16);
    // Before the first `set`, so no request start or end is missed.
    let busy = meter.watch();
    let lost = (!workers.is_empty()).then(|| Arc::new(Notify::new()));
    let id = {
        let mut guard = lock(state);
        if guard.epoch != epoch {
            return Reloaded::Superseded;
        }
        let id = guard.next_id();
        let proc = env.spawn_head(args, events);
        proc.throttle().set(guard.cap_pct, meter.in_flight() > 0);
        let throttle = tokio::spawn(throttle_head(state.clone(), id, busy));
        guard.head = Some(HeadProc {
            id,
            proc,
            health: Proc::Starting,
            was_ready: false,
            port,
            range: plan.ranges[0].1,
            tunnels,
            throttle: AbortOnDrop(throttle),
        });
        guard.reloading = false;
        id
    };
    tokio::spawn(watch(state.clone(), id, rx, lost.clone()));
    Reloaded::Spawned { id, lost, left_out }
}

fn short(state: &Mutex<State>, epoch: u64, gb: u32, left_out: Vec<LanWorker>) -> Reloaded {
    if set_short(state, epoch, gb) {
        Reloaded::Short { left_out }
    } else {
        Reloaded::Superseded
    }
}

/// False when the epoch moved on.
fn set_short(state: &Mutex<State>, epoch: u64, gb: u32) -> bool {
    let mut state = lock(state);
    if state.epoch != epoch {
        return false;
    }
    state.reloading = false;
    state.short = Some(reasons::NEEDS_MORE_ONLINE.replace("{n}", &gb.to_string()));
    true
}

/// Whether any of `workers` accepts a tunnel now. Each probe's tunnel closes at once; its `Hello`
/// carries no layers, so the worker keeps the ones it has.
async fn any_accepts<E: LanEnv + 'static>(
    env: &Arc<E>,
    job: &Reload,
    workers: &[LanWorker],
) -> bool {
    let probes = workers.iter().map(|worker| {
        let hello = Hello {
            v: HELLO_V,
            loom_id: job.loom_id.clone(),
            engine: ENGINE_BUILD.into(),
            layers: None,
        };
        tokio::time::timeout(TUNNEL_TIMEOUT, env.open_tunnel(&worker.peer, hello))
    });
    let mut accepted = false;
    for (worker, opened) in workers.iter().zip(join_all(probes).await) {
        let name = &worker.machine_id;
        match opened {
            Ok(Ok(port)) => {
                env.close_tunnel(port);
                log::info!("lan loom {}: {name} accepts again", job.loom_id);
                accepted = true;
            }
            Ok(Err(e)) => log::debug!("lan loom {}: {name} still left out: {e}", job.loom_id),
            Err(_) => log::debug!("lan loom {}: {name} still left out: no tunnel", job.loom_id),
        }
    }
    accepted
}

/// Steps 1–2: a tunnel to each worker with its layers in the `Hello`. The workers that refuse or fail
/// within 10 s are left out and the rest split once more, their tunnels reopened for their new
/// layers; a worker that fails that second round is left out without reopening the others. Returns
/// the plan, the open tunnels and the workers they reach, in split order.
async fn open_split<E: LanEnv + 'static>(
    env: &Arc<E>,
    job: &Reload,
    head_has_gpu: bool,
) -> (SplitPlan, Tunnels, Vec<LanWorker>) {
    let mut workers = job.workers.clone();
    workers.sort_by(|a, b| a.machine_id.cmp(&b.machine_id));
    let mut resplit = true;
    loop {
        let plan = job.split(head_has_gpu, &workers);
        let (tunnels, open) = open_tunnels(env, job, &workers, &plan).await;
        if open.len() == workers.len() {
            return (plan, tunnels, open);
        }
        if !resplit {
            return (job.split(head_has_gpu, &open), tunnels, open);
        }
        resplit = false;
        // The first split's tunnels close here.
        drop(tunnels);
        workers = open;
    }
}

/// Opens every worker's tunnel at once. Each port joins the returned `Tunnels` as soon as it opens,
/// so an aborted reload closes it too.
async fn open_tunnels<E: LanEnv + 'static>(
    env: &Arc<E>,
    job: &Reload,
    workers: &[LanWorker],
    plan: &SplitPlan,
) -> (Tunnels, Vec<LanWorker>) {
    let mut opening: FuturesUnordered<_> = workers
        .iter()
        .zip(&plan.ranges[1..])
        .enumerate()
        .map(|(i, (worker, &(_, range)))| {
            let hello = Hello {
                v: HELLO_V,
                loom_id: job.loom_id.clone(),
                engine: ENGINE_BUILD.into(),
                layers: Some(range),
            };
            let open = tokio::time::timeout(TUNNEL_TIMEOUT, env.open_tunnel(&worker.peer, hello));
            async move { (i, open.await) }
        })
        .collect();
    let mut tunnels = Tunnels::new(env);
    let mut ports = vec![None; workers.len()];
    while let Some((i, opened)) = opening.next().await {
        let name = &workers[i].machine_id;
        match opened {
            Ok(Ok(port)) => {
                tunnels.ports.push(port);
                ports[i] = Some(port);
            }
            Ok(Err(e)) => log::info!("lan loom {}: {name} left out: {e}", job.loom_id),
            Err(_) => log::info!(
                "lan loom {}: {name} left out: no tunnel within 10 s",
                job.loom_id
            ),
        }
    }
    // `--rpc`, `-dev` and `-ts` follow the split's order.
    tunnels.ports = ports.iter().flatten().copied().collect();
    let open = workers
        .iter()
        .zip(&ports)
        .filter(|(_, port)| port.is_some())
        .map(|(worker, _)| worker.clone())
        .collect();
    (tunnels, open)
}

/// Follows a process's events into its health while it is still this runner's head or worker. A head's
/// crash (`Restarting`, `GaveUp`) also notifies `lost`.
async fn watch(
    state: Shared,
    id: u64,
    mut events: mpsc::Receiver<ProcEvent>,
    lost: Option<Arc<Notify>>,
) {
    while let Some(event) = events.recv().await {
        let health = match event {
            ProcEvent::Ready => Proc::Ready,
            ProcEvent::Restarting { .. } => Proc::Restarting,
            ProcEvent::GaveUp { .. } => Proc::GaveUp,
            ProcEvent::Exited => return,
        };
        let mut guard = lock(&state);
        let state = &mut *guard;
        if let Some(head) = state.head.as_mut().filter(|h| h.id == id) {
            head.health = health;
            head.was_ready |= health == Proc::Ready;
            if let (Some(lost), Proc::Restarting | Proc::GaveUp) = (&lost, health) {
                lost.notify_one();
            }
        } else if let Some(worker) = state.worker.as_mut().filter(|w| w.id == id) {
            worker.health = health;
        } else {
            return;
        }
    }
}

/// Caps the head's `llama-server` at the loom's GPU cap while a request is in flight on the loom's
/// meter (the endpoint's own and the members'), as `internet::throttle_server` does.
async fn throttle_head(state: Shared, id: u64, mut busy: watch::Receiver<Busy>) {
    while busy.changed().await.is_ok() {
        let active = busy.borrow_and_update().in_flight > 0;
        let state = lock(&state);
        let Some(head) = state.head.as_ref().filter(|h| h.id == id) else {
            return;
        };
        head.proc.throttle().set(state.cap_pct, active);
    }
}

/// Caps the worker's `rpc-server` at the loom's GPU cap while tunnel bytes flowed within the last
/// second.
async fn throttle_worker(state: Shared, id: u64, traffic: Arc<Traffic>) {
    let mut applied = None;
    loop {
        tokio::time::sleep(THROTTLE_EVERY).await;
        let state = lock(&state);
        let Some(worker) = state.worker.as_ref().filter(|w| w.id == id) else {
            return;
        };
        let wanted = (state.cap_pct, traffic.flowed_within(TRAFFIC_WINDOW));
        if applied != Some(wanted) {
            worker.proc.throttle().set(wanted.0, wanted.1);
            applied = Some(wanted);
        }
    }
}

/// When bytes last crossed a worker's tunnels.
struct Traffic {
    start: Instant,
    /// Milliseconds after `start`; `NEVER` until the first byte.
    last_ms: AtomicU64,
}

impl Traffic {
    const NEVER: u64 = u64::MAX;

    fn new() -> Traffic {
        Traffic {
            start: Instant::now(),
            last_ms: AtomicU64::new(Traffic::NEVER),
        }
    }

    fn millis(&self) -> u64 {
        u64::try_from(self.start.elapsed().as_millis()).unwrap_or(Traffic::NEVER - 1)
    }

    fn mark(&self) {
        self.last_ms.store(self.millis(), Ordering::Relaxed);
    }

    fn flowed_within(&self, window: Duration) -> bool {
        let last = self.last_ms.load(Ordering::Relaxed);
        last != Traffic::NEVER && self.millis().saturating_sub(last) < window.as_millis() as u64
    }
}

/// A stream that marks `traffic` whenever bytes cross it.
struct Metered<S> {
    inner: S,
    traffic: Arc<Traffic>,
}

impl<S: AsyncRead + Unpin> AsyncRead for Metered<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let polled = AsyncRead::poll_read(Pin::new(&mut self.inner), cx, buf);
        if buf.filled().len() > before {
            self.traffic.mark();
        }
        polled
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Metered<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let polled = AsyncWrite::poll_write(Pin::new(&mut self.inner), cx, buf);
        if matches!(polled, Poll::Ready(Ok(n)) if n > 0) {
            self.traffic.mark();
        }
        polled
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        AsyncWrite::poll_flush(Pin::new(&mut self.inner), cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        AsyncWrite::poll_shutdown(Pin::new(&mut self.inner), cx)
    }
}

/// `transport::pipe_to_local`, metered for the worker's throttle.
async fn pipe_metered(s: BiStream, port: u16, traffic: Arc<Traffic>) -> io::Result<()> {
    let mut tcp = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
    tcp.set_nodelay(true)?;
    let mut s = Metered { inner: s, traffic };
    tokio::io::copy_bidirectional(&mut tcp, &mut s).await?;
    Ok(())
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

    use std::collections::HashSet;
    use std::net::SocketAddr;
    use std::sync::atomic::AtomicU16;

    use iroh::endpoint::{Connection, presets};
    use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, SecretKey};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use crate::runtime::catalogue;
    use crate::runtime::gate::DRAIN_SECS;
    use crate::runtime::sidecar::{BackoffPolicy, Health, ProcSpec, inherited_env};
    use crate::runtime::transport::{HelloReply, OpenError, read_frame, write_frame};
    use crate::runtime::types::{HeadRef, ModelConfig, NetworkMode, Peer, RunWhen};

    const ME: &str = "machine-me";
    const LOOM: &str = "LM-7K2Q-9XWD";
    const TEST_ALPN: &[u8] = b"shareloom/test/1";

    fn member(machine_id: &str, given_gb: f64) -> SplitMember {
        SplitMember {
            machine_id: machine_id.into(),
            given_gb,
        }
    }

    fn ranges(plan: &SplitPlan) -> Vec<[u32; 2]> {
        plan.ranges.iter().map(|(_, range)| *range).collect()
    }

    /// A fixed key per machine id, so a peer keeps its node id across `apply` calls.
    fn node(machine_id: &str) -> EndpointId {
        let mut bytes = [7u8; 32];
        for (i, b) in machine_id.bytes().enumerate() {
            bytes[i % 32] ^= b;
        }
        SecretKey::from_bytes(&bytes).public()
    }

    fn addr_json(machine_id: &str, port: u16) -> String {
        let addr =
            EndpointAddr::new(node(machine_id)).with_ip_addr((Ipv4Addr::LOCALHOST, port).into());
        serde_json::to_string(&addr).unwrap()
    }

    fn peer(machine_id: &str, given: Option<f64>, online: bool) -> Peer {
        Peer {
            uid: format!("uid-{machine_id}"),
            machine_id: machine_id.into(),
            node_id: node(machine_id).to_string(),
            node_addr: None,
            given_memory_gb: given,
            online,
        }
    }

    /// This machine gives 16 GB.
    fn lan_loom(head: Option<&str>, peers: Vec<Peer>) -> RuntimeLoom {
        RuntimeLoom {
            loom_id: LOOM.into(),
            network: NetworkMode::Lan,
            model_id: "qwen3-8b-q4km".into(),
            config: ModelConfig {
                memory_gb: 16.0,
                gpu_cap_pct: 80,
                run_when: RunWhen::Always,
                paused: false,
            },
            peers,
            head: head.map(|machine_id| HeadRef {
                machine_id: machine_id.into(),
            }),
        }
    }

    fn model(layers: u32, memory_gb: f64) -> CatalogueModel {
        CatalogueModel {
            layers,
            memory_gb,
            ..catalogue::model("qwen3-8b-q4km").unwrap().clone()
        }
    }

    #[derive(Default)]
    struct Calls {
        /// The workers that refuse tunnels (paused, or no rpc-server); a test may change it.
        refuse: HashSet<EndpointId>,
        /// Every tunnel asked for, with the port it got (0 when refused).
        tunnels: Vec<(EndpointId, Hello, u16)>,
        closed: Vec<u16>,
        heads: Vec<LlamaServerArgs>,
        workers: Vec<RpcServerArgs>,
    }

    type SharedCalls = Arc<Mutex<Calls>>;

    fn calls(c: &SharedCalls) -> MutexGuard<'_, Calls> {
        c.lock().unwrap()
    }

    /// Records what the runner asks for. Tunnels get made-up ports; processes are real and harmless.
    struct FakeEnv {
        calls: SharedCalls,
        gpu: Option<String>,
        next_port: AtomicU16,
        logs: tempfile::TempDir,
    }

    impl FakeEnv {
        fn new(gpu: Option<&str>, refuse: &[&str]) -> (FakeEnv, SharedCalls) {
            let calls = SharedCalls::default();
            calls.lock().unwrap().refuse = refuse.iter().map(|m| node(m)).collect();
            let env = FakeEnv {
                calls: calls.clone(),
                gpu: gpu.map(str::to_owned),
                next_port: AtomicU16::new(41_000),
                logs: tempfile::tempdir().unwrap(),
            };
            (env, calls)
        }

        /// `sleep 30`, ready once a TCP connect to `port` succeeds: the fake listens there and echoes,
        /// standing in for the process's server.
        fn process(&self, port: u16, events: mpsc::Sender<ProcEvent>) -> Supervised {
            let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
            listener.set_nonblocking(true).unwrap();
            let listener = TcpListener::from_std(listener).unwrap();
            tokio::spawn(async move {
                while let Ok((mut tcp, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let (mut r, mut w) = tcp.split();
                        let _ = tokio::io::copy(&mut r, &mut w).await;
                    });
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
            Supervised::spawn(spec, BackoffPolicy::default(), self.logs.path(), events)
        }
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

    impl LanEnv for FakeEnv {
        async fn open_tunnel(&self, peer: &PeerAddr, hello: Hello) -> anyhow::Result<u16> {
            let refused = calls(&self.calls).refuse.contains(&peer.node_id);
            let port = if refused {
                0
            } else {
                self.next_port.fetch_add(1, Ordering::SeqCst)
            };
            calls(&self.calls).tunnels.push((peer.node_id, hello, port));
            if refused {
                return Err(OpenError::Refused(reasons::NOT_SERVING.into()).into());
            }
            Ok(port)
        }

        async fn rpc_device_names(&self, ports: &[u16]) -> anyhow::Result<Vec<String>> {
            Ok((0..ports.len()).map(|i| format!("RPC{i}")).collect())
        }

        async fn local_gpu(&self) -> Option<String> {
            self.gpu.clone()
        }

        fn spawn_head(&self, args: LlamaServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
            let port = args.port;
            calls(&self.calls).heads.push(args);
            self.process(port, events)
        }

        fn spawn_worker(&self, args: RpcServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
            let port = args.port;
            calls(&self.calls).workers.push(args);
            self.process(port, events)
        }

        fn close_tunnel(&self, port: u16) {
            calls(&self.calls).closed.push(port);
        }

        fn machine_id(&self) -> &str {
            ME
        }

        fn model_path(&self, model: &CatalogueModel) -> PathBuf {
            self.logs.path().join(format!("{}.gguf", model.id))
        }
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

    /// Two loopback iroh endpoints and one connection: the head's side opens streams, the worker's
    /// side accepts them.
    struct Link {
        _head_ep: Endpoint,
        _worker_ep: Endpoint,
        head: Connection,
        worker: Connection,
    }

    async fn bind() -> Endpoint {
        Endpoint::builder(presets::Minimal)
            .alpns(vec![TEST_ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap()
    }

    impl Link {
        async fn new() -> Link {
            let (head_ep, worker_ep) = (bind().await, bind().await);
            let port = worker_ep
                .bound_sockets()
                .into_iter()
                .find(SocketAddr::is_ipv4)
                .unwrap()
                .port();
            let addr =
                EndpointAddr::new(worker_ep.id()).with_ip_addr((Ipv4Addr::LOCALHOST, port).into());
            let (head, worker) = tokio::join!(head_ep.connect(addr, TEST_ALPN), async {
                worker_ep.accept().await.unwrap().await
            });
            Link {
                head: head.unwrap(),
                worker: worker.unwrap(),
                _head_ep: head_ep,
                _worker_ep: worker_ep,
            }
        }

        /// A stream as the transport hands it to `on_rpc_stream`, the head's `Hello` already read,
        /// plus the head's end of it.
        async fn stream(&self, layers: Option<[u32; 2]>) -> (BiStream, Hello, BiStream) {
            let hello = Hello {
                v: 1,
                loom_id: LOOM.into(),
                engine: ENGINE_BUILD.into(),
                layers,
            };
            let (mut send, recv) = self.head.open_bi().await.unwrap();
            write_frame(&mut send, &hello).await.unwrap();
            let (worker_send, mut worker_recv) = self.worker.accept_bi().await.unwrap();
            let read: Hello = read_frame(&mut worker_recv).await.unwrap();
            let worker = BiStream {
                send: worker_send,
                recv: worker_recv,
            };
            (BiStream { send, recv }, read, worker)
        }
    }

    #[test]
    fn split_two_equal_machines_36_layers() {
        let plan = plan_split(36, &member(ME, 16.0), true, &[member("machine-b", 16.0)]);
        assert_eq!(
            plan.ranges,
            vec![(ME.to_owned(), [0, 17]), ("machine-b".to_owned(), [18, 35])]
        );
        assert_eq!(plan.tensor_split, vec![18, 18]);
        assert_eq!(plan.ngl, Ngl::All);
    }

    #[test]
    fn split_proportional_to_given_memory() {
        let plan = plan_split(40, &member(ME, 24.0), true, &[member("machine-b", 8.0)]);
        assert_eq!(ranges(&plan), vec![[0, 29], [30, 39]]);
    }

    #[test]
    fn split_cpu_only_head_keeps_first_layers_on_cpu() {
        let plan = plan_split(36, &member(ME, 8.0), false, &[member("machine-b", 8.0)]);
        assert_eq!(plan.ngl, Ngl::Layers(18));
        assert_eq!(plan.tensor_split, vec![18]);
        assert_eq!(ranges(&plan), vec![[0, 17], [18, 35]]);
    }

    #[test]
    fn split_every_member_gets_at_least_one_layer() {
        let plan = plan_split(24, &member(ME, 100.0), true, &[member("machine-b", 0.5)]);
        assert_eq!(ranges(&plan), vec![[0, 22], [23, 23]]);
        assert_eq!(plan.tensor_split, vec![23, 1]);
    }

    #[test]
    fn split_ranges_cover_all_layers_exactly_once() {
        let worker_sets: [&[f64]; 4] = [
            &[16.0],
            &[8.0, 24.0],
            &[0.5, 12.0, 3.3],
            &[64.0, 1.0, 7.5, 16.0],
        ];
        for total in [24, 36, 40, 64] {
            for givens in worker_sets {
                for gpu in [true, false] {
                    // Listed in reverse: the split orders workers by machine id.
                    let workers: Vec<SplitMember> = givens
                        .iter()
                        .enumerate()
                        .rev()
                        .map(|(i, &g)| member(&format!("machine-{i}"), g))
                        .collect();
                    let plan = plan_split(total, &member("machine-head", 10.0), gpu, &workers);
                    let case = format!("L={total} givens={givens:?} gpu={gpu}");

                    let names: Vec<String> = plan.ranges.iter().map(|(m, _)| m.clone()).collect();
                    let mut expected = vec!["machine-head".to_owned()];
                    expected.extend((0..givens.len()).map(|i| format!("machine-{i}")));
                    assert_eq!(names, expected, "{case}");

                    let mut next = 0;
                    for &(_, [start, end]) in &plan.ranges {
                        assert_eq!(start, next, "{case}");
                        assert!(end >= start, "{case}: every member gets a layer");
                        next = end + 1;
                    }
                    assert_eq!(next, total, "{case}");

                    let counts: Vec<u32> = ranges(&plan).iter().map(|[s, e]| e - s + 1).collect();
                    if gpu {
                        assert_eq!(plan.ngl, Ngl::All, "{case}");
                        assert_eq!(plan.tensor_split, counts, "{case}");
                    } else {
                        assert_eq!(plan.ngl, Ngl::Layers(total - counts[0]), "{case}");
                        assert_eq!(plan.tensor_split, counts[1..], "{case}");
                    }
                }
            }
        }
    }

    #[test]
    fn memory_short_gb_rounds_up() {
        assert_eq!(memory_short_gb(38.0, &[16.0, 16.0]), Some(6));
        assert_eq!(memory_short_gb(38.0, &[24.0, 16.0]), None);
        assert_eq!(memory_short_gb(38.0, &[16.0, 15.5]), Some(7));
        assert_eq!(memory_short_gb(13.6, &[7.6]), Some(6));
    }

    #[test]
    fn rpc_names_map_ports_by_description() {
        let devices = parse_devices(include_str!(
            "../../tests/fixtures/list-devices-vulkan-rpc.txt"
        ));
        assert_eq!(
            rpc_names(&devices, &[50061, 50060]).unwrap(),
            ["RPC1", "RPC0"]
        );
        assert!(rpc_names(&devices, &[50062]).is_err());
    }

    #[test]
    fn lan_role_cases() {
        let a = peer("machine-a", Some(16.0), true);
        let mut loom = lan_loom(
            None,
            vec![
                a.clone(),
                peer("machine-b", Some(8.0), true),
                peer("machine-off", Some(8.0), false),
                peer("machine-zero", Some(0.0), true),
                peer("machine-none", None, true),
            ],
        );
        let waiting = LanRole::Idle {
            reason: reasons::WAITING_FOR_HEAD,
        };
        assert_eq!(lan_role(&loom, ME, true), waiting, "no head");

        loom.head = Some(HeadRef {
            machine_id: ME.into(),
        });
        assert_eq!(
            lan_role(&loom, ME, false),
            waiting,
            "head is me, model not ready"
        );
        let LanRole::Head { workers } = lan_role(&loom, ME, true) else {
            panic!("head is me");
        };
        let workers: Vec<(&str, f64)> = workers
            .iter()
            .map(|w| (w.machine_id.as_str(), w.given_gb))
            .collect();
        assert_eq!(workers, [("machine-a", 16.0), ("machine-b", 8.0)]);

        loom.head = Some(HeadRef {
            machine_id: "machine-off".into(),
        });
        assert_eq!(lan_role(&loom, ME, true), waiting, "head offline");

        loom.head = Some(HeadRef {
            machine_id: "machine-a".into(),
        });
        assert_eq!(
            lan_role(&loom, ME, false),
            LanRole::Worker {
                head: PeerAddr::from_peer(&a).unwrap()
            },
            "head online"
        );
    }

    #[test]
    fn fingerprint_ignores_address_uid_and_small_given_changes() {
        let base = lan_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        let fp = |loom: &RuntimeLoom| fingerprint(loom, &lan_role(loom, ME, true));
        let changed = |f: fn(&mut RuntimeLoom)| {
            let mut loom = base.clone();
            f(&mut loom);
            fp(&loom)
        };

        assert_eq!(
            changed(|l| {
                l.peers[0].node_addr = Some(addr_json("machine-b", 50_001));
                l.peers[0].uid = "uid-other".into();
            }),
            fp(&base)
        );
        assert_eq!(
            changed(|l| l.peers[0].given_memory_gb = Some(16.2)),
            fp(&base)
        );
        assert_ne!(
            changed(|l| l.peers[0].given_memory_gb = Some(17.0)),
            fp(&base)
        );
        assert_ne!(changed(|l| l.config.memory_gb = 24.0), fp(&base));
        assert_ne!(changed(|l| l.model_id = "other-model".into()), fp(&base));
        // The same members in another role (the download finished): a reload must arm.
        assert_ne!(fingerprint(&base, &lan_role(&base, ME, false)), fp(&base));
    }

    /// The supervisor drives runners from spawned tasks.
    #[test]
    fn runner_futures_are_send() {
        fn send<T: Send>(_: &T) {}
        fn check(r: &mut LanRunner<FakeEnv>, loom: &RuntimeLoom, model: &CatalogueModel) {
            send(&r.apply(loom, model, &Gate::Run, true));
            send(&r.stop());
        }
        let _ = check;
    }

    #[tokio::test(start_paused = true)]
    async fn head_reload_is_debounced_and_ignores_load_changes() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let model = model(36, 20.0);
        let mut b = peer("machine-b", Some(16.0), true);

        for i in 0..5 {
            b.node_addr = Some(addr_json("machine-b", 50_000 + i));
            let loom = lan_loom(Some(ME), vec![b.clone()]);
            runner.apply(&loom, &model, &Gate::Run, true).await;
            assert_eq!(runner.status().0, LoomState::Loading);
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
        tokio::time::sleep(Duration::from_millis(1_900)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 0, "nothing before 5 s");
        tokio::time::sleep(Duration::from_millis(200)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "one spawn after 5 s");

        b.given_memory_gb = Some(24.0);
        runner
            .apply(
                &lan_loom(Some(ME), vec![b.clone()]),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(4_800)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "the new split waits 5 s too");
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2);
        assert_eq!(calls(&log).heads[1].tensor_split, vec![14, 22]);
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn head_drops_refusing_worker_and_resplits() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &["machine-c"]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(
            Some(ME),
            vec![
                peer("machine-b", Some(16.0), true),
                peer("machine-c", Some(16.0), true),
            ],
        );
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;

        let head_port = {
            let calls = calls(&log);
            let opened: Vec<(EndpointId, Option<[u32; 2]>)> = calls
                .tunnels
                .iter()
                .map(|(n, h, _)| (*n, h.layers))
                .collect();
            assert_eq!(
                opened,
                [
                    (node("machine-b"), Some([12, 23])),
                    (node("machine-c"), Some([24, 35])),
                    (node("machine-b"), Some([18, 35])),
                ]
            );
            assert!(
                calls
                    .tunnels
                    .iter()
                    .all(|(_, h, _)| h.loom_id == LOOM && h.engine == ENGINE_BUILD)
            );
            assert_eq!(
                calls.closed,
                [calls.tunnels[0].2],
                "the first split's tunnel"
            );
            assert_eq!(calls.heads.len(), 1);
            let head = &calls.heads[0];
            assert_eq!(head.rpc, [calls.tunnels[2].2]);
            assert_eq!(head.devices, ["MTL0", "RPC0"]);
            assert_eq!(head.tensor_split, [18, 18]);
            assert_eq!(head.ngl, Ngl::All);
            head.port
        };
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 17]), true, None)).await
        );
        assert_eq!(runner.head_port(), Some(head_port));
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn head_waits_when_memory_short() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        runner
            .apply(&loom, &model(36, 38.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;

        assert_eq!(
            runner.status(),
            (
                LoomState::Idle,
                None,
                true,
                Some("Needs 6 GB more online".into())
            )
        );
        assert!(calls(&log).heads.is_empty());
        assert_eq!(runner.head_port(), None);
    }

    #[tokio::test]
    async fn worker_reports_layers_from_head_hello() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(
            Some("machine-head"),
            vec![peer("machine-head", Some(16.0), true)],
        );
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, false)
            .await;
        assert!(eventually(|| runner.status() == (LoomState::Idle, None, false, None)).await);
        assert_eq!(calls(&log).workers.len(), 1);
        assert_eq!(calls(&log).workers[0].device.as_deref(), Some("MTL0"));

        let link = Link::new().await;
        let (mut head_side, hello, worker_side) = link.stream(Some([18, 35])).await;
        let served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        assert_eq!(
            runner.status(),
            (LoomState::Serving, Some([18, 35]), false, None)
        );

        // The stream reaches the rpc-server's port, where the fake echoes.
        head_side.write_all(b"tensor bytes").await.unwrap();
        head_side.shutdown().await.unwrap();
        let mut back = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), head_side.read_to_end(&mut back))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(back, b"tensor bytes");
        assert_eq!(served.await.unwrap(), Ok(()));
        runner.stop().await;
    }

    #[tokio::test]
    async fn paused_worker_refuses_rpc_stream() {
        let (env, log) = FakeEnv::new(None, &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let link = Link::new().await;
        let (_, hello, s) = link.stream(Some([18, 35])).await;
        assert_eq!(
            runner.on_rpc_stream(hello, s).await,
            Err("Not serving".to_owned()),
            "no rpc-server yet"
        );

        let loom = lan_loom(
            Some("machine-head"),
            vec![peer("machine-head", Some(16.0), true)],
        );
        let model = model(36, 20.0);
        runner.apply(&loom, &model, &Gate::Run, false).await;
        assert!(eventually(|| runner.status() == (LoomState::Idle, None, false, None)).await);
        assert_eq!(
            calls(&log).workers[0].device,
            None,
            "no accelerator: the CPU"
        );

        let pause = Gate::Pause {
            reason: Some(reasons::ON_BATTERY),
        };
        runner.apply(&loom, &model, &pause, false).await;
        assert_eq!(runner.status().0, LoomState::Paused);
        let (mut head_side, hello, s) = link.stream(Some([18, 35])).await;
        assert_eq!(
            runner.on_rpc_stream(hello, s).await,
            Err("Not serving".to_owned())
        );
        // The head reads the stream's end, not an `Ok`.
        assert!(read_frame::<HelloReply>(&mut head_side.recv).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn head_change_stops_head_and_starts_worker() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let b = peer("machine-b", Some(16.0), true);
        let model = model(36, 20.0);
        runner
            .apply(
                &lan_loom(Some(ME), vec![b.clone()]),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        runner
            .apply(
                &lan_loom(Some("machine-b"), vec![b]),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert_eq!(runner.head_port(), None);
        assert!(!runner.status().2, "no longer the head");
        assert!(eventually(|| runner.status() == (LoomState::Idle, None, false, None)).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.workers.len(), 1);
            assert_eq!(
                calls.closed,
                [calls.tunnels[0].2],
                "the head's tunnel is dropped"
            );
        }
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "no head reload follows");
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn stop_is_immediate() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        let (clock, wall) = (Instant::now(), std::time::Instant::now());
        runner.stop().await;
        assert!(
            clock.elapsed() < Duration::from_secs(DRAIN_SECS),
            "no drain"
        );
        assert!(wall.elapsed() < Duration::from_secs(6));
        assert_eq!(runner.status(), (LoomState::Idle, None, false, None));
        assert_eq!(runner.head_port(), None);
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn head_restarts_after_pause_with_same_members() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        let model = model(36, 20.0);
        runner.apply(&loom, &model, &Gate::Run, true).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        runner
            .apply(&loom, &model, &Gate::Pause { reason: None }, true)
            .await;
        assert_eq!(runner.status().0, LoomState::Paused);
        assert_eq!(runner.head_port(), None);
        assert_eq!(calls(&log).closed.len(), 1, "the pause drops the tunnels");

        runner.apply(&loom, &model, &Gate::Run, true).await;
        assert_eq!(runner.status().0, LoomState::Loading);
        tokio::time::sleep(Duration::from_millis(4_900)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);
        tokio::time::sleep(Duration::from_millis(200)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2, "one new spawn after 5 s");
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2);
        runner.stop().await;
    }

    /// The tunnels to `machine_id` that carried no layers: the head's probes of a left-out worker.
    fn probes(log: &SharedCalls, machine_id: &str) -> Vec<u16> {
        calls(log)
            .tunnels
            .iter()
            .filter(|(n, h, _)| *n == node(machine_id) && h.layers.is_none())
            .map(|(_, _, port)| *port)
            .collect()
    }

    /// The running head's process, as `(pid, cap %, throttle active)`.
    fn head_proc(runner: &LanRunner<FakeEnv>) -> Option<(Option<u32>, (u8, bool))> {
        let state = lock(&runner.state);
        let head = state.head.as_ref()?;
        Some((head.proc.pid(), head.proc.throttle().settings()))
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn head_resplits_without_a_worker_whose_backend_is_lost() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(
            Some(ME),
            vec![
                peer("machine-b", Some(16.0), true),
                peer("machine-c", Some(16.0), true),
            ],
        );
        let model = model(36, 20.0);
        runner.apply(&loom, &model, &Gate::Run, true).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        assert_eq!(calls(&log).heads[0].rpc.len(), 2);

        // C pauses: it refuses tunnels, and the head's llama-server dies with its RPC device.
        calls(&log).refuse.insert(node("machine-c"));
        let pid = head_proc(&runner).and_then(|(pid, _)| pid).unwrap();
        let pid = nix::unistd::Pid::from_raw(i32::try_from(pid).unwrap());
        nix::sys::signal::kill(pid, nix::sys::signal::Signal::SIGKILL).unwrap();

        assert!(
            eventually(|| calls(&log).heads.len() == 2).await,
            "the lost backend re-splits"
        );
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc.len(), 1, "without C");
            assert_eq!(calls.heads[1].tensor_split, [18, 18]);
        }
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 17]), true, None)).await
        );
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn head_takes_back_a_left_out_worker_that_accepts_again() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &["machine-c"]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(
            Some(ME),
            vec![
                peer("machine-b", Some(16.0), true),
                peer("machine-c", Some(16.0), true),
            ],
        );
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);
        assert_eq!(calls(&log).heads[0].rpc.len(), 1, "C refused");

        // C resumes.
        calls(&log).refuse.clear();
        tokio::time::sleep(Duration::from_secs(29)).await;
        settle().await;
        assert!(
            probes(&log, "machine-c").is_empty(),
            "the first retry is after 30 s"
        );

        assert!(
            eventually(|| calls(&log).heads.len() == 2).await,
            "C accepted the probe: the head re-splits"
        );
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc.len(), 2);
            assert_eq!(calls.heads[1].tensor_split, [12, 12, 12]);
        }
        let probes = probes(&log, "machine-c");
        assert_eq!(probes.len(), 1);
        assert!(
            calls(&log).closed.contains(&probes[0]),
            "the probe's tunnel closes at once"
        );
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn head_keeps_serving_while_a_left_out_worker_refuses() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &["machine-c"]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(
            Some(ME),
            vec![
                peer("machine-b", Some(16.0), true),
                peer("machine-c", Some(16.0), true),
            ],
        );
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        tokio::time::sleep(Duration::from_secs(30)).await;
        settle().await;
        assert_eq!(
            probes(&log, "machine-c"),
            [0],
            "one refused probe after 30 s"
        );
        tokio::time::sleep(Duration::from_secs(59)).await;
        settle().await;
        assert_eq!(probes(&log, "machine-c").len(), 1, "the next waits 60 s");
        tokio::time::sleep(Duration::from_secs(2)).await;
        settle().await;
        assert_eq!(probes(&log, "machine-c").len(), 2);

        assert_eq!(calls(&log).heads.len(), 1, "the head never stopped");
        assert_eq!(runner.status().0, LoomState::Serving);
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn head_gpu_cap_applies_while_a_request_is_in_flight() {
        let (env, _log) = FakeEnv::new(Some("MTL0"), &[]);
        let meter = Arc::new(LoadMeter::new());
        let mut runner = LanRunner::with_meter(LOOM.into(), env, meter.clone());
        let mut loom = lan_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        loom.config.gpu_cap_pct = 30;
        let model = model(36, 20.0);
        runner.apply(&loom, &model, &Gate::Run, true).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        let throttle = |runner: &LanRunner<FakeEnv>| head_proc(runner).map(|(_, t)| t);
        assert_eq!(throttle(&runner), Some((30, false)), "nothing in flight");

        let request = meter.begin(Instant::now());
        assert!(eventually(|| throttle(&runner) == Some((30, true))).await);
        drop(request);
        assert!(eventually(|| throttle(&runner) == Some((30, false))).await);

        // A new cap applies at once.
        loom.config.gpu_cap_pct = 50;
        let request = meter.begin(Instant::now());
        runner.apply(&loom, &model, &Gate::Run, true).await;
        assert_eq!(throttle(&runner), Some((50, true)));
        drop(request);
        runner.stop().await;
    }
}

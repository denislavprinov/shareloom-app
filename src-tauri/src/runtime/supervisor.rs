//! The runtime supervisor: it reconciles the looms `runtime_sync` pushes with what runs on this
//! machine (model files, the lan and internet runners, the iroh transport) and reports the status.
//! `Runtime` wires it to the app: the model store, the engine, the transport, the local endpoint and
//! the events.
//!
//! Per synced loom, in this order: the model (unknown → `error`), the allowlist and the transport
//! modes (for every loom at once, before any runner), the gate (`paused`, or waiting for room under
//! the machine's limit), the download (one task per model, shared by the looms that use it) and the
//! runner. A loom that left the sync is stopped at once, without a drain, and its files stay.

use std::collections::HashMap;
use std::collections::HashSet;
use std::convert::Infallible;
use std::io;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, RwLock, Weak};
use std::time::{Duration, SystemTime};

use anyhow::Context as _;
use axum::body::Body;
use bytes::Bytes;
use futures_util::FutureExt as _;
use futures_util::future::{BoxFuture, Shared, join_all};
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{CONTENT_TYPE, HOST, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use iroh::{EndpointId, RelayUrl, SecretKey};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter as _, Manager as _};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc};
use tokio::time::{Instant, MissedTickBehavior};
use tokio_util::sync::CancellationToken;

use super::EndpointInfo;
use super::catalogue::{self, CatalogueModel};
use super::endpoint::{self, PREFERRED_PORT, bind_with_fallback};
use super::engine::{
    ENGINE_BUILD, Engine, EngineDevice, ensure_cuda_pack, first_accelerator, wants_cuda_pack,
};
use super::gate::{self, Gate, PowerProbe as _, PowerState, SAMPLE_EVERY, SystemPower};
use super::internet::{
    InternetRunner, LoadMeter, OwnServing, PeerLoads, PeerStatus, STATUS_POLL, SpawnServer, Target,
    rank_targets,
};
use super::lan::{
    LanEnv, LanRunner, list_rpc_devices, output_on_worker_override, rpc_list_timeout,
};
use super::models::{DownloadError, ModelStore};
use super::proxy::{
    self, AsyncReadWrite, LOAD_HEADER, PeerHttpOpts, STATUS_PATH, serve_peer_http_opts,
};
use super::rpc_cache::{self, LayerSet, OutputTensor};
use super::sidecar::{
    self, BackoffPolicy, Health, LlamaServerArgs, ProcEvent, ProcSpec, RpcServerArgs, Supervised,
};
use super::transport::{
    ALPN_HTTP, Allowlist, BiStream, HeadHold, Hello, Inbound, LocalTunnel, Mode, OpenError,
    PeerAddr, SharedAllowlist, Transport, iroh_relay_url,
};
use super::types::{
    Layout, LoomState, LoomStatus, NetworkMode, RuntimeLoom, RuntimeStatus,
    reasons::{DOWNLOAD_RETRY, NO_DISK, NOT_SERVING, UNKNOWN_MODEL, WAITS_FOR_ROOM},
};
use super::usage::UsageBook;
use crate::error::CommandError;
use crate::machine::gpu::nvml_vram_gb;
use crate::machine::probe::{gib_rounded, memory_limit_gb, usable_model_memory_gb};
use crate::machine::{disk, identity};
use crate::paths::AppPaths;

/// Sent on change (deduplicated), and every 10 s while any loom serves.
pub const STATUS_EVENT: &str = "runtime://status";
/// `{ modelId, bytes, total }`, at most 4 per second per model.
pub const PROGRESS_EVENT: &str = "model://progress";

const IN_USE: &str = "model/in-use";
const IN_USE_MESSAGE: &str = "In use by a loom";
/// A download whose sha256 failed twice; it isn't tried again until the model leaves the sync.
const DOWNLOAD_FAILED: &str = "Download failed";
/// The CUDA engine pack's `model://progress` id.
const CUDA_PROGRESS_ID: &str = "engine:cuda";
const TARGET: &str = env!("TAURI_ENV_TARGET_TRIPLE");

const HEARTBEAT: Duration = Duration::from_secs(10);
const USAGE_FLUSH: Duration = Duration::from_secs(60);
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
/// After a process event, the runner's own watcher records it first; then the status is recomputed.
const EVENT_SETTLE: Duration = Duration::from_millis(50);
/// Every runner stops within this on quit (each `stop` takes at most 6 s, and they run together).
const SHUTDOWN_BUDGET: Duration = Duration::from_secs(6);
const STATUS_POLL_TIMEOUT: Duration = Duration::from_secs(5);
const STATUS_BODY_LIMIT: usize = 16 * 1024;
const DOWNLOAD_RETRY_FIRST: Duration = Duration::from_secs(5);
const DOWNLOAD_RETRY_MAX: Duration = Duration::from_secs(300);
const NO_DISK_RETRY: Duration = Duration::from_secs(60);
const HELLO_V: u8 = 1;
/// `Host` on a request to a peer.
const PEER_HOST: &str = "shareloom";

/// `(state, layers, is_head, error)`, as `LanRunner::status` reports it.
pub type RunnerStatus = (LoomState, Option<[u32; 2]>, bool, Option<String>);
/// Called on every event of a runner's processes, so the supervisor recomputes the status.
pub type OnEvent = Arc<dyn Fn() + Send + Sync>;
/// A download's progress, `(done, total)` bytes.
pub type OnProgress = Box<dyn Fn(u64, u64) + Send + Sync>;
/// The end of a download task, awaited by its successor and by `delete_model`.
type Ended = Shared<BoxFuture<'static, ()>>;
/// Starts a background task: `tauri::async_runtime::spawn` in the app, `tokio::spawn` in tests.
type Spawn = fn(BoxFuture<'static, ()>);
type Emitter = Box<dyn Fn(&'static str, Value) + Send + Sync>;

/// One synced loom's runner, lan or internet, as the supervisor drives it.
pub trait LoomRunner: Send {
    fn apply<'a>(
        &'a mut self,
        loom: &'a RuntimeLoom,
        model: &'a CatalogueModel,
        gate: &'a Gate,
        model_ready: bool,
    ) -> BoxFuture<'a, ()>;
    /// At once, without a drain.
    fn stop(&mut self) -> BoxFuture<'_, ()>;
    fn status(&self) -> RunnerStatus;
    /// This machine's ready `llama-server` for the loom: the lan head's, or the internet copy.
    fn own(&self) -> Option<OwnServing>;
    /// The loom's meter: every request this machine's `llama-server` runs for it holds a guard.
    fn meter(&self) -> Arc<LoadMeter>;
    /// The peers' last statuses (internet looms).
    fn peer_loads(&self) -> Option<&Mutex<PeerLoads>>;
    /// An `ALPN_RPC` stream from the loom's head (lan workers).
    fn on_rpc_stream(&self, hello: Hello, s: BiStream) -> BoxFuture<'static, Result<(), String>>;
}

/// A split loom (lan, or internet with the split layout): its `LanRunner`, and the meter of the
/// requests the head's `llama-server` runs (the endpoint's own and the members').
pub struct LanLoom<E: LanEnv> {
    runner: LanRunner<E>,
    meter: Arc<LoadMeter>,
}

impl<E: LanEnv + 'static> LanLoom<E> {
    pub fn new(loom_id: String, env: E) -> LanLoom<E> {
        let meter = Arc::new(LoadMeter::new());
        LanLoom {
            // The head's GPU cap follows the same meter.
            runner: LanRunner::with_meter(loom_id, env, meter.clone()),
            meter,
        }
    }
}

impl<E: LanEnv + 'static> LoomRunner for LanLoom<E> {
    fn apply<'a>(
        &'a mut self,
        loom: &'a RuntimeLoom,
        model: &'a CatalogueModel,
        gate: &'a Gate,
        model_ready: bool,
    ) -> BoxFuture<'a, ()> {
        self.runner.apply(loom, model, gate, model_ready).boxed()
    }

    fn stop(&mut self) -> BoxFuture<'_, ()> {
        self.runner.stop().boxed()
    }

    fn status(&self) -> RunnerStatus {
        self.runner.status()
    }

    fn own(&self) -> Option<OwnServing> {
        Some(OwnServing {
            port: self.runner.head_port()?,
            load: self.meter.load(Instant::now()),
            busy: self.meter.busy(),
        })
    }

    fn meter(&self) -> Arc<LoadMeter> {
        self.meter.clone()
    }

    fn peer_loads(&self) -> Option<&Mutex<PeerLoads>> {
        None
    }

    fn on_rpc_stream(&self, hello: Hello, s: BiStream) -> BoxFuture<'static, Result<(), String>> {
        self.runner.on_rpc_stream(hello, s).boxed()
    }
}

impl LoomRunner for InternetRunner {
    fn apply<'a>(
        &'a mut self,
        loom: &'a RuntimeLoom,
        model: &'a CatalogueModel,
        gate: &'a Gate,
        model_ready: bool,
    ) -> BoxFuture<'a, ()> {
        InternetRunner::apply(self, loom, model, gate, model_ready).boxed()
    }

    fn stop(&mut self) -> BoxFuture<'_, ()> {
        InternetRunner::stop(self).boxed()
    }

    fn status(&self) -> RunnerStatus {
        let (state, error) = InternetRunner::status(self);
        (state, None, false, error)
    }

    fn own(&self) -> Option<OwnServing> {
        InternetRunner::own(self)
    }

    fn meter(&self) -> Arc<LoadMeter> {
        self.meter_handle()
    }

    fn peer_loads(&self) -> Option<&Mutex<PeerLoads>> {
        Some(InternetRunner::peer_loads(self))
    }

    fn on_rpc_stream(&self, _hello: Hello, _s: BiStream) -> BoxFuture<'static, Result<(), String>> {
        async { Err(NOT_SERVING.to_owned()) }.boxed()
    }
}

/// What the supervisor needs from the rest of the app: the model store, the runners, the transport,
/// the clock, the power state and the event emitter. The app wires the real ones; tests use fakes.
pub trait Deps: Send + Sync + 'static {
    /// The verified model file is on disk.
    fn model_ready(&self, model: &CatalogueModel) -> bool;
    /// Downloads (or resumes) the model until it is verified, or until `cancel`.
    fn download(
        &self,
        model: &CatalogueModel,
        cancel: CancellationToken,
        on_progress: OnProgress,
    ) -> BoxFuture<'static, Result<(), DownloadError>>;
    /// Removes the model's files; missing files are not errors.
    fn delete_model(&self, model_id: &str) -> io::Result<u64>;
    /// Removes the RPC tensor cache files the engine wrote itself; the pre-seeded ones stay.
    fn clear_engine_cache(&self) -> io::Result<u64>;
    /// A new runner for `loom`'s network and layout; its processes' events call `on_event`.
    fn runner<'a>(
        &'a self,
        loom: &'a RuntimeLoom,
        on_event: OnEvent,
    ) -> BoxFuture<'a, Box<dyn LoomRunner>>;
    /// The per-launch `--api-key` of the `llama-server` on `port`.
    fn local_key(&self, port: u16) -> Option<String>;
    /// `Transport::revalidate`: what is already open meets the allowlist just written.
    fn revalidate(&self);
    /// `Transport::set_modes`.
    fn set_modes(&self, lan: bool, internet: bool) -> BoxFuture<'_, anyhow::Result<()>>;
    /// `Transport::internet_addr`.
    fn internet_addr(&self) -> Option<String>;
    /// An `ALPN_HTTP` stream to `peer` (`Transport::open`).
    fn open_http<'a>(
        &'a self,
        mode: Mode,
        peer: &'a PeerAddr,
        hello: Hello,
    ) -> BoxFuture<'a, Result<BiStream, OpenError>>;
    /// The wall clock, for the usage days.
    fn now(&self) -> SystemTime;
    /// The power and input-idle state. It makes system calls: the supervisor calls it on a
    /// blocking thread.
    fn power(&self) -> PowerState;
    /// The most memory this machine's looms may take together.
    fn memory_limit_gb(&self) -> f64;
    fn emit(&self, event: &'static str, payload: Value);
    /// A loom's entry stopped (it left the sync, or its network or layout changed), after its runner
    /// stopped and before a replacement runner is made. It runs under the `reconciling` lock: no
    /// blocking IO here.
    fn loom_stopped(&self, _loom_id: &str) {}
}

/// How a peer's HTTP stream for `loom` is served: an internet copy refuses a request while one is in
/// flight (the requester moves on to another copy); a split loom's head queues it for every member.
pub fn peer_http_opts(loom: &RuntimeLoom, mode: Mode) -> PeerHttpOpts {
    PeerHttpOpts {
        refuse_when_busy: mode == Mode::Internet && !loom.is_split(),
    }
}

/// What the last reconcile decided for a loom.
#[derive(Debug, Clone, Copy)]
struct Plan {
    gate: Gate,
    ready: bool,
}

/// The runner's last known status, for when an `apply` holds the runner.
#[derive(Debug, Clone)]
struct View {
    status: RunnerStatus,
    own: Option<OwnServing>,
}

/// One synced loom with a known model.
struct LoomEntry {
    /// The loom's network and layout: the runner fits them, so a change makes a new entry.
    kind: (NetworkMode, Layout),
    runner: tokio::sync::Mutex<Box<dyn LoomRunner>>,
    meter: Arc<LoadMeter>,
    plan: Mutex<Plan>,
    view: Mutex<View>,
}

impl LoomEntry {
    /// The runner's status now, or its last known one while an `apply` holds it.
    fn observe(&self) -> View {
        match self.runner.try_lock() {
            Ok(runner) => {
                let view = View {
                    status: runner.status(),
                    own: runner.own(),
                };
                *lock(&self.view) = view.clone();
                view
            }
            Err(_) => lock(&self.view).clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DlState {
    /// With the reason of the last failed attempt.
    Running(Option<&'static str>),
    Failed,
}

/// One model's download task.
struct Download {
    id: u64,
    cancel: CancellationToken,
    state: Arc<Mutex<DlState>>,
    ended: Ended,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Reconciles the synced looms with what runs here, reports the status and routes the endpoint's
/// and the peers' requests. `Runtime` wires it to the app.
pub struct Supervisor<D: Deps> {
    deps: D,
    me: Weak<Supervisor<D>>,
    machine_id: String,
    catalogue: Vec<CatalogueModel>,
    allow: SharedAllowlist,
    usage: Mutex<UsageBook>,
    /// Serialises `sync`, the re-reconciles and `delete_model`.
    reconciling: tokio::sync::Mutex<()>,
    desired: Mutex<Vec<RuntimeLoom>>,
    looms: Mutex<HashMap<String, Arc<LoomEntry>>>,
    downloads: Mutex<HashMap<String, Download>>,
    /// Cancelled downloads that may still be ending.
    ending: Mutex<HashMap<String, Ended>>,
    last_download: AtomicU64,
    power: Mutex<PowerState>,
    last_sent: Mutex<Option<RuntimeStatus>>,
    progress_sent: Mutex<HashMap<String, Instant>>,
    /// A process event or a download step: recompute the status.
    changed: Notify,
    /// A download finished: reconcile again, so the runners see the model.
    kick: Notify,
    /// Set with `kick`; the 15 s tick also reconciles while it is set.
    stale: AtomicBool,
}

impl<D: Deps> Supervisor<D> {
    /// `allow` is the allowlist the transport checks; `usage_path` is `<app_data>/usage.json`.
    pub fn new(
        deps: D,
        machine_id: String,
        catalogue: Vec<CatalogueModel>,
        allow: SharedAllowlist,
        usage_path: PathBuf,
    ) -> Arc<Supervisor<D>> {
        Arc::new_cyclic(|me| Supervisor {
            deps,
            me: me.clone(),
            machine_id,
            catalogue,
            allow,
            usage: Mutex::new(UsageBook::load(usage_path)),
            reconciling: tokio::sync::Mutex::new(()),
            desired: Mutex::new(Vec::new()),
            looms: Mutex::new(HashMap::new()),
            downloads: Mutex::new(HashMap::new()),
            ending: Mutex::new(HashMap::new()),
            last_download: AtomicU64::new(0),
            power: Mutex::new(PowerState::default()),
            last_sent: Mutex::new(None),
            progress_sent: Mutex::new(HashMap::new()),
            changed: Notify::new(),
            kick: Notify::new(),
            stale: AtomicBool::new(false),
        })
    }

    fn model(&self, id: &str) -> Option<&CatalogueModel> {
        self.catalogue.iter().find(|m| m.id == id)
    }

    fn entry_of(&self, loom_id: &str) -> Option<Arc<LoomEntry>> {
        lock(&self.looms).get(loom_id).cloned()
    }

    fn desired_loom(&self, loom_id: &str) -> Option<RuntimeLoom> {
        lock(&self.desired)
            .iter()
            .find(|l| l.loom_id == loom_id)
            .cloned()
    }

    /// Replaces the desired state with `looms` and reconciles. Removed members are refused from the
    /// moment this returns; looms that left are stopped (no drain), and their files stay.
    pub async fn sync(&self, looms: Vec<RuntimeLoom>) {
        let _reconciling = self.reconciling.lock().await;
        *lock(&self.desired) = looms;
        self.reconcile_locked().await;
        self.publish();
    }

    /// Reconciles the last synced looms again (a download finished, the gate changed).
    async fn reconcile(&self) {
        let _reconciling = self.reconciling.lock().await;
        self.reconcile_locked().await;
        self.publish();
    }

    async fn reconcile_locked(&self) {
        self.stale.store(false, Ordering::Relaxed);
        let looms = {
            let mut seen = HashSet::new();
            let mut desired = lock(&self.desired);
            // One runner per loom: a repeated loom ID counts once.
            desired.retain(|l| seen.insert(l.loom_id.clone()));
            desired.clone()
        };
        // The allowlist first: removed members are refused from here on, and their open connections
        // and streams (an RPC stream from a former head too) end now.
        *self.allow.write().unwrap_or_else(PoisonError::into_inner) =
            Allowlist::from_looms(&looms, &self.machine_id);
        self.deps.revalidate();
        // A paused member still sends its own requests to peers, so the modes ignore the gate.
        let lan = looms.iter().any(|l| l.network == NetworkMode::Lan);
        let internet = looms.iter().any(|l| l.network == NetworkMode::Internet);
        if let Err(e) = self.deps.set_modes(lan, internet).await {
            log::warn!("runtime: transport modes (lan {lan}, internet {internet}): {e}");
        }
        let gone: Vec<(String, Arc<LoomEntry>)> = {
            let mut entries = lock(&self.looms);
            let leaving: Vec<String> = entries
                .iter()
                .filter(|(id, entry)| {
                    !looms.iter().any(|l| {
                        &l.loom_id == *id
                            && (l.network, l.layout) == entry.kind
                            && self.model(&l.model_id).is_some()
                    })
                })
                .map(|(id, _)| id.clone())
                .collect();
            leaving
                .into_iter()
                .filter_map(|id| entries.remove(&id).map(|entry| (id, entry)))
                .collect()
        };
        join_all(gone.iter().map(|(_, entry)| async move {
            entry.runner.lock().await.stop().await;
        }))
        .await;
        // Before a layout change's replacement runner is made.
        for (id, _) in &gone {
            self.deps.loom_stopped(id);
        }
        self.cancel_unused_downloads(&looms);
        let power = *lock(&self.power);
        let gates = self.plan_gates(&looms, &power);
        join_all(
            looms
                .iter()
                .map(|loom| self.reconcile_loom(loom, gates[&loom.loom_id])),
        )
        .await;
    }

    /// Every loom's gate: `decide`, then `admit` over the looms it lets run, so a loom past the
    /// machine's limit waits. It keeps no state: what runs now is the looms whose last plan ran, and
    /// a loom that left has no entry. A copy counts at the model's memory, a split at the person's
    /// amount, and a loom with an unknown model takes no room.
    fn plan_gates(&self, looms: &[RuntimeLoom], power: &PowerState) -> HashMap<String, Gate> {
        let mut gates: HashMap<String, Gate> = looms
            .iter()
            .map(|loom| {
                let gate = gate::decide(loom.config.paused, loom.config.run_when, power);
                (loom.loom_id.clone(), gate)
            })
            .collect();
        let admitted: HashSet<String> = lock(&self.looms)
            .iter()
            .filter(|(_, entry)| lock(&entry.plan).gate == Gate::Run)
            .map(|(id, _)| id.clone())
            .collect();
        let wants: Vec<(String, f64)> = looms
            .iter()
            .filter(|loom| gates[&loom.loom_id] == Gate::Run)
            .filter_map(|loom| {
                let model = self.model(&loom.model_id)?;
                let gb = if loom.is_split() {
                    loom.config.memory_gb
                } else {
                    model.memory_gb
                };
                Some((loom.loom_id.clone(), gb))
            })
            .collect();
        let fits = gate::admit(self.deps.memory_limit_gb(), &admitted, &wants);
        for (id, _) in &wants {
            if !fits.contains(id) {
                gates.insert(
                    id.clone(),
                    Gate::Pause {
                        reason: Some(WAITS_FOR_ROOM),
                    },
                );
            }
        }
        gates
    }

    async fn reconcile_loom(&self, loom: &RuntimeLoom, gate: Gate) {
        let Some(model) = self.model(&loom.model_id) else {
            return;
        };
        let ready = self.deps.model_ready(model);
        if !ready && gate == Gate::Run {
            self.ensure_download(model);
        }
        let entry = self.entry(loom).await;
        *lock(&entry.plan) = Plan { gate, ready };
        let mut runner = entry.runner.lock().await;
        runner.apply(loom, model, &gate, ready).await;
        *lock(&entry.view) = View {
            status: runner.status(),
            own: runner.own(),
        };
    }

    /// The loom's entry, with a new runner the first time.
    async fn entry(&self, loom: &RuntimeLoom) -> Arc<LoomEntry> {
        let existing = self.entry_of(&loom.loom_id);
        if let Some(entry) = existing {
            return entry;
        }
        let me = self.me.clone();
        let on_event: OnEvent = Arc::new(move || {
            if let Some(sup) = me.upgrade() {
                sup.changed.notify_one();
            }
        });
        let runner = self.deps.runner(loom, on_event).await;
        let view = View {
            status: runner.status(),
            own: None,
        };
        let entry = Arc::new(LoomEntry {
            kind: (loom.network, loom.layout),
            meter: runner.meter(),
            runner: tokio::sync::Mutex::new(runner),
            plan: Mutex::new(Plan {
                gate: Gate::Run,
                ready: false,
            }),
            view: Mutex::new(view),
        });
        lock(&self.looms).insert(loom.loom_id.clone(), entry.clone());
        entry
    }

    /// Starts the model's download unless one runs (or failed) already.
    fn ensure_download(&self, model: &CatalogueModel) {
        let mut downloads = lock(&self.downloads);
        if downloads.contains_key(&model.id) {
            return;
        }
        let prior = lock(&self.ending).remove(&model.id);
        let id = self.last_download.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel = CancellationToken::new();
        let state = Arc::new(Mutex::new(DlState::Running(None)));
        let task = tokio::spawn(run_download(
            self.me.clone(),
            model.clone(),
            cancel.clone(),
            state.clone(),
            id,
            prior,
        ));
        let ended: Ended = async move {
            let _ = task.await;
        }
        .boxed()
        .shared();
        downloads.insert(
            model.id.clone(),
            Download {
                id,
                cancel,
                state,
                ended,
            },
        );
    }

    /// Cancels the downloads of models no synced loom uses; their `.part` stays for a resume.
    fn cancel_unused_downloads(&self, looms: &[RuntimeLoom]) {
        let mut downloads = lock(&self.downloads);
        let unused: Vec<String> = downloads
            .keys()
            .filter(|id| !looms.iter().any(|l| &l.model_id == *id))
            .cloned()
            .collect();
        let mut ending = lock(&self.ending);
        for id in unused {
            if let Some(download) = downloads.remove(&id) {
                download.cancel.cancel();
                ending.insert(id, download.ended);
            }
        }
    }

    /// A download task's verified file is in place: reconcile again.
    fn download_done(&self, model_id: &str, id: u64) {
        let mut downloads = lock(&self.downloads);
        if downloads.get(model_id).is_some_and(|d| d.id == id) {
            downloads.remove(model_id);
        }
        drop(downloads);
        self.stale.store(true, Ordering::Relaxed);
        self.kick.notify_one();
        self.changed.notify_one();
    }

    /// The machine's limit changed: reconcile now, so a loom doesn't sit paused at the old limit until
    /// the next sample.
    fn limit_changed(&self) {
        self.stale.store(true, Ordering::Relaxed);
        self.kick.notify_one();
    }

    /// Emits `model://progress` at most every 250 ms per model, and always the last step.
    fn on_progress(&self, model_id: &str, done: u64, total: u64) {
        let now = Instant::now();
        {
            let mut sent = lock(&self.progress_sent);
            let due = done >= total
                || sent
                    .get(model_id)
                    .is_none_or(|at| now.saturating_duration_since(*at) >= PROGRESS_EVERY);
            if !due {
                return;
            }
            sent.insert(model_id.to_owned(), now);
        }
        self.deps.emit(
            PROGRESS_EVENT,
            json!({ "modelId": model_id, "bytes": done, "total": total }),
        );
        self.changed.notify_one();
    }

    /// Every synced loom's state, load, layers and usage, and this machine's internet address.
    pub fn status(&self) -> RuntimeStatus {
        let looms = lock(&self.desired).clone();
        let now = self.deps.now();
        RuntimeStatus {
            node_addr: self.deps.internet_addr(),
            looms: looms.iter().map(|l| self.loom_status(l, now)).collect(),
        }
    }

    fn loom_status(&self, loom: &RuntimeLoom, now: SystemTime) -> LoomStatus {
        let mut status = LoomStatus {
            loom_id: loom.loom_id.clone(),
            state: LoomState::Idle,
            load: 0.0,
            layers: None,
            is_head: false,
            error: None,
            usage: lock(&self.usage).day_usage(&loom.loom_id, now),
        };
        if self.model(&loom.model_id).is_none() {
            status.state = LoomState::Error;
            status.error = Some(UNKNOWN_MODEL.into());
            return status;
        }
        let Some(entry) = self.entry_of(&loom.loom_id) else {
            return status;
        };
        let plan = *lock(&entry.plan);
        let (state, layers, is_head, error) = entry.observe().status;
        status.load = entry.meter.load(Instant::now());
        if let Gate::Pause { reason } = plan.gate {
            status.state = LoomState::Paused;
            status.error = reason.map(str::to_owned);
            return status;
        }
        if !plan.ready {
            let download = lock(&self.downloads)
                .get(&loom.model_id)
                .map(|d| *lock(&d.state));
            if download == Some(DlState::Failed) {
                status.state = LoomState::Error;
                status.error = Some(DOWNLOAD_FAILED.into());
                return status;
            }
            // A split loom's worker serves its layers while its own copy downloads.
            let worker_serving = loom.is_split() && state == LoomState::Serving;
            if !worker_serving {
                status.state = LoomState::Downloading;
                status.error = match download {
                    Some(DlState::Running(reason)) => reason.map(str::to_owned),
                    _ => None,
                };
                return status;
            }
        }
        status.state = state;
        status.layers = layers;
        status.is_head = is_head;
        status.error = error;
        status
    }

    /// Emits the status when it differs from the last one sent.
    pub fn publish(&self) {
        let mut last = lock(&self.last_sent);
        let status = self.status();
        if last.as_ref() == Some(&status) {
            return;
        }
        self.emit_status(&status);
        *last = Some(status);
    }

    /// Emits the status even when unchanged, while any loom serves.
    fn heartbeat(&self) {
        let mut last = lock(&self.last_sent);
        let status = self.status();
        if status.looms.iter().any(|l| l.state == LoomState::Serving) {
            self.emit_status(&status);
            *last = Some(status);
        }
    }

    fn emit_status(&self, status: &RuntimeStatus) {
        match serde_json::to_value(status) {
            Ok(payload) => self.deps.emit(STATUS_EVENT, payload),
            Err(e) => log::warn!("runtime status: {e}"),
        }
    }

    /// Deletes the model's files, unless a synced loom uses it. A cancelled download of it ends
    /// first, so nothing writes the files while they go. The engine's RPC cache, shared by every
    /// model, goes too only while no split loom is synced, and a cache that can't be cleared doesn't
    /// fail a delete that worked.
    pub async fn delete_model(&self, model_id: &str) -> Result<(), CommandError> {
        let _reconciling = self.reconciling.lock().await;
        if lock(&self.desired).iter().any(|l| l.model_id == model_id) {
            return Err(CommandError::new(IN_USE, IN_USE_MESSAGE));
        }
        let live = lock(&self.downloads).remove(model_id);
        if let Some(download) = &live {
            download.cancel.cancel();
        }
        let ending = lock(&self.ending).remove(model_id);
        for ended in live.map(|d| d.ended).into_iter().chain(ending) {
            ended.await;
        }
        self.deps
            .delete_model(model_id)
            .map_err(|e| CommandError::from(format!("delete {model_id}: {e}")))?;
        if lock(&self.desired).iter().any(|l| l.is_split()) {
            return Ok(());
        }
        if let Err(e) = self.deps.clear_engine_cache() {
            log::warn!("rpc cache: {e}");
        }
        Ok(())
    }

    /// Samples the power state off the async threads; reconciles when a loom's gate changes.
    async fn sample_power(self: &Arc<Self>) {
        let sup = self.clone();
        let Ok(power) = tokio::task::spawn_blocking(move || sup.deps.power()).await else {
            return;
        };
        *lock(&self.power) = power;
        let looms = lock(&self.desired).clone();
        let gates = self.plan_gates(&looms, &power);
        let changed = looms.iter().any(|loom| {
            self.entry_of(&loom.loom_id)
                .is_some_and(|entry| lock(&entry.plan).gate != gates[&loom.loom_id])
        });
        if changed || self.stale.load(Ordering::Relaxed) {
            self.reconcile().await;
        }
    }

    /// Asks every online peer of each internet loom with copies for its status
    /// (`GET /shareloom/status`), into the loom's `peer_loads`. A split loom routes to its head.
    async fn poll_peers(&self) {
        let looms: Vec<RuntimeLoom> = lock(&self.desired)
            .iter()
            .filter(|l| l.network == NetworkMode::Internet && !l.is_split())
            .cloned()
            .collect();
        let mut polls = Vec::new();
        for loom in &looms {
            let Some(entry) = self.entry_of(&loom.loom_id) else {
                continue;
            };
            for peer in loom.peers.iter().filter(|p| p.online) {
                match PeerAddr::from_peer(peer) {
                    Ok(addr) => polls.push(self.poll_peer(entry.clone(), &loom.loom_id, addr)),
                    Err(e) => log::debug!("internet loom {}: {e}", loom.loom_id),
                }
            }
        }
        join_all(polls).await;
    }

    async fn poll_peer(&self, entry: Arc<LoomEntry>, loom_id: &str, peer: PeerAddr) {
        let started = Instant::now();
        let fetched = tokio::time::timeout(STATUS_POLL_TIMEOUT, self.fetch_status(loom_id, &peer))
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("no status within 5 s")));
        let status = match fetched {
            Ok(status) => status,
            Err(e) => {
                log::debug!("internet loom {loom_id}: status of {}: {e}", peer.node_id);
                return;
            }
        };
        let rtt_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
        let runner = entry.runner.lock().await;
        if let Some(loads) = runner.peer_loads() {
            lock(loads).update(peer.node_id, status, rtt_ms, Instant::now());
        }
    }

    async fn fetch_status(&self, loom_id: &str, peer: &PeerAddr) -> anyhow::Result<PeerStatus> {
        let s = self
            .deps
            .open_http(Mode::Internet, peer, hello(loom_id))
            .await?;
        let req = Request::builder()
            .method(Method::GET)
            .uri(STATUS_PATH)
            .header(HOST, PEER_HOST)
            .body(Full::new(Bytes::new()))?;
        let resp = proxy::forward(Box::new(s), req).await?;
        anyhow::ensure!(resp.status().is_success(), "HTTP {}", resp.status());
        let body = Limited::new(resp.into_body(), STATUS_BODY_LIMIT)
            .collect()
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .to_bytes();
        Ok(serde_json::from_slice(&body)?)
    }

    /// A peer's `ALPN_HTTP` stream: served by this machine's `llama-server` while the loom runs
    /// here; otherwise `/shareloom/status` answers and everything else is 503 `busy`. A split loom's
    /// worker that isn't the head never serves HTTP.
    async fn serve_peer(self: Arc<Self>, mode: Mode, loom_id: String, s: BiStream) {
        let serving = match self.entry_of(&loom_id) {
            Some(entry) => {
                let own = entry.runner.lock().await.own();
                own.and_then(|o| Some((o.port, self.deps.local_key(o.port)?, entry.meter.clone())))
            }
            None => None,
        };
        let opts = match self.desired_loom(&loom_id) {
            Some(loom) => peer_http_opts(&loom, mode),
            None => PeerHttpOpts {
                refuse_when_busy: mode == Mode::Internet,
            },
        };
        let sup = Arc::downgrade(&self);
        drop(self);
        if let Some((port, key, meter)) = serving {
            let id = loom_id.clone();
            let on_served = move |tokens| {
                if let Some(sup) = sup.upgrade() {
                    lock(&sup.usage).record_served(&id, tokens, sup.deps.now());
                }
            };
            serve_peer_http_opts(s, port, key, meter, opts, on_served).await;
            return;
        }
        let service = hyper::service::service_fn(move |req: Request<Incoming>| {
            let reply = match sup.upgrade() {
                Some(sup) => sup.not_serving_reply(&loom_id, &req),
                None => busy_reply(0.0),
            };
            async move { Ok::<_, Infallible>(reply) }
        });
        if let Err(e) = hyper::server::conn::http1::Builder::new()
            .serve_connection(TokioIo::new(s), service)
            .await
        {
            log::debug!("peer http connection: {e}");
        }
    }

    fn not_serving_reply(&self, loom_id: &str, req: &Request<Incoming>) -> Response<Body> {
        let status = self
            .desired_loom(loom_id)
            .map(|loom| self.loom_status(&loom, self.deps.now()));
        let (state, load) = status.map_or((LoomState::Idle, 0.0), |s| (s.state, s.load));
        if req.method() != Method::GET || req.uri().path() != STATUS_PATH {
            return busy_reply(load);
        }
        let body = PeerStatus {
            state,
            load,
            engine: ENGINE_BUILD.into(),
        };
        let mut resp = Response::new(Body::from(serde_json::to_string(&body).unwrap_or_default()));
        resp.headers_mut()
            .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        with_load(resp, load)
    }

    /// Flushes the usage book, cancels the downloads and stops every runner (each within 6 s).
    async fn shutdown(&self) {
        if let Err(e) = lock(&self.usage).flush() {
            log::warn!("usage book: {e}");
        }
        for download in lock(&self.downloads).values() {
            download.cancel.cancel();
        }
        let entries: Vec<Arc<LoomEntry>> = lock(&self.looms).values().cloned().collect();
        join_all(entries.iter().map(|entry| async move {
            entry.runner.lock().await.stop().await;
        }))
        .await;
    }
}

/// The `Hello` of an `ALPN_HTTP` stream for `loom_id`.
fn hello(loom_id: &str) -> Hello {
    Hello {
        v: HELLO_V,
        loom_id: loom_id.to_owned(),
        engine: ENGINE_BUILD.into(),
        layers: None,
        output: false,
        standby: false,
    }
}

fn busy_reply(load: f64) -> Response<Body> {
    with_load(
        proxy::error_response(StatusCode::SERVICE_UNAVAILABLE, "busy", NOT_SERVING),
        load,
    )
}

fn with_load(mut resp: Response<Body>, load: f64) -> Response<Body> {
    if let Ok(value) = HeaderValue::from_str(&format!("{load:.1}")) {
        resp.headers_mut().insert(LOAD_HEADER, value);
    }
    resp
}

/// The wait before download retry `attempt` (1-based): 5 s, doubling, at most 5 min.
fn retry_delay(attempt: u32) -> Duration {
    let doublings = attempt.saturating_sub(1).min(16);
    DOWNLOAD_RETRY_FIRST
        .saturating_mul(1 << doublings)
        .min(DOWNLOAD_RETRY_MAX)
}

/// One model's download: retried after network errors (with backoff) and a full disk (every
/// minute), once after a hash mismatch, then `Failed`. It holds the supervisor only weakly.
async fn run_download<D: Deps>(
    sup: Weak<Supervisor<D>>,
    model: CatalogueModel,
    cancel: CancellationToken,
    state: Arc<Mutex<DlState>>,
    id: u64,
    prior: Option<Ended>,
) {
    // A cancelled download of the same model may still be writing its part.
    if let Some(prior) = prior {
        prior.await;
    }
    let mut network_failures = 0;
    let mut hash_failures = 0;
    loop {
        let Some(s) = sup.upgrade() else {
            return;
        };
        let progress: OnProgress = {
            let sup = sup.clone();
            let model_id = model.id.clone();
            Box::new(move |done, total| {
                if let Some(sup) = sup.upgrade() {
                    sup.on_progress(&model_id, done, total);
                }
            })
        };
        let attempt = s.deps.download(&model, cancel.clone(), progress);
        drop(s);
        let result = attempt.await;
        let Some(s) = sup.upgrade() else {
            return;
        };
        let (reason, wait) = match result {
            Ok(()) => {
                s.download_done(&model.id, id);
                return;
            }
            Err(DownloadError::Cancelled) => return,
            Err(DownloadError::HashMismatch) => {
                hash_failures += 1;
                log::warn!("model {}: the download doesn't match its sha256", model.id);
                if hash_failures > 1 {
                    *lock(&state) = DlState::Failed;
                    s.changed.notify_one();
                    return;
                }
                (DOWNLOAD_RETRY, Duration::ZERO)
            }
            Err(DownloadError::NotEnoughDisk { need_bytes }) => {
                log::warn!("model {}: {need_bytes} bytes of disk needed", model.id);
                (NO_DISK, NO_DISK_RETRY)
            }
            Err(DownloadError::Network(e)) => {
                network_failures += 1;
                log::warn!("model {}: {e}", model.id);
                (DOWNLOAD_RETRY, retry_delay(network_failures))
            }
        };
        *lock(&state) = DlState::Running(Some(reason));
        s.changed.notify_one();
        drop(s);
        tokio::select! {
            () = cancel.cancelled() => return,
            () = tokio::time::sleep(wait) => {}
        }
    }
}

impl<D: Deps> endpoint::Router for Supervisor<D> {
    fn loom_ids(&self) -> Vec<String> {
        lock(&self.desired)
            .iter()
            .map(|l| l.loom_id.clone())
            .collect()
    }

    /// A split loom (lan, or internet with the split layout): this machine's head, else the loom's
    /// online head. Internet copies: `rank_targets` over this machine's copy and the peers' fresh
    /// statuses. A paused member still reaches its peers.
    fn targets(&self, loom_id: &str) -> Vec<Target> {
        let (Some(loom), Some(entry)) = (self.desired_loom(loom_id), self.entry_of(loom_id)) else {
            return Vec::new();
        };
        if loom.is_split() {
            if let Some(own) = entry.observe().own {
                return vec![Target::Local(own.port)];
            }
            return split_head(&loom, &self.machine_id)
                .map(|head| vec![Target::Peer(Mode::from(loom.network), head)])
                .unwrap_or_default();
        }
        let (own, fresh) = match entry.runner.try_lock() {
            Ok(runner) => (
                runner.own(),
                runner
                    .peer_loads()
                    .map(|loads| lock(loads).fresh(Instant::now()))
                    .unwrap_or_default(),
            ),
            Err(_) => (lock(&entry.view).own, Vec::new()),
        };
        let peers: Vec<(PeerAddr, PeerStatus, u32)> = fresh
            .into_iter()
            .filter_map(|(node, status, rtt)| {
                let peer = loom
                    .peers
                    .iter()
                    .find(|p| p.node_id.parse::<EndpointId>().ok() == Some(node))?;
                Some((PeerAddr::from_peer(peer).ok()?, status, rtt))
            })
            .collect();
        rank_targets(own, &peers)
    }

    fn open<'a>(&'a self, t: &'a Target) -> BoxFuture<'a, anyhow::Result<Box<dyn AsyncReadWrite>>> {
        async move {
            match t {
                Target::Local(port) => connect_local(*port).await,
                Target::Peer(..) => anyhow::bail!("a peer stream needs the loom id"),
            }
        }
        .boxed()
    }

    fn open_for<'a>(
        &'a self,
        loom_id: &'a str,
        t: &'a Target,
    ) -> BoxFuture<'a, anyhow::Result<Box<dyn AsyncReadWrite>>> {
        async move {
            match t {
                Target::Local(port) => connect_local(*port).await,
                Target::Peer(mode, peer) => {
                    let s = self.deps.open_http(*mode, peer, hello(loom_id)).await?;
                    Ok(Box::new(s) as Box<dyn AsyncReadWrite>)
                }
            }
        }
        .boxed()
    }

    fn record_made(&self, loom_id: &str) {
        lock(&self.usage).record_made(loom_id, self.deps.now());
    }

    fn local_key(&self, port: u16) -> Option<String> {
        self.deps.local_key(port)
    }

    fn record_served(&self, loom_id: &str, tokens: u64) {
        lock(&self.usage).record_served(loom_id, tokens, self.deps.now());
    }

    fn record_peer_load(&self, loom_id: &str, target: &Target, load: f64) {
        let Target::Peer(_, peer) = target else {
            return;
        };
        let Some(entry) = self.entry_of(loom_id) else {
            return;
        };
        let Ok(runner) = entry.runner.try_lock() else {
            return;
        };
        let Some(loads) = runner.peer_loads() else {
            return;
        };
        let mut loads = lock(loads);
        let now = Instant::now();
        if let Some((node, mut status, rtt)) = loads
            .fresh(now)
            .into_iter()
            .find(|(node, ..)| *node == peer.node_id)
        {
            status.load = load;
            loads.update(node, status, rtt, now);
        }
    }

    fn meter(&self, loom_id: &str) -> Option<Arc<LoadMeter>> {
        self.entry_of(loom_id).map(|entry| entry.meter.clone())
    }
}

/// A split loom's head when it is another online member.
fn split_head(loom: &RuntimeLoom, my_machine_id: &str) -> Option<PeerAddr> {
    let head = loom.head.as_ref()?;
    if head.machine_id == my_machine_id {
        return None;
    }
    let peer = loom
        .peers
        .iter()
        .find(|p| p.online && p.machine_id == head.machine_id)?;
    PeerAddr::from_peer(peer).ok()
}

async fn connect_local(port: u16) -> anyhow::Result<Box<dyn AsyncReadWrite>> {
    let tcp = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
    tcp.set_nodelay(true)?;
    Ok(Box::new(tcp))
}

/// The transport's `Inbound`: hands the peers' streams to the supervisor, which it holds weakly
/// (the supervisor owns the transport).
struct InboundHandle<D: Deps>(Weak<Supervisor<D>>);

impl<D: Deps> Inbound for InboundHandle<D> {
    fn rpc(
        &self,
        loom_id: String,
        hello: Hello,
        s: BiStream,
    ) -> BoxFuture<'static, Result<(), String>> {
        let sup = self.0.clone();
        async move {
            let entry = sup
                .upgrade()
                .and_then(|sup| sup.entry_of(&loom_id))
                .ok_or_else(|| NOT_SERVING.to_owned())?;
            let serve = entry.runner.lock().await.on_rpc_stream(hello, s);
            serve.await
        }
        .boxed()
    }

    fn http(
        &self,
        mode: Mode,
        loom_id: String,
        _peer: EndpointId,
        s: BiStream,
    ) -> BoxFuture<'static, ()> {
        let sup = self.0.clone();
        async move {
            if let Some(sup) = sup.upgrade() {
                sup.serve_peer(mode, loom_id, s).await;
            }
        }
        .boxed()
    }
}

/// What the real runners share: the engine, this machine's dirs and id, the transport, the
/// per-launch API keys by port and the pre-seeded tensor cache's bookkeeping.
struct EngineCtx {
    engine: Engine,
    data_dir: PathBuf,
    model_dir: PathBuf,
    log_dir: PathBuf,
    machine_id: String,
    transport: OnceLock<Transport>,
    keys: Mutex<HashMap<u16, String>>,
    tunnels: Mutex<HashMap<u16, LocalTunnel>>,
    /// The cache hashes each split loom's last pre-seed wrote or found, by loom: `prune_cache` keeps
    /// their union.
    cache_keep: Mutex<HashMap<String, HashSet<String>>>,
    /// The split looms with a runner: only their pre-seeds enter `cache_keep` (a pre-seed still
    /// running when its loom stops can't be cancelled). Locked before `cache_keep`.
    cache_live: Mutex<HashSet<String>>,
    /// Held across every seed, its record and every prune: they share one cache dir and its
    /// `seeded.json`.
    cache_lock: tokio::sync::Mutex<()>,
}

impl EngineCtx {
    fn transport(&self) -> anyhow::Result<&Transport> {
        self.transport.get().context("the transport isn't started")
    }

    /// Deletes the pre-seeded cache files no split loom keeps (blocking IO; the caller holds
    /// `cache_lock`).
    fn prune_cache(&self) {
        let keep: HashSet<String> = lock(&self.cache_keep).values().flatten().cloned().collect();
        match rpc_cache::prune(&rpc_cache::cache_dir(&self.data_dir), &keep) {
            Ok(0) => {}
            Ok(n) => log::info!("rpc cache: pruned {n} pre-seeded files"),
            Err(e) => log::warn!("rpc cache: prune: {e}"),
        }
    }

    /// Prunes the cache under `cache_lock`, on a blocking thread.
    async fn prune_cache_locked(self: Arc<Self>) {
        let _cache = self.cache_lock.lock().await;
        let ctx = self.clone();
        if let Err(e) = tokio::task::spawn_blocking(move || ctx.prune_cache()).await {
            log::warn!("rpc cache: prune task: {e}");
        }
    }

    fn spec(
        &self,
        program: &Path,
        args: Vec<String>,
        health: Health,
        log_name: String,
    ) -> ProcSpec {
        let (env, cwd) = sidecar::spawn_env(&self.engine, &self.data_dir, sidecar::inherited_env());
        ProcSpec {
            program: program.to_owned(),
            args,
            env,
            cwd,
            health,
            log_name,
        }
    }

    /// `llama-server` for `loom_id`, restarted per `policy`; its `--api-key` is kept for `local_key`
    /// while it runs.
    fn spawn_server(
        self: &Arc<Self>,
        loom_id: &str,
        args: LlamaServerArgs,
        events: mpsc::Sender<ProcEvent>,
        on_event: OnEvent,
        policy: BackoffPolicy,
    ) -> Supervised {
        let port = args.port;
        lock(&self.keys).insert(port, args.api_key.clone());
        let health = Health::Http {
            port,
            path: "/health",
        };
        let spec = self.spec(
            &self.engine.server,
            args.to_args(),
            health,
            format!("llama-server-{loom_id}"),
        );
        let ctx = self.clone();
        let events = tee(events, on_event, move || {
            lock(&ctx.keys).remove(&port);
        });
        Supervised::spawn(spec, policy, &self.log_dir, events)
    }

    /// `rpc-server` for `loom_id`, restarted per `policy`.
    fn spawn_rpc(
        &self,
        loom_id: &str,
        args: RpcServerArgs,
        events: mpsc::Sender<ProcEvent>,
        on_event: OnEvent,
        policy: BackoffPolicy,
    ) -> Supervised {
        let health = Health::Tcp { port: args.port };
        let spec = self.spec(
            &self.engine.rpc,
            args.to_args(),
            health,
            format!("rpc-server-{loom_id}"),
        );
        let events = tee(events, on_event, || {});
        Supervised::spawn(spec, policy, &self.log_dir, events)
    }
}

/// Forwards a process's events to its runner, then tells the supervisor; `on_end` runs once the
/// process is no longer supervised.
fn tee(
    events: mpsc::Sender<ProcEvent>,
    on_event: OnEvent,
    on_end: impl FnOnce() + Send + 'static,
) -> mpsc::Sender<ProcEvent> {
    let (tx, mut rx) = mpsc::channel(16);
    tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            let _ = events.send(event).await;
            on_event();
        }
        on_end();
    });
    tx
}

/// The first accelerator the engine lists (`MTL0`, `Vulkan0`, `CUDA0`); `None` means the CPU only.
async fn local_gpu(engine: &Engine) -> Option<String> {
    let devices = match engine.devices().await {
        Ok(devices) => devices,
        Err(e) => {
            log::warn!("engine devices: {e:#}");
            return None;
        }
    };
    first_accelerator(&devices).map(|d| d.name.clone())
}

/// A split loom runner's environment: the real tunnels (over the loom's transport `mode`), engine,
/// processes and tensor cache.
struct AppLanEnv {
    loom_id: String,
    ctx: Arc<EngineCtx>,
    on_event: OnEvent,
    /// `Lan` for a lan loom, `Internet` for a split internet loom.
    mode: Mode,
    /// The connection this machine holds to the loom's head. It dies with the runner.
    hold: Mutex<Option<HeadHold>>,
}

impl AppLanEnv {
    /// A split internet loom's processes ride out relay reconnects and path changes.
    fn backoff(&self) -> BackoffPolicy {
        if self.mode == Mode::Internet {
            BackoffPolicy::internet()
        } else {
            BackoffPolicy::default()
        }
    }
}

impl LanEnv for AppLanEnv {
    async fn open_tunnel(&self, peer: &PeerAddr, hello: Hello) -> anyhow::Result<u16> {
        let tunnel = self
            .ctx
            .transport()?
            .rpc_tunnel(self.mode, peer, hello)
            .await?;
        let port = tunnel.port;
        lock(&self.ctx.tunnels).insert(port, tunnel);
        Ok(port)
    }

    async fn rpc_device_names(&self, ports: &[u16]) -> anyhow::Result<Vec<String>> {
        let timeout = rpc_list_timeout(self.mode == Mode::Internet);
        list_rpc_devices(&self.ctx.engine, ports, timeout).await
    }

    async fn local_gpu(&self) -> Option<String> {
        local_gpu(&self.ctx.engine).await
    }

    fn spawn_head(&self, args: LlamaServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
        self.ctx.spawn_server(
            &self.loom_id,
            args,
            events,
            self.on_event.clone(),
            self.backoff(),
        )
    }

    fn spawn_worker(&self, args: RpcServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
        self.ctx.spawn_rpc(
            &self.loom_id,
            args,
            events,
            self.on_event.clone(),
            self.backoff(),
        )
    }

    fn close_tunnel(&self, port: u16) {
        lock(&self.ctx.tunnels).remove(&port);
    }

    fn machine_id(&self) -> &str {
        &self.ctx.machine_id
    }

    fn model_path(&self, model: &CatalogueModel) -> PathBuf {
        self.ctx.model_dir.join(format!("{}.gguf", model.id))
    }

    fn hold_head(&self, head: &PeerAddr) {
        debug_assert_eq!(self.mode, Mode::Internet);
        match self.ctx.transport() {
            Ok(transport) => {
                *lock(&self.hold) = Some(transport.hold(head.clone(), self.loom_id.clone()));
            }
            Err(e) => log::warn!("loom {}: can't hold the head: {e}", self.loom_id),
        }
    }

    fn release_head(&self) {
        lock(&self.hold).take();
    }

    /// Seeds, records the loom's hashes (while it still has a runner) and prunes, all under
    /// `cache_lock`: two looms on this worker would otherwise race on `seeded.json`, and one loom's
    /// prune could delete another's in-flight part or its fresh hashes.
    async fn preseed(&self, model: &CatalogueModel, set: LayerSet) -> anyhow::Result<()> {
        let _cache = self.ctx.cache_lock.lock().await;
        let model_path = self.model_path(model);
        let dir = rpc_cache::cache_dir(&self.ctx.data_dir);
        let seeded = tokio::task::spawn_blocking(move || rpc_cache::seed(&model_path, &dir, &set))
            .await
            .context("the pre-seed task")??;
        log::info!(
            "split loom {}: pre-seeded {} tensors ({} written, {} bytes)",
            self.loom_id,
            seeded.hashes.len(),
            seeded.written,
            seeded.bytes_written
        );
        {
            let live = lock(&self.ctx.cache_live);
            if live.contains(&self.loom_id) {
                lock(&self.ctx.cache_keep)
                    .insert(self.loom_id.clone(), seeded.hashes.into_iter().collect());
            }
        }
        let ctx = self.ctx.clone();
        tokio::task::spawn_blocking(move || ctx.prune_cache())
            .await
            .context("the cache prune task")?;
        Ok(())
    }

    /// From the model's tensor table. The dev override `SHARELOOM_SPLIT_OUTPUT_ON_WORKER` and a table
    /// that can't be read leave the tensor on the last worker.
    async fn output_tensor(&self, model: &CatalogueModel) -> Option<OutputTensor> {
        let value = std::env::var_os("SHARELOOM_SPLIT_OUTPUT_ON_WORKER");
        if output_on_worker_override(value.as_deref()) {
            log::info!(
                "lan loom {}: SHARELOOM_SPLIT_OUTPUT_ON_WORKER leaves the output on the last worker",
                self.loom_id
            );
            return None;
        }
        let path = self.model_path(model);
        tokio::task::spawn_blocking(move || rpc_cache::head_output_tensor(&path))
            .await
            .unwrap_or_else(|e| {
                log::warn!("lan loom {}: the tensor table task: {e}", self.loom_id);
                None
            })
    }
}

/// The app's `Deps`: the model store on disk, the bundled engine, the iroh transport, the system
/// power state and the webview's events.
struct AppDeps {
    ctx: Arc<EngineCtx>,
    store: Arc<ModelStore>,
    emitter: Emitter,
    /// The machine's memory limit in tenths of a GB, never 0.
    limit_tenths: Arc<AtomicU64>,
}

impl Deps for AppDeps {
    fn model_ready(&self, model: &CatalogueModel) -> bool {
        self.store.is_ready(model)
    }

    fn download(
        &self,
        model: &CatalogueModel,
        cancel: CancellationToken,
        on_progress: OnProgress,
    ) -> BoxFuture<'static, Result<(), DownloadError>> {
        let store = self.store.clone();
        let model = model.clone();
        async move { store.ensure(&model, cancel, on_progress).await.map(drop) }.boxed()
    }

    fn delete_model(&self, model_id: &str) -> io::Result<u64> {
        self.store.delete(model_id)
    }

    fn clear_engine_cache(&self) -> io::Result<u64> {
        // The cache root, not `rpc_cache::cache_dir` (`<root>/rpc`): given `rpc/`, this would also
        // remove `seeded.json` and the pre-seeded files.
        rpc_cache::remove_engine_files(&self.ctx.data_dir.join("rpc-cache"))
    }

    /// A split loom (lan, or internet with the split layout) runs on the lan runner over its own
    /// transport mode; an internet loom with copies on the internet runner.
    fn runner<'a>(
        &'a self,
        loom: &'a RuntimeLoom,
        on_event: OnEvent,
    ) -> BoxFuture<'a, Box<dyn LoomRunner>> {
        async move {
            let loom_id = loom.loom_id.clone();
            if loom.is_split() {
                lock(&self.ctx.cache_live).insert(loom_id.clone());
                let env = AppLanEnv {
                    loom_id: loom_id.clone(),
                    ctx: self.ctx.clone(),
                    on_event,
                    mode: loom.network.into(),
                    hold: Mutex::new(None),
                };
                return Box::new(LanLoom::new(loom_id, env)) as Box<dyn LoomRunner>;
            }
            let gpu = local_gpu(&self.ctx.engine).await;
            let ctx = self.ctx.clone();
            let id = loom_id.clone();
            // The runner names the file; it lives in the model dir.
            let spawn: SpawnServer = Box::new(move |mut args, events| {
                args.model = ctx.model_dir.join(&args.model);
                ctx.spawn_server(
                    &id,
                    args,
                    events,
                    on_event.clone(),
                    BackoffPolicy::default(),
                )
            });
            Box::new(InternetRunner::new(loom_id, gpu, spawn))
        }
        .boxed()
    }

    /// The loom's pre-seeded hashes stop counting at once; the prune runs in the background.
    fn loom_stopped(&self, loom_id: &str) {
        {
            let mut live = lock(&self.ctx.cache_live);
            live.remove(loom_id);
            lock(&self.ctx.cache_keep).remove(loom_id);
        }
        tokio::spawn(self.ctx.clone().prune_cache_locked());
    }

    fn local_key(&self, port: u16) -> Option<String> {
        lock(&self.ctx.keys).get(&port).cloned()
    }

    fn revalidate(&self) {
        if let Some(transport) = self.ctx.transport.get() {
            transport.revalidate();
        }
    }

    fn set_modes(&self, lan: bool, internet: bool) -> BoxFuture<'_, anyhow::Result<()>> {
        async move { self.ctx.transport()?.set_modes(lan, internet).await }.boxed()
    }

    fn internet_addr(&self) -> Option<String> {
        self.ctx.transport.get()?.internet_addr()
    }

    fn open_http<'a>(
        &'a self,
        mode: Mode,
        peer: &'a PeerAddr,
        hello: Hello,
    ) -> BoxFuture<'a, Result<BiStream, OpenError>> {
        async move {
            let transport = self
                .ctx
                .transport()
                .map_err(|e| OpenError::Connect(e.to_string()))?;
            transport.open(mode, peer, ALPN_HTTP, &hello).await
        }
        .boxed()
    }

    fn now(&self) -> SystemTime {
        SystemTime::now()
    }

    fn power(&self) -> PowerState {
        SystemPower.sample()
    }

    fn memory_limit_gb(&self) -> f64 {
        self.limit_tenths.load(Ordering::Relaxed) as f64 / 10.0
    }

    fn emit(&self, event: &'static str, payload: Value) {
        (self.emitter)(event, payload);
    }
}

/// The dirs and catalogue of a test runtime (`Runtime::start_for_tests`). `models` replaces the
/// catalogue when it isn't empty.
#[cfg(any(test, feature = "test-harness"))]
pub struct TestDirs {
    pub data_dir: PathBuf,
    pub model_dir: PathBuf,
    pub log_dir: PathBuf,
    pub models: Vec<CatalogueModel>,
    /// The machine's memory limit, so what a test syncs doesn't depend on the runner's RAM.
    pub memory_limit_gb: f64,
}

/// Whether the GPU shares the RAM, as `gpu::detect` says without waiting for `system_profiler`.
const UNIFIED_MEMORY: bool = cfg!(all(target_os = "macos", target_arch = "aarch64"));

/// This machine's RAM, as the probe reports it.
fn machine_ram_gb() -> f64 {
    use sysinfo::{MemoryRefreshKind, RefreshKind, System};

    let sys = System::new_with_specifics(
        RefreshKind::nothing().with_memory(MemoryRefreshKind::nothing().with_ram()),
    );
    gib_rounded(sys.total_memory())
}

/// The machine's memory limit from the RAM and NVML alone, until the engine's device list answers:
/// `gpu::detect` can block for 5 s, and until this is set a limit of 0 would pause every loom and
/// release its head.
fn seed_limit_tenths() -> u64 {
    gate::tenths(usable_model_memory_gb(
        machine_ram_gb(),
        nvml_vram_gb(),
        UNIFIED_MEMORY,
    ))
}

/// Stores the limit; whether that changed it.
fn store_limit(limit_tenths: &AtomicU64, gb: f64) -> bool {
    let tenths = gate::tenths(gb);
    limit_tenths.swap(tenths, Ordering::Relaxed) != tenths
}

/// Replaces the limit with the one from the engine's device list; whether that changed it. A failed
/// list leaves the seed. Can take 60 s and holds a global lock, so `Runtime::start` never awaits it.
async fn set_limit_from_engine(
    engine: &Engine,
    ram_gb: f64,
    unified: bool,
    limit_tenths: &AtomicU64,
) -> bool {
    match engine.devices().await {
        Ok(devices) => {
            let accel = first_accelerator(&devices);
            store_limit(limit_tenths, memory_limit_gb(ram_gb, accel, unified, false))
        }
        Err(e) => {
            log::warn!("engine devices: {e:#}");
            false
        }
    }
}

/// Everything `wire` needs, from the app or a test.
struct Wiring {
    data_dir: PathBuf,
    model_dir: PathBuf,
    log_dir: PathBuf,
    machine_id: String,
    engine: Engine,
    catalogue: Vec<CatalogueModel>,
    emitter: Emitter,
    dev_origin: Option<String>,
    spawn: Spawn,
    limit_tenths: Arc<AtomicU64>,
}

/// The runtime as the commands see it: the supervisor, the local endpoint and the background work.
pub struct Runtime {
    sup: Arc<Supervisor<AppDeps>>,
    info: EndpointInfo,
    /// Ends the endpoint and the background loops when the runtime drops.
    stop: CancellationToken,
}

impl Drop for Runtime {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Runtime {
    /// The app's runtime: `AppPaths` (managed first) gives the data dir, the identity and the API
    /// key; the bundled engine (or the installed CUDA pack) runs the models. Background work runs on
    /// `tauri::async_runtime`, so it keeps running after a `block_on` of this returns.
    pub async fn start(app: AppHandle) -> anyhow::Result<Arc<Runtime>> {
        let data_dir = app.state::<AppPaths>().data_dir.clone();
        let identity = identity::load_or_create(&app).map_err(anyhow::Error::msg)?;
        let model_dir = disk::model_dir(&app).map_err(anyhow::Error::msg)?;
        let log_dir = app.path().app_log_dir()?;
        let engine = match Engine::cuda_pack(&data_dir) {
            Some(engine) => engine,
            None => Engine::bundled(&app)?,
        };
        let dev_origin = if cfg!(debug_assertions) {
            app.config()
                .build
                .dev_url
                .as_ref()
                .map(|url| url.origin().ascii_serialization())
        } else {
            None
        };
        let emitter: Emitter = {
            let app = app.clone();
            Box::new(move |event, payload| {
                if let Err(e) = app.emit(event, payload) {
                    log::debug!("emit {event}: {e}");
                }
            })
        };
        let wiring = Wiring {
            data_dir: data_dir.clone(),
            model_dir,
            log_dir,
            machine_id: identity.machine_id,
            engine: engine.clone(),
            catalogue: catalogue::catalogue().to_vec(),
            emitter,
            dev_origin,
            spawn: |task| {
                tauri::async_runtime::spawn(task);
            },
            limit_tenths: Arc::new(AtomicU64::new(seed_limit_tenths())),
        };
        let secret = identity.secret_key;
        let runtime = wire(wiring, move |allow, inbound| {
            Transport::start(secret, allow, inbound).boxed()
        })
        .await?;
        let sup = Arc::downgrade(&runtime.sup);
        let stop = runtime.stop.child_token();
        tauri::async_runtime::spawn(fetch_cuda_pack(engine.clone(), data_dir, sup.clone(), stop));
        let limit_tenths = runtime.sup.deps.limit_tenths.clone();
        let ram_gb = machine_ram_gb();
        tauri::async_runtime::spawn(async move {
            if set_limit_from_engine(&engine, ram_gb, UNIFIED_MEMORY, &limit_tenths).await
                && let Some(sup) = sup.upgrade()
            {
                sup.limit_changed();
            }
        });
        Ok(runtime)
    }

    /// `start` without an `AppHandle`: events go nowhere, the identity and API key come from
    /// `dirs.data_dir`, and `relay: None` means `iroh_relay_url()`. The endpoint binds
    /// `bind_with_fallback(4141)`. Background work runs on the caller's tokio runtime.
    #[cfg(any(test, feature = "test-harness"))]
    pub async fn start_for_tests(
        dirs: TestDirs,
        engine: Engine,
        secret: SecretKey,
        relay: Option<RelayUrl>,
    ) -> Arc<Runtime> {
        let identity =
            identity::load_or_create_in(&dirs.data_dir).expect("the test machine identity");
        let catalogue = if dirs.models.is_empty() {
            catalogue::catalogue().to_vec()
        } else {
            dirs.models
        };
        let wiring = Wiring {
            data_dir: dirs.data_dir,
            model_dir: dirs.model_dir,
            log_dir: dirs.log_dir,
            machine_id: identity.machine_id,
            engine,
            catalogue,
            emitter: Box::new(|_, _| {}),
            dev_origin: None,
            spawn: |task| {
                tokio::spawn(task);
            },
            limit_tenths: Arc::new(AtomicU64::new(gate::tenths(dirs.memory_limit_gb))),
        };
        let relay = relay.unwrap_or_else(iroh_relay_url);
        wire(wiring, move |allow, inbound| {
            Transport::start_with_relay(secret, allow, inbound, relay).boxed()
        })
        .await
        .expect("the test runtime starts")
    }

    pub async fn sync(&self, looms: Vec<RuntimeLoom>) {
        self.sup.sync(looms).await;
    }

    pub fn status(&self) -> RuntimeStatus {
        self.sup.status()
    }

    pub fn endpoint_info(&self) -> EndpointInfo {
        self.info.clone()
    }

    /// The engine's devices (`Engine::devices`): cached once it has succeeded, and a failure is tried
    /// again on the next call.
    pub async fn engine_devices(&self) -> anyhow::Result<Vec<EngineDevice>> {
        self.sup.deps.ctx.engine.devices().await
    }

    /// Sets the machine's limit from a probe that read the device list; a change applies at once.
    pub fn set_memory_limit(&self, gb: f64) {
        if store_limit(&self.sup.deps.limit_tenths, gb) {
            self.sup.limit_changed();
        }
    }

    /// The runtime's iroh transport.
    #[cfg(any(test, feature = "test-harness"))]
    pub fn transport(&self) -> &Transport {
        self.sup
            .deps
            .ctx
            .transport
            .get()
            .expect("the transport is started")
    }

    /// The pids of this runtime's live sidecars: the children of this process that run its engine's
    /// `llama-server` or `rpc-server`. Matched by program path, so each test runtime needs its own
    /// engine copy.
    #[cfg(any(test, feature = "test-harness"))]
    pub fn child_pids(&self) -> Vec<u32> {
        engine_children(&self.sup.deps.ctx.engine)
    }

    pub async fn delete_model(&self, model_id: &str) -> Result<(), CommandError> {
        self.sup.delete_model(model_id).await
    }

    /// On quit: flushes the usage book and stops every runner, within 6 s.
    pub async fn shutdown(&self) {
        self.stop.cancel();
        if tokio::time::timeout(SHUTDOWN_BUDGET, self.sup.shutdown())
            .await
            .is_err()
        {
            log::warn!("runtime: the runners didn't stop within 6 s");
        }
    }
}

/// The live (not zombie) children of this process whose program is `engine.server` or `engine.rpc`.
#[cfg(any(test, feature = "test-harness"))]
fn engine_children(engine: &Engine) -> Vec<u32> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System, UpdateKind};

    let programs = [&engine.server, &engine.rpc];
    // `exe()` is the resolved path (`/private/var/…` for a `/var/…` temp dir on macOS).
    let resolved: Vec<PathBuf> = programs
        .iter()
        .filter_map(|p| p.canonicalize().ok())
        .collect();
    let me = Pid::from_u32(std::process::id());
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_cmd(UpdateKind::Always),
    );
    let mut pids: Vec<u32> = system
        .processes()
        .values()
        .filter(|p| p.parent() == Some(me))
        .filter(|p| !matches!(p.status(), ProcessStatus::Zombie | ProcessStatus::Dead))
        .filter(|p| {
            let by_exe = p.exe().is_some_and(|exe| resolved.iter().any(|r| r == exe));
            let by_argv0 = p.cmd().first().is_some_and(|argv0| {
                programs
                    .iter()
                    .any(|prog| Path::new(argv0) == prog.as_path())
            });
            by_exe || by_argv0
        })
        .map(|p| p.pid().as_u32())
        .collect();
    pids.sort_unstable();
    pids
}

/// Builds the supervisor, starts the transport and the local endpoint, and starts the background
/// work: the power gate every 15 s, the status on process events and download steps, the heartbeat,
/// the usage flush and the peer status poll.
async fn wire(
    w: Wiring,
    start_transport: impl FnOnce(
        SharedAllowlist,
        Arc<dyn Inbound>,
    ) -> BoxFuture<'static, anyhow::Result<Transport>>,
) -> anyhow::Result<Arc<Runtime>> {
    let api_key = identity::load_or_create_api_key(&w.data_dir)?;
    let allow: SharedAllowlist = Arc::new(RwLock::new(Allowlist::default()));
    let ctx = Arc::new(EngineCtx {
        engine: w.engine,
        data_dir: w.data_dir.clone(),
        model_dir: w.model_dir.clone(),
        log_dir: w.log_dir,
        machine_id: w.machine_id.clone(),
        transport: OnceLock::new(),
        keys: Mutex::new(HashMap::new()),
        tunnels: Mutex::new(HashMap::new()),
        cache_keep: Mutex::new(HashMap::new()),
        cache_live: Mutex::new(HashSet::new()),
        cache_lock: tokio::sync::Mutex::new(()),
    });
    let store = Arc::new(ModelStore::new(
        w.model_dir,
        w.data_dir.join("downloads"),
        |p| fs4::available_space(p),
    ));
    let deps = AppDeps {
        ctx: ctx.clone(),
        store,
        emitter: w.emitter,
        limit_tenths: w.limit_tenths,
    };
    let sup = Supervisor::new(
        deps,
        w.machine_id,
        w.catalogue,
        allow.clone(),
        w.data_dir.join("usage.json"),
    );
    let inbound: Arc<dyn Inbound> = Arc::new(InboundHandle(Arc::downgrade(&sup)));
    let transport = start_transport(allow, inbound).await?;
    if ctx.transport.set(transport).is_err() {
        anyhow::bail!("the transport started twice");
    }
    sup.sample_power().await;

    let listener = bind_with_fallback(PREFERRED_PORT).await?;
    let port = listener.local_addr()?.port();
    let stop = CancellationToken::new();
    let router: Arc<dyn endpoint::Router> = sup.clone();
    let key = api_key.clone();
    let serve_stop = stop.clone();
    (w.spawn)(
        async move {
            tokio::select! {
                served = endpoint::serve(listener, key, router, w.dev_origin) => {
                    if let Err(e) = served {
                        log::error!("local endpoint: {e:#}");
                    }
                }
                () = serve_stop.cancelled() => {}
            }
        }
        .boxed(),
    );
    (w.spawn)(on_change(sup.clone(), stop.clone()).boxed());
    (w.spawn)(
        every(SAMPLE_EVERY, sup.clone(), stop.clone(), |sup| {
            async move {
                sup.sample_power().await;
                sup.publish();
            }
            .boxed()
        })
        .boxed(),
    );
    (w.spawn)(
        every(HEARTBEAT, sup.clone(), stop.clone(), |sup| {
            async move { sup.heartbeat() }.boxed()
        })
        .boxed(),
    );
    (w.spawn)(
        every(USAGE_FLUSH, sup.clone(), stop.clone(), |sup| {
            async move {
                if let Err(e) = lock(&sup.usage).flush() {
                    log::warn!("usage book: {e}");
                }
            }
            .boxed()
        })
        .boxed(),
    );
    (w.spawn)(
        every(STATUS_POLL, sup.clone(), stop.clone(), |sup| {
            async move { sup.poll_peers().await }.boxed()
        })
        .boxed(),
    );
    Ok(Arc::new(Runtime {
        sup,
        info: EndpointInfo {
            url: format!("http://127.0.0.1:{port}/v1"),
            api_key,
        },
        stop,
    }))
}

/// Runs `tick` every `period` (the first after one period) until `stop`.
async fn every<D: Deps>(
    period: Duration,
    sup: Arc<Supervisor<D>>,
    stop: CancellationToken,
    tick: fn(Arc<Supervisor<D>>) -> BoxFuture<'static, ()>,
) {
    let mut interval = tokio::time::interval_at(Instant::now() + period, period);
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            () = stop.cancelled() => return,
            _ = interval.tick() => tick(sup.clone()).await,
        }
    }
}

/// Recomputes the status after process events and download steps, and reconciles again after a
/// download finished.
async fn on_change<D: Deps>(sup: Arc<Supervisor<D>>, stop: CancellationToken) {
    loop {
        tokio::select! {
            () = stop.cancelled() => return,
            () = sup.kick.notified() => {
                if sup.stale.load(Ordering::Relaxed) {
                    sup.reconcile().await;
                }
            }
            () = sup.changed.notified() => {
                tokio::time::sleep(EVENT_SETTLE).await;
                sup.publish();
            }
        }
    }
}

/// Installs the CUDA engine pack in the background when the bundled engine sees an NVIDIA card on
/// x64 Windows or Linux; the app uses it from its next start. On failure the bundled engine stays.
async fn fetch_cuda_pack(
    engine: Engine,
    data_dir: PathBuf,
    sup: Weak<Supervisor<AppDeps>>,
    stop: CancellationToken,
) {
    let Ok(devices) = engine.devices().await else {
        return;
    };
    if !wants_cuda_pack(&devices, TARGET, Engine::cuda_pack(&data_dir).is_some()) {
        return;
    }
    let client = reqwest::Client::new();
    let on_progress = move |done, total| {
        if let Some(sup) = sup.upgrade() {
            sup.on_progress(CUDA_PROGRESS_ID, done, total);
        }
    };
    match ensure_cuda_pack(&data_dir, &client, stop, on_progress).await {
        Ok(()) => log::info!("CUDA engine pack installed; it runs from the next start"),
        Err(e) => log::warn!("CUDA engine pack: {e:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use iroh::SecretKey;

    use crate::runtime::catalogue;
    use crate::runtime::endpoint::Router as _;
    use crate::runtime::transport::Allowlist;
    use crate::runtime::types::{
        HeadRef, Layout, ModelConfig, NetworkMode, Peer, RunWhen,
        reasons::{ON_BATTERY, UNKNOWN_MODEL},
    };

    const ME: &str = "machine-me";
    const QWEN: &str = "qwen3-8b-q4km";
    const GPT: &str = "gpt-oss-20b-mxfp4";
    const LOOM_A: &str = "LM-AAAA-AAAA";
    const LOOM_B: &str = "LM-BBBB-BBBB";
    /// 2026-10-30T00:00:00Z.
    const NOW_SECS: u64 = 1_793_318_400;

    fn node(seed: u8) -> EndpointId {
        SecretKey::from_bytes(&[seed; 32]).public()
    }

    #[derive(Debug, Clone, PartialEq)]
    enum Call {
        /// `admitted`: whether the allowlist admitted each probe node at that moment.
        Apply {
            loom: String,
            gate: Gate,
            ready: bool,
            admitted: Vec<bool>,
        },
        Stop {
            loom: String,
            admitted: Vec<bool>,
        },
    }

    #[derive(Default)]
    struct Record {
        calls: Vec<Call>,
        runners: usize,
        downloads: Vec<String>,
        deletes: Vec<String>,
        /// How many `Deps::clear_engine_cache` calls succeeded.
        engine_clears: usize,
        /// Makes `Deps::clear_engine_cache` fail.
        fail_engine_clear: bool,
        /// Per `revalidate`, whether the allowlist admitted each probe node at that moment.
        revalidated: Vec<Vec<bool>>,
        modes: Vec<(bool, bool)>,
        events: Vec<(&'static str, Value)>,
        /// Per `open_http`, its mode and loom.
        polled: Vec<(Mode, String)>,
        /// Per `Deps::loom_stopped`, its loom, and how many runners had been made by then.
        stopped: Vec<String>,
        runners_when_stopped: Vec<usize>,
    }

    type Shared = Arc<Mutex<Record>>;

    fn record(r: &Shared) -> MutexGuard<'_, Record> {
        r.lock().unwrap()
    }

    /// How many runner stops were recorded.
    fn stops(r: &Record) -> usize {
        r.calls
            .iter()
            .filter(|c| matches!(c, Call::Stop { .. }))
            .count()
    }

    /// Whether the allowlist admits each of `probes`, for either mode.
    fn admitted(allow: &SharedAllowlist, probes: &[EndpointId]) -> Vec<bool> {
        let allow = allow.read().unwrap();
        probes
            .iter()
            .map(|n| allow.admits_node(Mode::Lan, n) || allow.admits_node(Mode::Internet, n))
            .collect()
    }

    struct FakeRunner {
        loom_id: String,
        record: Shared,
        allow: SharedAllowlist,
        probes: Vec<EndpointId>,
        status: RunnerStatus,
        meter: Arc<LoadMeter>,
        /// Serves while the model isn't ready (a split worker serving its layers).
        serve_unready: bool,
    }

    impl LoomRunner for FakeRunner {
        fn apply<'a>(
            &'a mut self,
            loom: &'a RuntimeLoom,
            _model: &'a CatalogueModel,
            gate: &'a Gate,
            model_ready: bool,
        ) -> BoxFuture<'a, ()> {
            record(&self.record).calls.push(Call::Apply {
                loom: loom.loom_id.clone(),
                gate: *gate,
                ready: model_ready,
                admitted: admitted(&self.allow, &self.probes),
            });
            self.status = match (gate, model_ready) {
                (Gate::Pause { .. }, _) => (LoomState::Paused, None, false, None),
                (Gate::Run, false) if self.serve_unready => (LoomState::Serving, None, false, None),
                (Gate::Run, false) => (LoomState::Idle, None, false, None),
                (Gate::Run, true) => (LoomState::Serving, None, false, None),
            };
            async {}.boxed()
        }

        fn stop(&mut self) -> BoxFuture<'_, ()> {
            record(&self.record).calls.push(Call::Stop {
                loom: self.loom_id.clone(),
                admitted: admitted(&self.allow, &self.probes),
            });
            self.status = (LoomState::Idle, None, false, None);
            async {}.boxed()
        }

        fn status(&self) -> RunnerStatus {
            self.status.clone()
        }

        fn own(&self) -> Option<OwnServing> {
            None
        }

        fn meter(&self) -> Arc<LoadMeter> {
            self.meter.clone()
        }

        fn peer_loads(&self) -> Option<&Mutex<PeerLoads>> {
            None
        }

        fn on_rpc_stream(
            &self,
            _hello: Hello,
            _s: BiStream,
        ) -> BoxFuture<'static, Result<(), String>> {
            async { Err("fake".to_owned()) }.boxed()
        }
    }

    /// Model files are `<dir>/<id>.gguf`; a download never finishes until it is cancelled.
    struct FakeDeps {
        dir: PathBuf,
        record: Shared,
        allow: SharedAllowlist,
        probes: Vec<EndpointId>,
        power: PowerState,
        /// Its runners serve while the model isn't ready.
        serve_unready: bool,
        limit_tenths: Arc<AtomicU64>,
    }

    impl FakeDeps {
        fn file(&self, model_id: &str) -> PathBuf {
            self.dir.join(format!("{model_id}.gguf"))
        }
    }

    impl Deps for FakeDeps {
        fn model_ready(&self, model: &CatalogueModel) -> bool {
            self.file(&model.id).is_file()
        }

        fn download(
            &self,
            model: &CatalogueModel,
            cancel: CancellationToken,
            _on_progress: OnProgress,
        ) -> BoxFuture<'static, Result<(), DownloadError>> {
            record(&self.record).downloads.push(model.id.clone());
            async move {
                cancel.cancelled().await;
                Err(DownloadError::Cancelled)
            }
            .boxed()
        }

        fn delete_model(&self, model_id: &str) -> io::Result<u64> {
            record(&self.record).deletes.push(model_id.to_owned());
            match std::fs::remove_file(self.file(model_id)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(0),
            }
        }

        fn clear_engine_cache(&self) -> io::Result<u64> {
            let mut r = record(&self.record);
            if r.fail_engine_clear {
                return Err(io::Error::other("fake"));
            }
            r.engine_clears += 1;
            Ok(0)
        }

        fn runner<'a>(
            &'a self,
            loom: &'a RuntimeLoom,
            _on_event: OnEvent,
        ) -> BoxFuture<'a, Box<dyn LoomRunner>> {
            record(&self.record).runners += 1;
            let runner = FakeRunner {
                loom_id: loom.loom_id.clone(),
                record: self.record.clone(),
                allow: self.allow.clone(),
                probes: self.probes.clone(),
                status: (LoomState::Idle, None, false, None),
                meter: Arc::new(LoadMeter::new()),
                serve_unready: self.serve_unready,
            };
            async move { Box::new(runner) as Box<dyn LoomRunner> }.boxed()
        }

        fn loom_stopped(&self, loom_id: &str) {
            let mut r = record(&self.record);
            r.stopped.push(loom_id.to_owned());
            let runners = r.runners;
            r.runners_when_stopped.push(runners);
        }

        fn local_key(&self, _port: u16) -> Option<String> {
            None
        }

        fn revalidate(&self) {
            let admitted = admitted(&self.allow, &self.probes);
            record(&self.record).revalidated.push(admitted);
        }

        fn set_modes(&self, lan: bool, internet: bool) -> BoxFuture<'_, anyhow::Result<()>> {
            record(&self.record).modes.push((lan, internet));
            async { Ok(()) }.boxed()
        }

        fn internet_addr(&self) -> Option<String> {
            None
        }

        fn open_http<'a>(
            &'a self,
            mode: Mode,
            _peer: &'a PeerAddr,
            hello: Hello,
        ) -> BoxFuture<'a, Result<BiStream, OpenError>> {
            record(&self.record).polled.push((mode, hello.loom_id));
            async { Err(OpenError::Connect("fake".into())) }.boxed()
        }

        fn now(&self) -> SystemTime {
            SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(NOW_SECS)
        }

        fn power(&self) -> PowerState {
            self.power
        }

        fn memory_limit_gb(&self) -> f64 {
            self.limit_tenths.load(Ordering::Relaxed) as f64 / 10.0
        }

        fn emit(&self, event: &'static str, payload: Value) {
            record(&self.record).events.push((event, payload));
        }
    }

    struct Fixture {
        sup: Arc<Supervisor<FakeDeps>>,
        record: Shared,
        models: PathBuf,
        limit_tenths: Arc<AtomicU64>,
        _dir: tempfile::TempDir,
    }

    impl Fixture {
        fn set_limit(&self, gb: f64) {
            self.limit_tenths.store(gate::tenths(gb), Ordering::Relaxed);
        }
    }

    /// `ready` models are on disk; `probes` are the nodes `Call` reports admission for.
    fn fixture(ready: &[&str], probes: Vec<EndpointId>, power: PowerState) -> Fixture {
        fixture_with(ready, probes, power, false)
    }

    /// `fixture`, with runners that serve while the model isn't ready when `serve_unready`.
    fn fixture_with(
        ready: &[&str],
        probes: Vec<EndpointId>,
        power: PowerState,
        serve_unready: bool,
    ) -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let models = dir.path().join("models");
        std::fs::create_dir_all(&models).unwrap();
        for id in ready {
            std::fs::write(models.join(format!("{id}.gguf")), b"gguf").unwrap();
        }
        let record = Shared::default();
        let allow: SharedAllowlist = Arc::new(RwLock::new(Allowlist::default()));
        // Above any looms' total here, until a test sets its own.
        let limit_tenths = Arc::new(AtomicU64::new(gate::tenths(1000.0)));
        let deps = FakeDeps {
            dir: models.clone(),
            record: record.clone(),
            allow: allow.clone(),
            probes,
            power,
            serve_unready,
            limit_tenths: limit_tenths.clone(),
        };
        let sup = Supervisor::new(
            deps,
            ME.into(),
            catalogue::catalogue().to_vec(),
            allow,
            dir.path().join("usage.json"),
        );
        Fixture {
            sup,
            record,
            models,
            limit_tenths,
            _dir: dir,
        }
    }

    fn peer(seed: u8) -> Peer {
        Peer {
            uid: format!("uid-{seed}"),
            machine_id: format!("machine-{seed}"),
            node_id: node(seed).to_string(),
            node_addr: None,
            given_memory_gb: Some(16.0),
            online: true,
            ready: true,
        }
    }

    fn loom(
        id: &str,
        network: NetworkMode,
        layout: Layout,
        model_id: &str,
        peers: Vec<Peer>,
    ) -> RuntimeLoom {
        RuntimeLoom {
            loom_id: id.into(),
            network,
            layout,
            model_id: model_id.into(),
            config: ModelConfig {
                memory_gb: 16.0,
                gpu_cap_pct: 80,
                run_when: RunWhen::Always,
                paused: false,
            },
            peers,
            head: None,
        }
    }

    fn paused(mut loom: RuntimeLoom) -> RuntimeLoom {
        loom.config.paused = true;
        loom
    }

    fn states(sup: &Supervisor<FakeDeps>) -> Vec<(LoomState, Option<String>)> {
        sup.status()
            .looms
            .into_iter()
            .map(|l| (l.state, l.error))
            .collect()
    }

    fn status_events(r: &Shared) -> Vec<Value> {
        record(r)
            .events
            .iter()
            .filter(|(event, _)| *event == STATUS_EVENT)
            .map(|(_, payload)| payload.clone())
            .collect()
    }

    /// Lets the spawned download tasks run.
    async fn settle() {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    }

    fn file_exists(dir: &Path, model_id: &str) -> bool {
        dir.join(format!("{model_id}.gguf")).is_file()
    }

    const WAITING: Gate = Gate::Pause {
        reason: Some(WAITS_FOR_ROOM),
    };

    fn applies(r: &Shared) -> usize {
        record(r)
            .calls
            .iter()
            .filter(|c| matches!(c, Call::Apply { .. }))
            .count()
    }

    #[test]
    fn admit_counts_a_copy_at_model_memory() {
        let f = fixture(&[GPT], vec![], PowerState::default());
        // The model's 13.6 GB, not the config's 16.
        let copy = [loom(
            LOOM_A,
            NetworkMode::Internet,
            Layout::Copies,
            GPT,
            vec![],
        )];
        let power = PowerState::default();

        f.set_limit(14.0);
        assert_eq!(f.sup.plan_gates(&copy, &power)[LOOM_A], Gate::Run);
        f.set_limit(13.5);
        assert_eq!(f.sup.plan_gates(&copy, &power)[LOOM_A], WAITING);
    }

    #[test]
    fn admit_counts_a_split_at_its_amount() {
        let f = fixture(&[GPT], vec![], PowerState::default());
        // The config's 16 GB, not the model's 13.6.
        let split = [loom(LOOM_A, NetworkMode::Lan, Layout::Split, GPT, vec![])];
        let power = PowerState::default();

        f.set_limit(16.0);
        assert_eq!(f.sup.plan_gates(&split, &power)[LOOM_A], Gate::Run);
        f.set_limit(15.9);
        assert_eq!(f.sup.plan_gates(&split, &power)[LOOM_A], WAITING);
    }

    #[test]
    fn an_unknown_model_takes_no_room() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.set_limit(16.0);
        let looms = [
            loom(
                LOOM_A,
                NetworkMode::Lan,
                Layout::Split,
                "no-such-model",
                vec![],
            ),
            loom(LOOM_B, NetworkMode::Lan, Layout::Split, QWEN, vec![]),
        ];

        let gates = f.sup.plan_gates(&looms, &PowerState::default());
        assert_eq!(gates[LOOM_B], Gate::Run);
    }

    #[test]
    fn a_gated_off_loom_keeps_its_reason_and_takes_no_room() {
        let f = fixture(&[QWEN, GPT], vec![], PowerState::default());
        f.set_limit(16.0);
        let mut on_battery = loom(LOOM_A, NetworkMode::Lan, Layout::Split, QWEN, vec![]);
        on_battery.config.run_when = RunWhen::PluggedIn;
        let looms = [
            on_battery,
            paused(loom(LOOM_B, NetworkMode::Lan, Layout::Split, QWEN, vec![])),
            loom("LM-CCCC-CCCC", NetworkMode::Lan, Layout::Split, GPT, vec![]),
        ];
        let power = PowerState {
            on_battery: Some(true),
            idle_secs: None,
        };

        let gates = f.sup.plan_gates(&looms, &power);
        assert_eq!(
            gates[LOOM_A],
            Gate::Pause {
                reason: Some(ON_BATTERY)
            }
        );
        assert_eq!(gates[LOOM_B], Gate::Pause { reason: None });
        assert_eq!(gates["LM-CCCC-CCCC"], Gate::Run);
    }

    #[tokio::test]
    async fn loom_past_the_limit_waits_then_starts_when_one_pauses() {
        let f = fixture(&[QWEN, GPT], vec![], PowerState::default());
        f.set_limit(20.0);
        let a = loom(LOOM_A, NetworkMode::Lan, Layout::Split, QWEN, vec![]);
        let b = loom(LOOM_B, NetworkMode::Lan, Layout::Split, GPT, vec![]);
        let waits = (LoomState::Paused, Some(WAITS_FOR_ROOM.to_owned()));

        f.sup.sync(vec![a.clone(), b.clone()]).await;
        assert_eq!(states(&f.sup), [(LoomState::Serving, None), waits.clone()]);
        assert!(record(&f.record).calls.contains(&Call::Apply {
            loom: LOOM_B.into(),
            gate: WAITING,
            ready: true,
            admitted: vec![],
        }));

        f.sup.sync(vec![paused(a.clone()), b.clone()]).await;
        assert_eq!(
            states(&f.sup),
            [(LoomState::Paused, None), (LoomState::Serving, None)]
        );

        // Resumed, it waits: the loom running now keeps its place.
        f.sup.sync(vec![a, b]).await;
        assert_eq!(states(&f.sup), [waits, (LoomState::Serving, None)]);
    }

    #[tokio::test]
    async fn a_waiting_loom_downloads_nothing_until_it_fits() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.set_limit(20.0);
        let a = loom(LOOM_A, NetworkMode::Lan, Layout::Split, QWEN, vec![]);
        let b = loom(LOOM_B, NetworkMode::Lan, Layout::Split, GPT, vec![]);

        f.sup.sync(vec![a.clone(), b.clone()]).await;
        settle().await;
        assert!(record(&f.record).downloads.is_empty());

        f.sup.sync(vec![paused(a), b]).await;
        settle().await;
        assert_eq!(record(&f.record).downloads, [GPT]);
        assert_eq!(
            states(&f.sup),
            [(LoomState::Paused, None), (LoomState::Downloading, None)]
        );
    }

    #[tokio::test]
    async fn a_loom_that_left_frees_its_room() {
        let f = fixture(&[QWEN, GPT], vec![], PowerState::default());
        f.set_limit(20.0);
        let a = loom(LOOM_A, NetworkMode::Lan, Layout::Split, QWEN, vec![]);
        let b = loom(LOOM_B, NetworkMode::Lan, Layout::Split, GPT, vec![]);

        f.sup.sync(vec![a, b.clone()]).await;
        f.sup.sync(vec![b]).await;
        assert_eq!(states(&f.sup), [(LoomState::Serving, None)]);
    }

    #[tokio::test]
    async fn a_waiting_loom_doesnt_reconcile_every_sample() {
        let f = fixture(&[QWEN, GPT], vec![], PowerState::default());
        f.set_limit(20.0);
        f.sup
            .sync(vec![
                loom(LOOM_A, NetworkMode::Lan, Layout::Split, QWEN, vec![]),
                loom(LOOM_B, NetworkMode::Lan, Layout::Split, GPT, vec![]),
            ])
            .await;
        let before = applies(&f.record);

        f.sup.sample_power().await;
        f.sup.sample_power().await;

        assert_eq!(applies(&f.record), before, "no extra Apply");
    }

    #[tokio::test]
    async fn a_new_limit_takes_effect_at_the_next_sample() {
        let f = fixture(&[QWEN, GPT], vec![], PowerState::default());
        f.set_limit(20.0);
        f.sup
            .sync(vec![
                loom(LOOM_A, NetworkMode::Lan, Layout::Split, QWEN, vec![]),
                loom(LOOM_B, NetworkMode::Lan, Layout::Split, GPT, vec![]),
            ])
            .await;

        f.set_limit(40.0);
        f.sup.sample_power().await;
        assert_eq!(
            states(&f.sup),
            [(LoomState::Serving, None), (LoomState::Serving, None)]
        );

        f.set_limit(20.0);
        f.sup.sample_power().await;
        assert_eq!(
            states(&f.sup),
            [
                (LoomState::Serving, None),
                (LoomState::Paused, Some(WAITS_FOR_ROOM.to_owned()))
            ]
        );
    }

    #[tokio::test]
    async fn a_changed_limit_reconciles_at_once() {
        let f = fixture(&[QWEN, GPT], vec![], PowerState::default());
        f.set_limit(20.0);
        f.sup
            .sync(vec![
                loom(LOOM_A, NetworkMode::Lan, Layout::Split, QWEN, vec![]),
                loom(LOOM_B, NetworkMode::Lan, Layout::Split, GPT, vec![]),
            ])
            .await;
        let stop = CancellationToken::new();
        tokio::spawn(on_change(f.sup.clone(), stop.clone()));

        f.set_limit(40.0);
        f.sup.limit_changed();
        // No sample runs here: only the kick can reconcile.
        for _ in 0..200 {
            settle().await;
            if states(&f.sup) == [(LoomState::Serving, None), (LoomState::Serving, None)] {
                break;
            }
        }
        stop.cancel();
        assert_eq!(
            states(&f.sup),
            [(LoomState::Serving, None), (LoomState::Serving, None)]
        );
    }

    #[test]
    fn the_seed_limit_is_never_zero() {
        assert!(seed_limit_tenths() > 0);
    }

    /// An engine whose `llama-server` lists one 8 GiB card, and whose files aren't real otherwise.
    #[cfg(unix)]
    fn listing_engine(dir: &Path) -> Engine {
        use std::os::unix::fs::PermissionsExt;

        let server = dir.join("llama-server");
        std::fs::write(
            &server,
            "#!/bin/sh\n\
             echo 'Available devices:'\n\
             echo '  Vulkan0: Fake (8192 MiB, 8000 MiB free)'\n",
        )
        .unwrap();
        std::fs::set_permissions(&server, std::fs::Permissions::from_mode(0o755)).unwrap();
        Engine {
            server,
            rpc: dir.join("rpc-server"),
            lib_dir: dir.to_owned(),
            backend: "vulkan".into(),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn limit_follows_the_engine_list() {
        let dir = tempfile::tempdir().unwrap();
        let engine = listing_engine(dir.path());

        // The seed a 16 GB CPU PC starts with.
        let limit = AtomicU64::new(96);
        assert!(set_limit_from_engine(&engine, 16.0, false, &limit).await);
        assert_eq!(limit.load(Ordering::Relaxed), 80);
        // The same value again isn't a change, so nothing reconciles for it.
        assert!(!set_limit_from_engine(&engine, 16.0, false, &limit).await);
        assert_eq!(limit.load(Ordering::Relaxed), 80);

        let missing = Engine {
            server: dir.path().join("no-such-server"),
            ..engine
        };
        let limit = AtomicU64::new(96);
        assert!(!set_limit_from_engine(&missing, 16.0, false, &limit).await);
        assert_eq!(
            limit.load(Ordering::Relaxed),
            96,
            "a failed list leaves the seed"
        );
    }

    #[tokio::test]
    async fn sync_is_idempotent() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        let looms = vec![loom(
            LOOM_A,
            NetworkMode::Internet,
            Layout::Copies,
            QWEN,
            vec![peer(1)],
        )];
        f.sup.sync(looms.clone()).await;
        let first = f.sup.status();
        f.sup.sync(looms).await;
        settle().await;

        assert_eq!(f.sup.status(), first);
        assert_eq!(first.looms.len(), 1);
        assert_eq!(first.looms[0].state, LoomState::Serving);
        let r = record(&f.record);
        assert_eq!(r.runners, 1, "the runner is kept");
        assert!(r.calls.iter().all(|c| matches!(c, Call::Apply { .. })));
        assert!(r.downloads.is_empty());
        assert_eq!(r.modes.last(), Some(&(false, true)));
    }

    #[tokio::test]
    async fn empty_sync_stops_without_drain_and_deletes_nothing() {
        let f = fixture(&[QWEN, GPT], vec![], PowerState::default());
        f.sup
            .sync(vec![
                loom(
                    LOOM_A,
                    NetworkMode::Internet,
                    Layout::Copies,
                    QWEN,
                    vec![peer(1)],
                ),
                loom(LOOM_B, NetworkMode::Lan, Layout::Split, GPT, vec![peer(2)]),
            ])
            .await;
        f.sup.sync(vec![]).await;

        let r = record(&f.record);
        for id in [LOOM_A, LOOM_B] {
            assert!(
                r.calls
                    .iter()
                    .any(|c| matches!(c, Call::Stop { loom, .. } if loom == id)),
                "{id} got stop()"
            );
        }
        assert!(
            !r.calls.iter().any(|c| matches!(
                c,
                Call::Apply {
                    gate: Gate::Pause { .. },
                    ..
                }
            )),
            "no runner was paused (a pause drains)"
        );
        assert!(r.deletes.is_empty());
        assert_eq!(r.modes.last(), Some(&(false, false)));
        drop(r);
        assert!(file_exists(&f.models, QWEN));
        assert!(file_exists(&f.models, GPT));
        assert!(f.sup.status().looms.is_empty());
    }

    #[tokio::test]
    async fn paused_config_reports_paused_and_stops_processes() {
        let power = PowerState {
            on_battery: Some(true),
            idle_secs: None,
        };
        let f = fixture(&[QWEN], vec![], power);
        // As `wire` does before the first sync.
        f.sup.sample_power().await;
        let mut on_battery = loom(LOOM_B, NetworkMode::Internet, Layout::Copies, QWEN, vec![]);
        on_battery.config.run_when = RunWhen::PluggedIn;
        f.sup
            .sync(vec![
                paused(loom(LOOM_A, NetworkMode::Lan, Layout::Split, QWEN, vec![])),
                on_battery,
            ])
            .await;

        assert_eq!(
            states(&f.sup),
            [
                (LoomState::Paused, None),
                (LoomState::Paused, Some(ON_BATTERY.to_owned())),
            ]
        );
        let r = record(&f.record);
        assert!(r.calls.contains(&Call::Apply {
            loom: LOOM_A.into(),
            gate: Gate::Pause { reason: None },
            ready: true,
            admitted: vec![],
        }));
        assert!(r.calls.contains(&Call::Apply {
            loom: LOOM_B.into(),
            gate: Gate::Pause {
                reason: Some(ON_BATTERY)
            },
            ready: true,
            admitted: vec![],
        }));
    }

    #[tokio::test]
    async fn missing_model_starts_download_and_reports_downloading() {
        let f = fixture(&[], vec![], PowerState::default());
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;
        settle().await;

        assert_eq!(states(&f.sup), [(LoomState::Downloading, None)]);
        let r = record(&f.record);
        assert_eq!(r.downloads, [QWEN]);
        assert!(r.calls.contains(&Call::Apply {
            loom: LOOM_A.into(),
            gate: Gate::Run,
            ready: false,
            admitted: vec![],
        }));
    }

    #[tokio::test]
    async fn two_looms_same_model_download_once() {
        let f = fixture(&[], vec![], PowerState::default());
        let looms = vec![
            loom(LOOM_A, NetworkMode::Internet, Layout::Copies, QWEN, vec![]),
            loom(LOOM_B, NetworkMode::Lan, Layout::Split, QWEN, vec![]),
        ];
        f.sup.sync(looms.clone()).await;
        settle().await;
        f.sup.sync(looms).await;
        settle().await;

        assert_eq!(record(&f.record).downloads, [QWEN]);
        assert_eq!(
            states(&f.sup),
            [
                (LoomState::Downloading, None),
                (LoomState::Downloading, None)
            ]
        );
    }

    #[tokio::test]
    async fn unknown_model_reports_error() {
        let f = fixture(&[], vec![], PowerState::default());
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                "no-such-model",
                vec![],
            )])
            .await;
        settle().await;

        assert_eq!(
            states(&f.sup),
            [(LoomState::Error, Some(UNKNOWN_MODEL.to_owned()))]
        );
        let r = record(&f.record);
        assert_eq!(r.runners, 0);
        assert!(r.downloads.is_empty());
    }

    #[tokio::test]
    async fn model_delete_refuses_while_in_use() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;

        let err = f.sup.delete_model(QWEN).await.unwrap_err();
        assert_eq!(err.code, "model/in-use");
        assert_eq!(err.message, "In use by a loom");
        assert!(file_exists(&f.models, QWEN));
        assert!(record(&f.record).deletes.is_empty());

        f.sup.sync(vec![]).await;
        f.sup.delete_model(QWEN).await.unwrap();
        assert_eq!(record(&f.record).deletes, [QWEN]);
        assert!(!file_exists(&f.models, QWEN));
    }

    #[tokio::test]
    async fn a_new_loom_reuses_the_model_the_last_one_left() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;
        f.sup.sync(vec![]).await;
        f.sup
            .sync(vec![loom(
                LOOM_B,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;
        settle().await;

        assert_eq!(f.sup.status().looms[0].state, LoomState::Serving);
        assert!(file_exists(&f.models, QWEN));
        let r = record(&f.record);
        assert!(r.downloads.is_empty());
        assert!(r.deletes.is_empty());
    }

    #[tokio::test]
    async fn a_deleted_model_downloads_again_for_the_next_loom() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.sup.delete_model(QWEN).await.unwrap();
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;
        settle().await;

        assert_eq!(states(&f.sup), [(LoomState::Downloading, None)]);
        assert_eq!(record(&f.record).downloads, [QWEN]);
    }

    #[tokio::test]
    async fn deleting_a_partial_after_leaving_mid_download() {
        let f = fixture(&[], vec![], PowerState::default());
        let looms = vec![loom(
            LOOM_A,
            NetworkMode::Internet,
            Layout::Copies,
            QWEN,
            vec![],
        )];
        f.sup.sync(looms.clone()).await;
        settle().await;
        f.sup.sync(vec![]).await;
        f.sup.delete_model(QWEN).await.unwrap();
        assert_eq!(record(&f.record).deletes, [QWEN]);

        f.sup.sync(looms).await;
        settle().await;
        assert_eq!(record(&f.record).downloads, [QWEN, QWEN]);
    }

    #[tokio::test]
    async fn deleting_a_model_clears_the_engine_cache_when_no_split_loom_is_synced() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.sup.delete_model(QWEN).await.unwrap();
        assert_eq!(record(&f.record).engine_clears, 1);
    }

    #[tokio::test]
    async fn deleting_a_model_keeps_the_engine_cache_while_a_split_loom_is_synced() {
        // A lan loom whose layout field is Copies, and a split internet loom: only is_split() covers both.
        for (network, layout) in [
            (NetworkMode::Lan, Layout::Copies),
            (NetworkMode::Internet, Layout::Split),
        ] {
            let f = fixture(&[QWEN, "old-model-7b"], vec![], PowerState::default());
            f.sup
                .sync(vec![loom(LOOM_A, network, layout, QWEN, vec![])])
                .await;
            f.sup.delete_model("old-model-7b").await.unwrap();
            assert_eq!(record(&f.record).deletes, ["old-model-7b"]);
            assert_eq!(record(&f.record).engine_clears, 0);
        }
    }

    #[tokio::test]
    async fn a_model_delete_succeeds_when_the_cache_cant_be_cleared() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        record(&f.record).fail_engine_clear = true;
        f.sup.delete_model(QWEN).await.unwrap();
        assert_eq!(record(&f.record).deletes, [QWEN]);
    }

    #[tokio::test]
    async fn model_delete_takes_a_model_outside_the_catalogue() {
        let f = fixture(&["old-model-7b"], vec![], PowerState::default());
        f.sup.delete_model("old-model-7b").await.unwrap();
        assert_eq!(record(&f.record).deletes, ["old-model-7b"]);
        assert!(!file_exists(&f.models, "old-model-7b"));
    }

    #[tokio::test]
    async fn allowlist_updated_before_runners() {
        let f = fixture(&[QWEN], vec![node(1), node(2)], PowerState::default());
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Lan,
                Layout::Split,
                QWEN,
                vec![peer(1)],
            )])
            .await;
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Lan,
                Layout::Split,
                QWEN,
                vec![peer(2)],
            )])
            .await;
        f.sup.sync(vec![]).await;

        let applied = |admitted: Vec<bool>| Call::Apply {
            loom: LOOM_A.into(),
            gate: Gate::Run,
            ready: true,
            admitted,
        };
        assert_eq!(
            record(&f.record).calls,
            [
                applied(vec![true, false]),
                applied(vec![false, true]),
                Call::Stop {
                    loom: LOOM_A.into(),
                    admitted: vec![false, false],
                },
            ],
            "each runner call saw the allowlist of its own sync"
        );
        assert_eq!(
            record(&f.record).revalidated,
            [vec![true, false], vec![false, true], vec![false, false]],
            "what is open meets each new allowlist"
        );
    }

    #[tokio::test]
    async fn status_event_emitted_on_change_only() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        let looms = vec![loom(
            LOOM_A,
            NetworkMode::Internet,
            Layout::Copies,
            QWEN,
            vec![],
        )];
        f.sup.sync(looms.clone()).await;
        assert_eq!(status_events(&f.record).len(), 1);

        f.sup.sync(looms.clone()).await;
        f.sup.publish();
        assert_eq!(status_events(&f.record).len(), 1, "nothing changed");

        f.sup.sync(vec![paused(looms[0].clone())]).await;
        let events = status_events(&f.record);
        assert_eq!(events.len(), 2);
        assert_eq!(events[1]["looms"][0]["state"], "paused");
        assert_eq!(events[1]["looms"][0]["loomId"], LOOM_A);
        assert!(events[1]["nodeAddr"].is_null());
    }

    #[test]
    fn peer_http_opts_queue_for_split_and_lan() {
        use Layout::{Copies, Split};
        use NetworkMode::{Internet, Lan};
        assert!(
            !peer_http_opts(&loom(LOOM_A, Lan, Split, QWEN, vec![]), Mode::Lan).refuse_when_busy
        );
        assert!(
            peer_http_opts(
                &loom(LOOM_A, Internet, Copies, QWEN, vec![]),
                Mode::Internet
            )
            .refuse_when_busy
        );
        assert!(
            !peer_http_opts(&loom(LOOM_A, Internet, Split, QWEN, vec![]), Mode::Internet)
                .refuse_when_busy
        );
    }

    #[tokio::test]
    async fn targets_route_split_internet_loom_to_its_head() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        let mut split = loom(
            LOOM_A,
            NetworkMode::Internet,
            Layout::Split,
            QWEN,
            vec![peer(1)],
        );
        split.head = Some(HeadRef {
            machine_id: "machine-1".into(),
        });
        f.sup.sync(vec![split.clone()]).await;
        assert_eq!(
            f.sup.targets(LOOM_A),
            vec![Target::Peer(
                Mode::Internet,
                PeerAddr::from_peer(&peer(1)).unwrap()
            )]
        );

        split.head = Some(HeadRef {
            machine_id: ME.into(),
        });
        f.sup.sync(vec![split]).await;
        assert_eq!(f.sup.targets(LOOM_A), vec![]);
    }

    #[tokio::test]
    async fn poll_peers_skips_split_looms() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.sup
            .sync(vec![
                loom(
                    LOOM_A,
                    NetworkMode::Internet,
                    Layout::Copies,
                    QWEN,
                    vec![peer(1)],
                ),
                loom(
                    LOOM_B,
                    NetworkMode::Internet,
                    Layout::Split,
                    QWEN,
                    vec![peer(2)],
                ),
            ])
            .await;
        f.sup.poll_peers().await;

        assert_eq!(
            record(&f.record).polled,
            vec![(Mode::Internet, LOOM_A.to_owned())],
            "the copies loom only"
        );
    }

    #[tokio::test]
    async fn entry_is_recreated_when_layout_changes() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Split,
                QWEN,
                vec![],
            )])
            .await;

        let r = record(&f.record);
        assert_eq!(r.runners, 2);
        assert_eq!(stops(&r), 1);
    }

    #[tokio::test]
    async fn split_worker_serving_while_its_copy_downloads() {
        let f = fixture_with(&[], vec![], PowerState::default(), true);
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Split,
                QWEN,
                vec![],
            )])
            .await;
        settle().await;
        assert_eq!(states(&f.sup), [(LoomState::Serving, None)]);

        let f = fixture_with(&[], vec![], PowerState::default(), true);
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;
        settle().await;
        assert_eq!(states(&f.sup), [(LoomState::Downloading, None)]);
    }

    #[tokio::test]
    async fn loom_stopped_runs_for_a_left_loom_and_a_layout_change() {
        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;
        f.sup.sync(vec![]).await;
        assert_eq!(record(&f.record).stopped, [LOOM_A]);

        let f = fixture(&[QWEN], vec![], PowerState::default());
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Copies,
                QWEN,
                vec![],
            )])
            .await;
        f.sup
            .sync(vec![loom(
                LOOM_A,
                NetworkMode::Internet,
                Layout::Split,
                QWEN,
                vec![],
            )])
            .await;
        let r = record(&f.record);
        assert_eq!(r.stopped, [LOOM_A]);
        assert_eq!(r.runners_when_stopped, [1], "before the new runner is made");
        assert_eq!(r.runners, 2);
    }
}

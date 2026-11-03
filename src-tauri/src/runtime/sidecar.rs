//! The llama.cpp processes: their arguments and environment, logs, health checks, restarts with
//! backoff, stopping, and the GPU-cap throttle. Every llama.cpp port binds `127.0.0.1` only.

use std::collections::{BTreeSet, VecDeque};
use std::convert::Infallible;
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::engine::Engine;

const LOOPBACK: &str = "127.0.0.1";
/// A log moves to `<name>.log.1` before it would pass this size.
const LOG_LIMIT: u64 = 10 * 1024 * 1024;
/// How much of the log's end `GaveUp` carries.
const LAST_LOG_BYTES: u64 = 4096;
const HEALTH_EVERY: Duration = Duration::from_millis(500);
/// One health probe; the wait for readiness itself has no limit (large models load for minutes).
const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// SIGTERM, then SIGKILL after this long: every stop ends within 6 s.
const STOP_GRACE: Duration = Duration::from_secs(5);
/// After a crash, how long the log readers may take to empty the pipes.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(1);
const THROTTLE_PERIOD: Duration = Duration::from_millis(200);

/// A port that was free on `127.0.0.1` just now.
pub fn free_loopback_port() -> io::Result<u16> {
    Ok(TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?
        .local_addr()?
        .port())
}

/// Binds a port from `free_loopback_port`, for a fake standing in for the process. A process that
/// another test spawns at that moment holds a copy of every open socket until its `exec` closes them
/// (measured on an idle machine: a spawn holds it for about 5 ms, longest 5.1 ms; that isn't a bound),
/// so the listener that found the port can outlive its `drop` and the port reads as in use. The limit
/// outlasts any child of these tests, should one ever keep its copy: `sleep 30`, or the
/// `sh -c 'trap "" TERM; sleep 60'` child, which a passing test kills within about 6 s. The same hold
/// can make an unready port read as ready once, rarely and with no `AddrInUse` text; waiting until
/// `connect` is refused would be the fix if that ever appears.
#[cfg(test)]
pub(crate) fn bind_just_freed(port: u16) -> TcpListener {
    const LIMIT: Duration = Duration::from_secs(35);
    let start = Instant::now();
    loop {
        match TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
            Ok(listener) => return listener,
            Err(e) if e.kind() == io::ErrorKind::AddrInUse && start.elapsed() < LIMIT => {
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(e) => panic!("can't bind 127.0.0.1:{port}: {e}"),
        }
    }
}

/// `-ngl`: every layer on the GPU, or the first N.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ngl {
    All,
    Layers(u32),
}

/// One `llama-server` launch. `rpc` holds the local tunnel ports of the lan workers; `devices` and
/// `tensor_split` are the `-dev` names and `-ts` counts of a split.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LlamaServerArgs {
    pub model: PathBuf,
    pub port: u16,
    pub api_key: String,
    pub ngl: Ngl,
    pub rpc: Vec<u16>,
    pub devices: Vec<String>,
    pub tensor_split: Vec<u32>,
    pub extra: Vec<String>,
}

impl LlamaServerArgs {
    /// The fixed flags first, then `--rpc` (llama.cpp needs it before `-dev` and `-ts`), then `extra`.
    pub fn to_args(&self) -> Vec<String> {
        let ngl = match self.ngl {
            Ngl::All => "all".to_owned(),
            Ngl::Layers(n) => n.to_string(),
        };
        let mut args: Vec<String> = [
            "--host",
            LOOPBACK,
            "--port",
            &self.port.to_string(),
            "-m",
            &self.model.to_string_lossy(),
            "-c",
            "8192",
            "-np",
            "1",
            "--fit",
            "off",
            "--no-webui",
            "--jinja",
            "--api-key",
            &self.api_key,
            "-ngl",
            &ngl,
        ]
        .map(str::to_owned)
        .into();
        if !self.rpc.is_empty() {
            let servers: Vec<String> = self.rpc.iter().map(|p| format!("{LOOPBACK}:{p}")).collect();
            args.extend(["--rpc".to_owned(), servers.join(",")]);
        }
        if !self.devices.is_empty() {
            args.extend(["-dev".to_owned(), self.devices.join(",")]);
        }
        if !self.tensor_split.is_empty() {
            let counts: Vec<String> = self.tensor_split.iter().map(u32::to_string).collect();
            args.extend(["-ts".to_owned(), counts.join(",")]);
        }
        args.extend(self.extra.iter().cloned());
        args
    }
}

/// One `ggml-rpc-server` launch, with its tensor cache (`-c`) and optionally one device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcServerArgs {
    pub port: u16,
    pub device: Option<String>,
}

impl RpcServerArgs {
    pub fn to_args(&self) -> Vec<String> {
        let mut args: Vec<String> = ["-H", LOOPBACK, "-p", &self.port.to_string(), "-c"]
            .map(str::to_owned)
            .into();
        if let Some(device) = &self.device {
            args.extend(["-d".to_owned(), device.clone()]);
        }
        args
    }
}

/// The parent environment as UTF-8 pairs; a variable that isn't valid UTF-8 is left out.
pub(crate) fn inherited_env() -> impl Iterator<Item = (String, String)> {
    std::env::vars_os()
        .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
}

/// Environment names compare case-insensitively on Windows.
fn same_key(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn take_var(env: &mut Vec<(String, String)>, key: &str) -> Option<String> {
    let mut taken = None;
    env.retain(|(k, v)| {
        let keep = !same_key(k, key);
        if !keep && taken.is_none() {
            taken = Some(v.clone());
        }
        keep
    });
    taken
}

fn set_var(env: &mut Vec<(String, String)>, key: &str, value: String) {
    take_var(env, key);
    env.push((key.to_owned(), value));
}

/// `parent` without `LLAMA_ARG_*` (llama.cpp reads any flag from those, `--host` included), and with
/// the engine's libraries on the library path (`LD_LIBRARY_PATH` on Linux, `PATH` on Windows; macOS
/// finds them through `@loader_path`).
pub(crate) fn engine_env(
    engine: &Engine,
    parent: impl Iterator<Item = (String, String)>,
) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = parent
        .filter(|(key, _)| !key.to_ascii_uppercase().starts_with("LLAMA_ARG_"))
        .collect();
    let lib_dir = engine.lib_dir.display().to_string();
    if cfg!(target_os = "linux") {
        set_var(&mut env, "LD_LIBRARY_PATH", lib_dir);
    } else if cfg!(windows) {
        let path = match take_var(&mut env, "PATH") {
            Some(path) if !path.is_empty() => format!("{lib_dir};{path}"),
            _ => lib_dir,
        };
        set_var(&mut env, "PATH", path);
    }
    env
}

/// The environment and working dir of an engine process: `engine_env`, plus `GGML_RPC_NO_RDMA=1` and
/// the RPC tensor cache in `<data>/rpc-cache`. The cwd is the library dir, where ggml looks for its
/// backends after the executable's dir.
pub fn spawn_env(
    engine: &Engine,
    data_dir: &Path,
    parent: impl Iterator<Item = (String, String)>,
) -> (Vec<(String, String)>, PathBuf) {
    let mut env = engine_env(engine, parent);
    set_var(&mut env, "GGML_RPC_NO_RDMA", "1".to_owned());
    set_var(
        &mut env,
        "LLAMA_CACHE",
        data_dir.join("rpc-cache").display().to_string(),
    );
    (env, engine.lib_dir.clone())
}

/// No console window for a child on Windows.
pub(crate) fn no_window(command: &mut Command) {
    #[cfg(windows)]
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    #[cfg(not(windows))]
    let _ = command;
}

/// What to run and how to tell it is ready. The process gets exactly `env`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
    pub health: Health,
    /// The log file's stem.
    pub log_name: String,
}

/// Ready once `GET http://127.0.0.1:<port><path>` returns 200 (`llama-server`), or once a TCP connect
/// succeeds (`ggml-rpc-server`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Health {
    Http { port: u16, path: &'static str },
    Tcp { port: u16 },
}

/// Restarts wait `base`, doubling up to `max`; `give_up_after` exits within `window` give up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackoffPolicy {
    pub base: Duration,
    pub max: Duration,
    pub give_up_after: u32,
    pub window: Duration,
}

impl Default for BackoffPolicy {
    fn default() -> Self {
        Self {
            base: Duration::from_secs(1),
            max: Duration::from_secs(60),
            give_up_after: 5,
            window: Duration::from_secs(10 * 60),
        }
    }
}

impl BackoffPolicy {
    /// A split internet loom's processes: a relay reconnect or a worker's path change closes the
    /// head's RPC socket and `llama-server` exits with it, and each reload takes minutes over the
    /// internet, so 8 exits within 20 min give up.
    pub fn internet() -> Self {
        Self {
            base: Duration::from_secs(2),
            max: Duration::from_secs(60),
            give_up_after: 8,
            window: Duration::from_secs(20 * 60),
        }
    }
}

/// The wait before restart `attempt` (1-based): `base`, doubled per attempt, at most `max`.
pub fn backoff(p: &BackoffPolicy, attempt: u32) -> Duration {
    let doublings = attempt.saturating_sub(1).min(31);
    p.base.saturating_mul(1 << doublings).min(p.max)
}

/// What a supervised process went through. `Restarting` follows a crash; `GaveUp` (with the end of
/// the log) and `Exited` (after `stop`) are the last events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcEvent {
    Ready,
    Restarting { attempt: u32, delay: Duration },
    GaveUp { last_log: String },
    Exited,
}

/// The pids of every live supervised process, for `kill_all`.
static LIVE: Mutex<BTreeSet<u32>> = Mutex::new(BTreeSet::new());

fn live() -> MutexGuard<'static, BTreeSet<u32>> {
    LIVE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Kills every live supervised process at once (SIGKILL, `TerminateProcess` on Windows). For quitting
/// the app, which can end without running the `Supervised` destructors.
pub fn kill_all() {
    for &pid in live().iter() {
        os::kill(pid);
    }
}

#[cfg(test)]
fn live_pids() -> BTreeSet<u32> {
    live().clone()
}

/// A pid in `LIVE` for as long as this lives.
struct Registered(u32);

impl Registered {
    fn new(pid: u32) -> Self {
        live().insert(pid);
        Self(pid)
    }
}

impl Drop for Registered {
    fn drop(&mut self) {
        live().remove(&self.0);
    }
}

#[cfg(unix)]
mod os {
    use nix::sys::signal::{self, Signal};
    use nix::unistd::Pid;

    fn send(pid: u32, sig: Signal) {
        if let Ok(pid) = i32::try_from(pid) {
            let _ = signal::kill(Pid::from_raw(pid), sig);
        }
    }

    pub fn terminate(pid: u32) {
        send(pid, Signal::SIGTERM);
    }

    pub fn kill(pid: u32) {
        send(pid, Signal::SIGKILL);
    }

    pub fn suspend(pid: u32) {
        send(pid, Signal::SIGSTOP);
    }

    pub fn resume(pid: u32) {
        send(pid, Signal::SIGCONT);
    }
}

#[cfg(windows)]
mod os {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_ACCESS_RIGHTS, PROCESS_SUSPEND_RESUME, PROCESS_TERMINATE,
        TerminateProcess,
    };

    fn with_process(pid: u32, access: PROCESS_ACCESS_RIGHTS, f: impl FnOnce(HANDLE)) {
        // SAFETY: the handle comes from OpenProcess, is checked for null, and is closed once.
        unsafe {
            let handle = OpenProcess(access, 0, pid);
            if handle.is_null() {
                return;
            }
            f(handle);
            CloseHandle(handle);
        }
    }

    pub fn kill(pid: u32) {
        // SAFETY: a process handle opened with PROCESS_TERMINATE.
        with_process(pid, PROCESS_TERMINATE, |h| unsafe {
            TerminateProcess(h, 1);
        });
    }

    pub fn suspend(pid: u32) {
        // SAFETY: a process handle opened with PROCESS_SUSPEND_RESUME; ntapi takes winapi's HANDLE.
        with_process(pid, PROCESS_SUSPEND_RESUME, |h| unsafe {
            ntapi::ntpsapi::NtSuspendProcess(h as _);
        });
    }

    pub fn resume(pid: u32) {
        // SAFETY: as in `suspend`.
        with_process(pid, PROCESS_SUSPEND_RESUME, |h| unsafe {
            ntapi::ntpsapi::NtResumeProcess(h as _);
        });
    }
}

/// `cap %` of each 200 ms period running, the rest suspended.
pub fn duty_cycle(cap_pct: u8, period: Duration) -> (Duration, Duration) {
    let run = period * u32::from(cap_pct.min(100)) / 100;
    (run, period - run)
}

#[derive(Default)]
struct ThrottleState {
    pid: Option<u32>,
    cap_pct: u8,
    active: bool,
    suspended: bool,
    /// A health probe is running: don't suspend.
    probing: bool,
    closed: bool,
}

impl ThrottleState {
    /// The duty cycle while the cap applies: active, under 100 %, with a process to throttle.
    fn duty(&self) -> Option<(Duration, Duration)> {
        (self.active && self.cap_pct < 100 && self.pid.is_some() && !self.closed)
            .then(|| duty_cycle(self.cap_pct.max(1), THROTTLE_PERIOD))
    }

    fn resume(&mut self) {
        if self.suspended {
            if let Some(pid) = self.pid {
                os::resume(pid);
            }
            self.suspended = false;
        }
    }

    fn suspend(&mut self) {
        if !self.suspended
            && !self.probing
            && self.duty().is_some()
            && let Some(pid) = self.pid
        {
            os::suspend(pid);
            self.suspended = true;
        }
    }
}

struct ThrottleShared {
    state: Mutex<ThrottleState>,
    wake: Notify,
}

impl ThrottleShared {
    /// Every signal is sent with this held, so a resume can't race a suspend.
    fn state(&self) -> MutexGuard<'_, ThrottleState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The GPU cap: while active with a cap under 100 %, the process runs `cap %` of every 200 ms and is
/// suspended for the rest (SIGSTOP/SIGCONT, `NtSuspendProcess`/`NtResumeProcess` on Windows).
/// Inactive, stopped or dropped, the process always runs.
pub struct Throttle {
    shared: Arc<ThrottleShared>,
    task: JoinHandle<()>,
}

impl Throttle {
    fn new() -> Self {
        let shared = Arc::new(ThrottleShared {
            state: Mutex::new(ThrottleState {
                cap_pct: 100,
                ..ThrottleState::default()
            }),
            wake: Notify::new(),
        });
        let task = tokio::spawn(duty_loop(shared.clone()));
        Self { shared, task }
    }

    /// Caps the process at `cap_pct` % while `active`; otherwise it runs freely, resumed at once.
    pub fn set(&self, cap_pct: u8, active: bool) {
        let mut state = self.shared.state();
        state.cap_pct = cap_pct;
        state.active = active;
        if state.duty().is_none() {
            state.resume();
        }
        drop(state);
        self.shared.wake.notify_one();
    }

    fn pid(&self) -> Option<u32> {
        self.shared.state().pid
    }

    /// `(cap_pct, active)`, as last set.
    #[cfg(test)]
    pub(crate) fn settings(&self) -> (u8, bool) {
        let state = self.shared.state();
        (state.cap_pct, state.active)
    }

    fn attach(&self, pid: u32) {
        let mut state = self.shared.state();
        state.resume();
        state.pid = Some(pid);
        drop(state);
        self.shared.wake.notify_one();
    }

    /// Resumes the process and forgets it (it is about to end, or has).
    fn detach(&self) {
        let mut state = self.shared.state();
        state.resume();
        state.pid = None;
    }

    /// Waits until the process runs and keeps it running until the guard drops.
    async fn hold_running(&self) -> ProbeGuard<'_> {
        loop {
            {
                let mut state = self.shared.state();
                if !state.suspended {
                    state.probing = true;
                    return ProbeGuard(self);
                }
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

impl Drop for Throttle {
    fn drop(&mut self) {
        let mut state = self.shared.state();
        state.closed = true;
        state.resume();
        drop(state);
        self.task.abort();
    }
}

struct ProbeGuard<'a>(&'a Throttle);

impl Drop for ProbeGuard<'_> {
    fn drop(&mut self) {
        self.0.shared.state().probing = false;
    }
}

async fn duty_loop(shared: Arc<ThrottleShared>) {
    loop {
        let duty = {
            let state = shared.state();
            if state.closed {
                return;
            }
            state.duty()
        };
        let Some((run, pause)) = duty else {
            shared.wake.notified().await;
            continue;
        };
        shared.state().resume();
        tokio::time::sleep(run).await;
        shared.state().suspend();
        tokio::time::sleep(pause).await;
    }
}

/// An append-only log file that moves to `<path>.1` (replacing the last one) before it would pass
/// `limit` bytes.
struct LogSink {
    path: PathBuf,
    file: fs::File,
    len: u64,
    limit: u64,
}

impl LogSink {
    fn open(path: PathBuf, limit: u64) -> io::Result<Self> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let file = append(&path)?;
        let len = file.metadata()?.len();
        Ok(Self {
            path,
            file,
            len,
            limit,
        })
    }

    fn write(&mut self, buf: &[u8]) {
        if self.len > 0
            && self.len + buf.len() as u64 > self.limit
            && let Err(e) = self.rotate()
        {
            log::warn!("can't rotate {}: {e}", self.path.display());
        }
        if self.file.write_all(buf).is_ok() {
            self.len += buf.len() as u64;
        }
    }

    fn rotate(&mut self) -> io::Result<()> {
        let mut old = self.path.clone().into_os_string();
        old.push(".1");
        fs::rename(&self.path, old)?;
        self.file = append(&self.path)?;
        self.len = 0;
        Ok(())
    }
}

fn append(path: &Path) -> io::Result<fs::File> {
    fs::OpenOptions::new().create(true).append(true).open(path)
}

type Log = Arc<Mutex<LogSink>>;

fn write_log(log: Option<&Log>, line: &str) {
    if let Some(log) = log {
        log.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .write(format!("{line}\n").as_bytes());
    }
}

/// Copies a child's output into the log as it arrives.
fn pipe_to_log(mut out: impl AsyncRead + Unpin + Send + 'static, log: Log) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut buf = vec![0; 8192];
        while let Ok(n) = out.read(&mut buf).await
            && n > 0
        {
            log.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .write(&buf[..n]);
        }
    })
}

/// The last `max` bytes of the log, from the first whole line.
fn tail(path: &Path, max: u64) -> String {
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let start = file.metadata().map_or(0, |m| m.len()).saturating_sub(max);
    let mut bytes = Vec::new();
    if file.seek(SeekFrom::Start(start)).is_err() || file.read_to_end(&mut bytes).is_err() {
        return String::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let text = match text.split_once('\n') {
        Some((_, rest)) if start > 0 => rest,
        _ => &text,
    };
    text.trim_end().to_owned()
}

/// A llama.cpp process kept running: restarted with backoff when it exits, until `stop`, or until it
/// gives up. Dropping it kills the process.
pub struct Supervised {
    throttle: Arc<Throttle>,
    stop: CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl Supervised {
    /// Starts `spec` under supervision (inside a tokio runtime). Its output goes to
    /// `<log_dir>/engine/<log_name>.log`; `log_dir` is the app log dir.
    pub fn spawn(
        spec: ProcSpec,
        policy: BackoffPolicy,
        log_dir: &Path,
        events: mpsc::Sender<ProcEvent>,
    ) -> Supervised {
        let throttle = Arc::new(Throttle::new());
        let stop = CancellationToken::new();
        let log_path = log_dir
            .join("engine")
            .join(format!("{}.log", spec.log_name));
        let task = tokio::spawn(supervise(
            spec,
            policy,
            log_path,
            events,
            throttle.clone(),
            stop.clone(),
        ));
        Supervised {
            throttle,
            stop,
            task: Some(task),
        }
    }

    /// The running process's pid; `None` between restarts and once it has ended.
    pub fn pid(&self) -> Option<u32> {
        self.throttle.pid()
    }

    /// Stops the process without a restart: SIGTERM, then SIGKILL after 5 s (`TerminateProcess` on
    /// Windows). Returns within 6 s, once it has ended.
    pub async fn stop(mut self) {
        self.stop.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }

    pub fn throttle(&self) -> &Throttle {
        &self.throttle
    }
}

impl Drop for Supervised {
    fn drop(&mut self) {
        // Dropping the supervising future drops the child, and `kill_on_drop` kills it.
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

/// Sends `event` unless the receiver is gone, or the channel is full while stopping (`stop` never
/// waits on a slow receiver).
async fn emit(events: &mpsc::Sender<ProcEvent>, event: ProcEvent, stop: &CancellationToken) {
    tokio::select! {
        biased;
        _ = events.send(event) => {}
        () = stop.cancelled() => {}
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Crashed,
    Stopped,
}

async fn supervise(
    spec: ProcSpec,
    policy: BackoffPolicy,
    log_path: PathBuf,
    events: mpsc::Sender<ProcEvent>,
    throttle: Arc<Throttle>,
    stop: CancellationToken,
) {
    let log = match LogSink::open(log_path.clone(), LOG_LIMIT) {
        Ok(sink) => Some(Arc::new(Mutex::new(sink))),
        Err(e) => {
            log::warn!("can't open {}: {e}", log_path.display());
            None
        }
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(HEALTH_PROBE_TIMEOUT)
        .build()
        .unwrap_or_default();
    let mut exits: VecDeque<Instant> = VecDeque::new();
    loop {
        let outcome = run_once(&spec, log.as_ref(), &client, &throttle, &events, &stop).await;
        if outcome == Outcome::Stopped {
            emit(&events, ProcEvent::Exited, &stop).await;
            return;
        }
        let now = Instant::now();
        exits.retain(|&at| now.duration_since(at) < policy.window);
        exits.push_back(now);
        let attempt = u32::try_from(exits.len()).unwrap_or(u32::MAX);
        if attempt >= policy.give_up_after {
            let last_log = tail(&log_path, LAST_LOG_BYTES);
            emit(&events, ProcEvent::GaveUp { last_log }, &stop).await;
            return;
        }
        let delay = backoff(&policy, attempt);
        emit(&events, ProcEvent::Restarting { attempt, delay }, &stop).await;
        tokio::select! {
            () = stop.cancelled() => {
                emit(&events, ProcEvent::Exited, &stop).await;
                return;
            }
            () = tokio::time::sleep(delay) => {}
        }
    }
}

/// Runs the process once: until it exits (`Crashed`) or `stop` ends it (`Stopped`). Sends `Ready` once
/// it is healthy.
async fn run_once(
    spec: &ProcSpec,
    log: Option<&Log>,
    client: &reqwest::Client,
    throttle: &Throttle,
    events: &mpsc::Sender<ProcEvent>,
    stop: &CancellationToken,
) -> Outcome {
    let name = spec.program.file_name().map_or_else(
        || spec.program.display().to_string(),
        |n| n.to_string_lossy().into_owned(),
    );
    let output = || {
        if log.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        }
    };
    let mut command = Command::new(&spec.program);
    command
        .args(&spec.args)
        .env_clear()
        .envs(spec.env.iter().map(|(k, v)| (k, v)))
        .current_dir(&spec.cwd)
        .stdin(Stdio::null())
        .stdout(output())
        .stderr(output())
        .kill_on_drop(true);
    no_window(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            write_log(log, &format!("[shareloom] {name} failed to start: {e}"));
            return Outcome::Crashed;
        }
    };
    let Some(pid) = child.id() else {
        return Outcome::Crashed;
    };
    let _registered = Registered::new(pid);
    throttle.attach(pid);
    let mut readers = Vec::new();
    if let Some(log) = log {
        if let Some(out) = child.stdout.take() {
            readers.push(pipe_to_log(out, log.clone()));
        }
        if let Some(err) = child.stderr.take() {
            readers.push(pipe_to_log(err, log.clone()));
        }
    }

    let exited = tokio::select! {
        biased;
        () = stop.cancelled() => {
            throttle.detach();
            terminate(&mut child).await;
            None
        }
        status = child.wait() => {
            throttle.detach();
            Some(status)
        }
        never = ready_when_healthy(spec.health, client, throttle, events, stop) => match never {},
    };
    match exited {
        None => {
            // A grandchild may hold the pipes open; a stop doesn't wait for them.
            readers.iter().for_each(JoinHandle::abort);
            Outcome::Stopped
        }
        Some(status) => {
            for mut reader in readers {
                if tokio::time::timeout(DRAIN_TIMEOUT, &mut reader)
                    .await
                    .is_err()
                {
                    reader.abort();
                }
            }
            write_log(
                log,
                &format!("[shareloom] {name} exited: {}", describe(status)),
            );
            Outcome::Crashed
        }
    }
}

fn describe(status: io::Result<ExitStatus>) -> String {
    match status {
        Ok(status) => status.to_string(),
        Err(e) => e.to_string(),
    }
}

/// SIGTERM, then SIGKILL after 5 s; `TerminateProcess` at once on Windows.
async fn terminate(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        os::terminate(pid);
        if tokio::time::timeout(STOP_GRACE, child.wait()).await.is_ok() {
            return;
        }
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

/// Probes every 500 ms (never while suspended) until healthy, sends `Ready`, then waits forever.
async fn ready_when_healthy(
    health: Health,
    client: &reqwest::Client,
    throttle: &Throttle,
    events: &mpsc::Sender<ProcEvent>,
    stop: &CancellationToken,
) -> Infallible {
    loop {
        let healthy = {
            let _running = throttle.hold_running().await;
            probe(health, client).await
        };
        if healthy {
            emit(events, ProcEvent::Ready, stop).await;
            return std::future::pending().await;
        }
        tokio::time::sleep(HEALTH_EVERY).await;
    }
}

async fn probe(health: Health, client: &reqwest::Client) -> bool {
    match health {
        Health::Http { port, path } => client
            .get(format!("http://{LOOPBACK}:{port}{path}"))
            .send()
            .await
            .is_ok_and(|r| r.status() == StatusCode::OK),
        Health::Tcp { port } => tokio::time::timeout(
            HEALTH_PROBE_TIMEOUT,
            TcpStream::connect((Ipv4Addr::LOCALHOST, port)),
        )
        .await
        .is_ok_and(|connected| connected.is_ok()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::atomic::{AtomicUsize, Ordering};

    #[cfg(unix)]
    use nix::sys::signal::{self, Signal};
    #[cfg(unix)]
    use nix::unistd::Pid;

    fn fast() -> BackoffPolicy {
        BackoffPolicy {
            base: Duration::from_millis(10),
            max: Duration::from_millis(40),
            give_up_after: 5,
            window: Duration::from_secs(600),
        }
    }

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|&a| a.to_owned()).collect()
    }

    #[cfg(unix)]
    fn crash() -> (PathBuf, Vec<String>) {
        ("sh".into(), strings(&["-c", "exit 1"]))
    }

    #[cfg(unix)]
    fn long_running() -> (PathBuf, Vec<String>) {
        ("sleep".into(), strings(&["30"]))
    }

    #[cfg(unix)]
    fn ignores_term() -> (PathBuf, Vec<String>) {
        ("sh".into(), strings(&["-c", "trap \"\" TERM; sleep 60"]))
    }

    #[cfg(windows)]
    fn crash() -> (PathBuf, Vec<String>) {
        ("cmd".into(), strings(&["/C", "exit 1"]))
    }

    #[cfg(windows)]
    fn long_running() -> (PathBuf, Vec<String>) {
        ("cmd".into(), strings(&["/C", "ping -n 31 127.0.0.1 >NUL"]))
    }

    #[cfg(windows)]
    fn ignores_term() -> (PathBuf, Vec<String>) {
        ("cmd".into(), strings(&["/C", "ping -n 61 127.0.0.1 >NUL"]))
    }

    fn spec((program, args): (PathBuf, Vec<String>), health: Health) -> ProcSpec {
        ProcSpec {
            program,
            args,
            env: inherited_env().collect(),
            cwd: std::env::temp_dir(),
            health,
            log_name: "test".into(),
        }
    }

    /// A port nothing listens on, so the process never becomes ready.
    fn unhealthy() -> Health {
        Health::Tcp {
            port: free_loopback_port().unwrap(),
        }
    }

    async fn next(rx: &mut mpsc::Receiver<ProcEvent>) -> Option<ProcEvent> {
        tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .expect("an event within 10 s")
    }

    async fn drain(mut rx: mpsc::Receiver<ProcEvent>) -> Vec<ProcEvent> {
        let mut events = Vec::new();
        while let Some(event) = next(&mut rx).await {
            events.push(event);
        }
        events
    }

    async fn eventually(mut check: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if check() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        check()
    }

    async fn wait_for_pid(proc: &Supervised) -> u32 {
        assert!(
            eventually(|| proc.pid().is_some()).await,
            "the process starts"
        );
        proc.pid().unwrap()
    }

    #[cfg(unix)]
    fn alive(pid: u32) -> bool {
        signal::kill(Pid::from_raw(pid as i32), None).is_ok()
    }

    #[cfg(unix)]
    fn ps(args: &[&str]) -> String {
        let out = std::process::Command::new(args[0])
            .args(&args[1..])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    #[cfg(unix)]
    fn stat(pid: u32) -> String {
        ps(&["ps", "-o", "stat=", "-p", &pid.to_string()])
    }

    /// The pids of `pid`'s children.
    #[cfg(unix)]
    fn children(pid: u32) -> Vec<u32> {
        ps(&["pgrep", "-P", &pid.to_string()])
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .collect()
    }

    #[test]
    fn llama_args_bind_loopback_only() {
        let args = LlamaServerArgs {
            model: PathBuf::from("/models/x.gguf"),
            port: 4200,
            api_key: "key".into(),
            ngl: Ngl::All,
            rpc: vec![],
            devices: vec![],
            tensor_split: vec![],
            extra: vec![],
        }
        .to_args();
        assert_eq!(args.iter().filter(|a| *a == "--host").count(), 1);
        let host = args.iter().position(|a| a == "--host").unwrap();
        assert_eq!(args[host + 1], "127.0.0.1");
        assert!(
            args.windows(6)
                .any(|w| w == ["-c", "8192", "-np", "1", "--fit", "off"])
        );
        assert_eq!(
            args,
            strings(&[
                "--host",
                "127.0.0.1",
                "--port",
                "4200",
                "-m",
                "/models/x.gguf",
                "-c",
                "8192",
                "-np",
                "1",
                "--fit",
                "off",
                "--no-webui",
                "--jinja",
                "--api-key",
                "key",
                "-ngl",
                "all",
            ])
        );
    }

    #[test]
    fn llama_args_put_rpc_before_devices() {
        let args = LlamaServerArgs {
            model: PathBuf::from("/models/x.gguf"),
            port: 4200,
            api_key: "key".into(),
            ngl: Ngl::Layers(18),
            rpc: vec![50060, 50061],
            devices: strings(&["MTL0", "RPC0", "RPC1"]),
            tensor_split: vec![12, 12, 12],
            extra: strings(&["--chat-template", "chatml"]),
        }
        .to_args();
        let at = |flag: &str| args.iter().position(|a| a == flag).unwrap();
        assert_eq!(args[at("-ngl") + 1], "18");
        assert_eq!(args[at("--rpc") + 1], "127.0.0.1:50060,127.0.0.1:50061");
        assert_eq!(args[at("-dev") + 1], "MTL0,RPC0,RPC1");
        assert_eq!(args[at("-ts") + 1], "12,12,12");
        assert!(at("-ngl") < at("--rpc"));
        assert!(at("--rpc") < at("-dev"));
        assert!(at("--rpc") < at("-ts"));
        assert_eq!(
            args[args.len() - 2..],
            strings(&["--chat-template", "chatml"])
        );
        assert!(!args.iter().any(|a| a.contains("0.0.0.0")));
    }

    #[test]
    fn rpc_args_bind_loopback_only() {
        let args = RpcServerArgs {
            port: 50052,
            device: None,
        };
        assert_eq!(
            args.to_args(),
            strings(&["-H", "127.0.0.1", "-p", "50052", "-c"])
        );
        let args = RpcServerArgs {
            port: 50053,
            device: Some("MTL0".into()),
        };
        assert_eq!(
            args.to_args(),
            strings(&["-H", "127.0.0.1", "-p", "50053", "-c", "-d", "MTL0"])
        );
    }

    #[test]
    fn spawn_env_strips_llama_arg_vars_and_sets_lib_paths() {
        let engine = Engine {
            server: PathBuf::from("/engine/llama-server"),
            rpc: PathBuf::from("/engine/ggml-rpc-server"),
            lib_dir: PathBuf::from("/engine/engine-lib"),
            backend: "vulkan".into(),
        };
        let parent = [
            ("LLAMA_ARG_HOST", "0.0.0.0"),
            ("LLAMA_ARG_PORT", "80"),
            ("HOME", "/home/me"),
            ("PATH", "/usr/bin"),
            ("LD_LIBRARY_PATH", "/elsewhere"),
            ("GGML_RPC_NO_RDMA", "0"),
            ("LLAMA_CACHE", "/tmp/cache"),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned()));
        let data = PathBuf::from("/data");
        let (env, cwd) = spawn_env(&engine, &data, parent.into_iter());

        assert!(env.iter().all(|(k, _)| !k.starts_with("LLAMA_ARG_")));
        assert_eq!(cwd, engine.lib_dir);
        let get = |key: &str| -> Vec<&str> {
            env.iter()
                .filter(|(k, _)| k == key)
                .map(|(_, v)| v.as_str())
                .collect()
        };
        assert_eq!(get("GGML_RPC_NO_RDMA"), ["1"]);
        let cache = data.join("rpc-cache");
        assert_eq!(get("LLAMA_CACHE"), [cache.to_str().unwrap()]);
        assert_eq!(get("HOME"), ["/home/me"]);
        let lib_dir = engine.lib_dir.to_str().unwrap();
        if cfg!(target_os = "linux") {
            assert_eq!(get("LD_LIBRARY_PATH"), [lib_dir]);
        } else {
            assert_eq!(get("LD_LIBRARY_PATH"), ["/elsewhere"]);
        }
        if cfg!(windows) {
            assert_eq!(get("PATH"), [format!("{lib_dir};/usr/bin").as_str()]);
        } else {
            assert_eq!(get("PATH"), ["/usr/bin"]);
        }
    }

    #[test]
    fn backoff_doubles_to_a_cap() {
        let policy = BackoffPolicy::default();
        let secs: Vec<u64> = (1..=8).map(|n| backoff(&policy, n).as_secs()).collect();
        assert_eq!(secs, [1, 2, 4, 8, 16, 32, 60, 60]);
        assert_eq!(backoff(&policy, u32::MAX), Duration::from_secs(60));
        assert_eq!(policy.give_up_after, 5);
        assert_eq!(policy.window, Duration::from_secs(600));
    }

    #[test]
    fn duty_cycle_splits_period() {
        let period = Duration::from_millis(200);
        assert_eq!(
            duty_cycle(30, period),
            (Duration::from_millis(60), Duration::from_millis(140))
        );
        assert_eq!(duty_cycle(100, period), (period, Duration::ZERO));
        assert_eq!(duty_cycle(150, period), (period, Duration::ZERO));
    }

    #[test]
    fn log_rotates_keeping_one_old_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.log");
        let old = dir.path().join("x.log.1");
        let mut log = LogSink::open(path.clone(), 10).unwrap();
        log.write(b"0123456789");
        assert!(!old.exists());
        log.write(b"abc");
        assert_eq!(fs::read_to_string(&old).unwrap(), "0123456789");
        log.write(b"defghijk");
        assert_eq!(fs::read_to_string(&old).unwrap(), "abc");
        assert_eq!(fs::read_to_string(&path).unwrap(), "defghijk");
        // Reopening appends and counts what is there.
        drop(log);
        let mut log = LogSink::open(path.clone(), 10).unwrap();
        log.write(b"xyz");
        assert_eq!(fs::read_to_string(&old).unwrap(), "defghijk");
        assert_eq!(fs::read_to_string(&path).unwrap(), "xyz");
    }

    #[tokio::test]
    async fn restarts_crashed_process_with_backoff() {
        let logs = tempfile::tempdir().unwrap();
        let (tx, mut rx) = mpsc::channel(16);
        let proc = Supervised::spawn(spec(crash(), unhealthy()), fast(), logs.path(), tx);
        for (attempt, ms) in [(1, 10), (2, 20), (3, 40)] {
            assert_eq!(
                next(&mut rx).await,
                Some(ProcEvent::Restarting {
                    attempt,
                    delay: Duration::from_millis(ms),
                })
            );
        }
        proc.stop().await;
        let log = fs::read_to_string(logs.path().join("engine").join("test.log")).unwrap();
        assert!(log.matches("exited").count() >= 3, "{log}");
    }

    #[tokio::test]
    async fn gives_up_after_five_crashes_in_window() {
        let logs = tempfile::tempdir().unwrap();
        let (tx, mut rx) = mpsc::channel(16);
        let proc = Supervised::spawn(spec(crash(), unhealthy()), fast(), logs.path(), tx);
        for attempt in 1..=4 {
            match next(&mut rx).await {
                Some(ProcEvent::Restarting { attempt: a, .. }) => assert_eq!(a, attempt),
                other => panic!("expected a restart, got {other:?}"),
            }
        }
        match next(&mut rx).await {
            Some(ProcEvent::GaveUp { last_log }) => {
                assert!(last_log.contains("exited"), "{last_log}")
            }
            other => panic!("expected GaveUp, got {other:?}"),
        }
        assert_eq!(next(&mut rx).await, None, "nothing after giving up");
        assert_eq!(proc.pid(), None);
        proc.stop().await;
    }

    #[tokio::test]
    async fn crashes_outside_the_window_do_not_count() {
        let logs = tempfile::tempdir().unwrap();
        let (tx, mut rx) = mpsc::channel(16);
        let policy = BackoffPolicy {
            give_up_after: 2,
            window: Duration::ZERO,
            ..fast()
        };
        let proc = Supervised::spawn(spec(crash(), unhealthy()), policy, logs.path(), tx);
        for _ in 0..4 {
            assert_eq!(
                next(&mut rx).await,
                Some(ProcEvent::Restarting {
                    attempt: 1,
                    delay: Duration::from_millis(10),
                })
            );
        }
        proc.stop().await;
    }

    #[tokio::test]
    async fn stop_does_not_restart() {
        let logs = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::channel(16);
        let proc = Supervised::spawn(spec(long_running(), unhealthy()), fast(), logs.path(), tx);
        let pid = wait_for_pid(&proc).await;
        assert!(live_pids().contains(&pid));
        proc.stop().await;
        assert!(!live_pids().contains(&pid));
        #[cfg(unix)]
        assert!(!alive(pid));
        assert_eq!(drain(rx).await, [ProcEvent::Exited]);
    }

    #[tokio::test]
    async fn stop_kills_within_6s_when_term_is_ignored() {
        let logs = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::channel(16);
        let proc = Supervised::spawn(spec(ignores_term(), unhealthy()), fast(), logs.path(), tx);
        let pid = wait_for_pid(&proc).await;
        // The trap is set once `sleep` runs (as the shell's child, or the shell exec'd into it).
        #[cfg(unix)]
        let orphans = {
            let sleeping = || {
                !children(pid).is_empty()
                    || ps(&["ps", "-o", "comm=", "-p", &pid.to_string()]).ends_with("sleep")
            };
            assert!(eventually(sleeping).await);
            children(pid)
        };
        let started = Instant::now();
        proc.stop().await;
        let took = started.elapsed();
        assert!(took < Duration::from_secs(6), "{took:?}");
        #[cfg(unix)]
        {
            assert!(
                took >= Duration::from_secs(4),
                "SIGTERM was ignored: {took:?}"
            );
            assert!(!alive(pid));
            // The shell's `sleep` ignores TERM too and outlives it: clean up.
            for orphan in orphans {
                let _ = signal::kill(Pid::from_raw(orphan as i32), Signal::SIGKILL);
            }
        }
        assert_eq!(drain(rx).await, [ProcEvent::Exited]);
    }

    #[test]
    fn a_held_port_binds_once_its_holder_lets_go() {
        let held = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = held.local_addr().unwrap().port();
        let holder = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            drop(held);
        });

        let listener = bind_just_freed(port);

        holder.join().unwrap();
        assert_eq!(listener.local_addr().unwrap().port(), port);
        std::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
    }

    #[tokio::test]
    async fn ready_after_tcp_health_connects() {
        let logs = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, mut rx) = mpsc::channel(16);
        let proc = Supervised::spawn(
            spec(long_running(), Health::Tcp { port }),
            fast(),
            logs.path(),
            tx,
        );
        assert_eq!(next(&mut rx).await, Some(ProcEvent::Ready));
        proc.stop().await;
    }

    #[tokio::test]
    async fn ready_after_http_health_returns_200() {
        use axum::http::StatusCode;

        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let app = axum::Router::new().route(
            "/health",
            axum::routing::get(move || {
                let n = counter.fetch_add(1, Ordering::SeqCst);
                async move {
                    if n < 2 {
                        StatusCode::SERVICE_UNAVAILABLE
                    } else {
                        StatusCode::OK
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await });

        let logs = tempfile::tempdir().unwrap();
        let (tx, mut rx) = mpsc::channel(16);
        let started = Instant::now();
        let proc = Supervised::spawn(
            spec(
                long_running(),
                Health::Http {
                    port,
                    path: "/health",
                },
            ),
            fast(),
            logs.path(),
            tx,
        );
        assert_eq!(next(&mut rx).await, Some(ProcEvent::Ready));
        assert_eq!(hits.load(Ordering::SeqCst), 3);
        assert!(
            started.elapsed() >= Duration::from_millis(1000),
            "every 500 ms"
        );
        proc.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn throttle_resumes_on_drop() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id();
        let throttle = Throttle::new();
        throttle.attach(pid);
        throttle.set(10, true);
        assert!(eventually(|| stat(pid).contains('T')).await, "suspended");
        throttle.set(10, false);
        assert!(!stat(pid).contains('T'), "inactive resumes at once");
        throttle.set(10, true);
        assert!(
            eventually(|| stat(pid).contains('T')).await,
            "suspended again"
        );
        drop(throttle);
        assert!(!stat(pid).contains('T'), "dropping resumes at once");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!stat(pid).contains('T'), "and it stays running");
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_resumes_a_throttled_process_first() {
        let logs = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::channel(16);
        let proc = Supervised::spawn(spec(long_running(), unhealthy()), fast(), logs.path(), tx);
        let pid = wait_for_pid(&proc).await;
        proc.throttle().set(10, true);
        assert!(eventually(|| stat(pid).contains('T')).await, "suspended");
        let started = Instant::now();
        proc.stop().await;
        // A suspended process holds SIGTERM until it runs again; resumed first, it ends at once.
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        assert!(!alive(pid));
        assert_eq!(drain(rx).await, [ProcEvent::Exited]);
    }
}

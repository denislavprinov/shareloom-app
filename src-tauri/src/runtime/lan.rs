//! Lan looms: the layer split, this machine's role in a loom (head, worker or idle), and the runner
//! that keeps the head's `llama-server` or the worker's `ggml-rpc-server` running.

use std::collections::HashSet;
use std::collections::hash_map::DefaultHasher;
use std::ffi::OsStr;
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
use super::rpc_cache::{LayerSet, OutputTensor, device_layers, range_of};
use super::sidecar::{
    self, LlamaServerArgs, Ngl, ProcEvent, RpcServerArgs, Supervised, free_loopback_port,
};
use super::transport::{BiStream, Hello, PeerAddr, PeerLink, accept_hello};
use super::types::{Layout, LoomState, NetworkMode, Peer, RuntimeLoom, reasons};

/// A head reloads once its fingerprint has been stable this long.
const DEBOUNCE: Duration = Duration::from_secs(5);
/// A reload that left workers out probes them after this, doubling up to `RETRY_MAX`.
const RETRY_FIRST: Duration = Duration::from_secs(30);
const RETRY_MAX: Duration = Duration::from_secs(8 * 60);
/// After the head's process crashed while it had workers, re-split at most this many times before it
/// is ready again; after that its own restarts (and give-up) take over.
const CRASH_RESPLITS: u32 = 2;
const THROTTLE_EVERY: Duration = Duration::from_millis(250);
const HELLO_V: u8 = 1;

/// A worker whose tunnel isn't open within this long is left out of the split: 10 s on a lan; 7 min
/// for a split internet loom, whose worker answers the `Hello` only after it pre-seeded (the 30 s
/// dial plus the 6 min RPC `reply_timeout`).
pub fn tunnel_timeout(split_internet: bool) -> Duration {
    if split_internet {
        Duration::from_secs(7 * 60)
    } else {
        Duration::from_secs(10)
    }
}

/// `--rpc … --list-devices` reaches every worker through its tunnel: 30 s on a lan; 120 s for a split
/// internet loom, where it handshakes every worker over relay round trips.
pub fn rpc_list_timeout(split_internet: bool) -> Duration {
    if split_internet {
        Duration::from_secs(120)
    } else {
        Duration::from_secs(30)
    }
}

/// A worker's GPU cap applies while tunnel bytes flowed this recently: 1 s on a lan; 5 s for a split
/// internet loom, whose activations arrive every few hundred ms, so the cap doesn't flap between
/// tokens.
pub fn traffic_window(split_internet: bool) -> Duration {
    if split_internet {
        Duration::from_secs(5)
    } else {
        Duration::from_secs(1)
    }
}

/// A worker whose assignment's pipes all stayed closed this long isn't used by its head (it went
/// short or split without it, or the notice that this worker stands by was lost): long enough for a
/// head's reload between two `llama-server`s, i.e. the debounce, the tunnels and the device listing
/// (45 s on a lan, 9 min 5 s for a split internet loom).
fn head_gone_after(split_internet: bool) -> Duration {
    DEBOUNCE + tunnel_timeout(split_internet) + rpc_list_timeout(split_internet)
}
/// Memory amounts are tenths of a GB; differences below this are rounding.
const GB_EPSILON: f64 = 1e-6;
/// How long a split internet head waits for its paths to settle before a pick, only when the choice
/// is real. One measured hole-punch took under a second.
const LINK_SETTLE: Duration = Duration::from_secs(10);
/// How often a settling pick reads the paths again: a single reading isn't final.
const LINK_READ_EVERY: Duration = Duration::from_secs(1);
/// RTTs in one band rank alike. A band is about one direct worker's cost per token, so a smaller RTT
/// never buys an extra machine, and Wi-Fi's flutter doesn't reorder anything.
const RTT_BAND_MS: u32 = 25;
/// How often a split internet head with workers looks at its set: a closed connection, and a heal.
const SET_TICK: Duration = Duration::from_secs(15);
/// No heal this soon after the head's process went ready.
const HEAL_AFTER: Duration = Duration::from_secs(2 * 60);
/// A heal is due for this many ticks in a row, longer than the 0–34 s a path was measured to flip.
const HEAL_TICKS: u32 = 4;
/// At most one heal in this long, because a 556 s flip was measured.
const HEAL_GAP: Duration = Duration::from_secs(20 * 60);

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
/// ones, on the CPU and offloads the workers' (`-dev <rpc…>`, the workers' counts in `-ts`). With
/// any worker, llama.cpp's `n_layer + 1` positions end in the output layer, so the last device gets
/// one more `-ts` share for it and each device holds exactly its planned layers.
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
    let (ngl, mut tensor_split) = if head_has_gpu {
        (Ngl::All, counts)
    } else {
        // `-ngl` counts back from the output position, which a split's offloaded part ends with.
        let output_position = u32::from(!workers.is_empty());
        (
            Ngl::Layers(total_layers - counts[0] + output_position),
            counts[1..].to_vec(),
        )
    };
    // llama.cpp splits `n_layer + 1` positions, the last the output layer. Giving that position to the
    // last device makes `-ts` sum to the positions, so each device holds exactly its planned layers.
    if !workers.is_empty()
        && let Some(last) = tensor_split.last_mut()
    {
        *last += 1;
    }
    SplitPlan {
        ngl,
        tensor_split,
        ranges,
    }
}

/// The flags that keep the output tensor on the head: its `-dev` name (also its default buffer type's
/// on Metal, Vulkan and CUDA) or `CPU`. Only a head with workers: alone there is nothing to gain, and
/// the flag turns pipeline parallelism off. Passed as argv with no shell, so `^` and `\` need no
/// quoting.
pub fn output_on_head_args(
    output: Option<OutputTensor>,
    gpu: Option<&str>,
    has_workers: bool,
) -> Vec<String> {
    match output {
        Some(output) if has_workers => vec![
            "-ot".to_owned(),
            format!(
                "^{}$={}",
                output.name.replace('.', r"\."),
                gpu.unwrap_or("CPU")
            ),
        ],
        _ => Vec::new(),
    }
}

/// The flags that stop a split internet head saving and restoring model state: context checkpoints
/// and the prompt cache read a recurrent model's state from every worker by blocking RPC, on every
/// request. On Qwen3.8 that is 49 MB per worker whatever the prompt's length, and it crossed a relayed
/// worker's uplink for 127–207 s before the first token. The cost: a follow-up decodes the whole chat
/// again. A lan link or a head alone moves that state cheaply or not at all, so both keep the reuse.
pub fn no_state_saves_args(split_internet: bool, has_workers: bool) -> Vec<String> {
    if split_internet && has_workers {
        ["--ctx-checkpoints", "0", "--cache-ram", "0"]
            .map(str::to_owned)
            .into()
    } else {
        Vec::new()
    }
}

/// Whether the dev override `SHARELOOM_SPLIT_SWA_FULL` (runtime, any non-empty value) is set, for
/// `swa_full_args`.
pub fn swa_full_override(value: Option<&OsStr>) -> bool {
    value.is_some_and(|v| !v.is_empty())
}

/// gpt-oss's SWA cache is a 768-cell ring; without checkpoints a follow-up whose last reply passed
/// about 640 tokens, or whose prompt is under about 126, re-decodes the chat. Full-size, the cache
/// rolls back like the base cache, and the SWA layers attend and mask over the whole context instead.
/// Behind `SHARELOOM_SPLIT_SWA_FULL` until step 21 of the split script says which costs more. Only a
/// split internet head with workers: alone, nothing crosses a network.
pub fn swa_full_args(split_internet: bool, has_workers: bool, on: bool) -> Vec<String> {
    if split_internet && has_workers && on {
        vec!["--swa-full".to_owned()]
    } else {
        Vec::new()
    }
}

/// The flags that keep a split internet head alone's host state near what it promised: `--cache-ram`
/// defaults to 8192 MiB and `--ctx-checkpoints` to 32, and on Qwen3.8 a checkpoint holds about 150 MiB
/// of recurrent state. Four checkpoints are enough for a follow-up: a request makes at most 4, and a
/// new one evicts only older ones. The cost: going back to another chat decodes it again. With
/// workers `no_state_saves_args` turns both off, and a lan head doesn't change.
pub fn alone_cache_args(split_internet: bool, has_workers: bool) -> Vec<String> {
    if split_internet && !has_workers {
        ["--cache-ram", "0", "--ctx-checkpoints", "4"]
            .map(str::to_owned)
            .into()
    } else {
        Vec::new()
    }
}

/// Whether the dev override `SHARELOOM_SPLIT_OUTPUT_ON_WORKER` (runtime, any non-empty value) is set:
/// the head then leaves the output on its last worker, for the two-machine script's before-and-after
/// run.
pub fn output_on_worker_override(value: Option<&OsStr>) -> bool {
    value.is_some_and(|v| !v.is_empty())
}

/// What the log says when `output_on_head_args` took effect: whole decimal MB, rounded down.
fn head_keeps_line(loom_id: &str, output: OutputTensor) -> String {
    format!(
        "lan loom {loom_id}: the head keeps {} ({} MB)",
        output.name,
        output.nbytes / 1_000_000
    )
}

/// What the log says about a reload's pick, each member with the link it read. Step 17 of
/// `docs/testing/two-machine-internet-split.md` reads it.
fn chose_line(loom_id: &str, workers: &[(&str, PeerLink)], standby: &[(&str, PeerLink)]) -> String {
    let list = |members: &[(&str, PeerLink)]| {
        let members: Vec<String> = members
            .iter()
            .map(|(id, link)| format!("{id} {link}"))
            .collect();
        members.join(", ")
    };
    let mut line = if workers.is_empty() {
        format!("lan loom {loom_id}: chose the head alone")
    } else {
        format!("lan loom {loom_id}: chose {}", list(workers))
    };
    if !standby.is_empty() {
        line.push_str("; standing by ");
        line.push_str(&list(standby));
    }
    line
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

impl LanWorker {
    fn candidate(&self, link: PeerLink) -> Candidate {
        Candidate {
            machine_id: self.machine_id.clone(),
            given_gb: self.given_gb,
            link,
        }
    }
}

/// The members of `ready` that `ids` names, in the order of `ids`.
fn members_named(ready: &[LanWorker], ids: &[String]) -> Vec<LanWorker> {
    ids.iter()
        .filter_map(|id| ready.iter().find(|w| &w.machine_id == id).cloned())
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub enum LanRole {
    /// This machine is the loom's head and has the model; `workers` are ordered by machine id. A split
    /// internet loom's `standby` are the ready members outside the chosen set, in `rank` order; a lan
    /// loom has none. The role knows no links, so that order is by given memory (most first), then
    /// machine id, until a reload's `pick_set` reads them.
    Head {
        workers: Vec<LanWorker>,
        standby: Vec<LanWorker>,
    },
    /// Another online member is the head; this machine runs layers for it.
    Worker {
        head: PeerAddr,
    },
    Idle {
        reason: &'static str,
    },
}

/// The peers `keep` admits that give memory and have a usable address, ordered by machine id.
fn members_of(loom: &RuntimeLoom, keep: impl Fn(&Peer) -> bool) -> Vec<LanWorker> {
    let mut workers: Vec<LanWorker> = loom
        .peers
        .iter()
        .filter(|p| keep(p))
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
    workers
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
        return LanRole::Head {
            workers: members_of(loom, |p| p.online),
            standby: Vec::new(),
        };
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

/// A ready member a split internet loom's head may choose, the memory it gives and the path to it
/// (`PeerLink::Unknown` where nobody read one: `apply`'s role never does, so the fingerprint never
/// sees a path).
#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    pub machine_id: String,
    pub given_gb: f64,
    pub link: PeerLink,
}

/// A split internet loom's chosen set besides the head: `workers` by machine id, `standby` in `rank`
/// order, the order a refill takes them in. `short_gb` is set when every ready member together still
/// falls short of the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chosen {
    pub workers: Vec<String>,
    pub standby: Vec<String>,
    pub short_gb: Option<u32>,
}

/// The order a head takes its workers in: direct, relayed, unknown; then RTT in `RTT_BAND_MS` bands;
/// then most given memory; then exact RTT; then machine id. With no links read it is most given memory,
/// then machine id.
fn rank(a: &Candidate, b: &Candidate) -> std::cmp::Ordering {
    let key = |c: &Candidate| (c.link.class(), c.link.rtt_ms() / RTT_BAND_MS);
    key(a)
        .cmp(&key(b))
        .then_with(|| b.given_gb.total_cmp(&a.given_gb))
        .then_with(|| a.link.rtt_ms().cmp(&b.link.rtt_ms()))
        .then_with(|| a.machine_id.cmp(&b.machine_id))
}

/// The head alone when its given memory covers the model and its alone load hasn't failed
/// (`alone_ok`); otherwise the head, then the ready members in `rank` order until the set covers the
/// model, and without `alone_ok` at least one of them when any is ready. Direct-first can add a small
/// worker before a large relayed one that alone would do, so whoever the rest cover the model without
/// is then dropped, worst rank first. The set loaded now (`current`, empty for the head alone) stays
/// while all of it is ready and it covers the model, whatever its links, unless the head now covers it
/// alone.
pub fn choose_set(
    model_gb: f64,
    head_gb: f64,
    ready: &[Candidate],
    current: Option<&[String]>,
    alone_ok: bool,
) -> Chosen {
    let mut order: Vec<&Candidate> = ready.iter().collect();
    order.sort_by(|a, b| rank(a, b));
    let standby_without = |set: &[String]| -> Vec<String> {
        order
            .iter()
            .filter(|c| !set.contains(&c.machine_id))
            .map(|c| c.machine_id.clone())
            .collect()
    };
    if alone_ok && memory_short_gb(model_gb, &[head_gb]).is_none() {
        return Chosen {
            workers: Vec::new(),
            standby: standby_without(&[]),
            short_gb: None,
        };
    }
    if let Some(current) = current.filter(|c| alone_ok || !c.is_empty()) {
        let givens: Option<Vec<f64>> = current
            .iter()
            .map(|id| {
                ready
                    .iter()
                    .find(|c| &c.machine_id == id)
                    .map(|c| c.given_gb)
            })
            .collect();
        if let Some(givens) = givens {
            let set: Vec<f64> = iter::once(head_gb).chain(givens).collect();
            if memory_short_gb(model_gb, &set).is_none() {
                let mut workers = current.to_vec();
                workers.sort();
                return Chosen {
                    standby: standby_without(&workers),
                    workers,
                    short_gb: None,
                };
            }
        }
    }
    let short_with = |set: &[&Candidate]| -> Option<u32> {
        let givens: Vec<f64> = iter::once(head_gb)
            .chain(set.iter().map(|c| c.given_gb))
            .collect();
        memory_short_gb(model_gb, &givens)
    };
    let mut set: Vec<&Candidate> = Vec::new();
    for &c in &order {
        if short_with(&set).is_none() && (alone_ok || !set.is_empty()) {
            break;
        }
        set.push(c);
    }
    for i in (0..set.len()).rev() {
        let mut rest = set.clone();
        rest.remove(i);
        if short_with(&rest).is_none() && (alone_ok || !rest.is_empty()) {
            set = rest;
        }
    }
    let mut workers: Vec<String> = set.iter().map(|c| c.machine_id.clone()).collect();
    workers.sort();
    Chosen {
        standby: standby_without(&workers),
        short_gb: short_with(&set),
        workers,
    }
}

/// This machine's part in a split internet loom: as `lan_role`, except that the head chooses its
/// workers from the ready members (`choose_set`, sticky to `current`; `alone_ok` is false once its
/// alone load failed) and lists the other ready ones as `standby`. `held` count as ready too: chosen
/// workers whose presence went while their RPC connection holds, with the given they loaded with. It
/// reads no links, so the role and the fingerprint never depend on a path: a reload's `pick_set` does.
/// A memory shortfall doesn't change the role; the reload reports it.
pub fn split_role(
    loom: &RuntimeLoom,
    my_machine_id: &str,
    model_ready: bool,
    model_gb: f64,
    current: Option<&[String]>,
    alone_ok: bool,
    held: &[LanWorker],
) -> LanRole {
    let heads_here = loom
        .head
        .as_ref()
        .is_some_and(|h| h.machine_id == my_machine_id);
    if !heads_here || !model_ready {
        return lan_role(loom, my_machine_id, model_ready);
    }
    let mut ready = members_of(loom, |p| p.online && p.ready);
    ready.extend_from_slice(held);
    let candidates: Vec<Candidate> = ready
        .iter()
        .map(|w| w.candidate(PeerLink::Unknown))
        .collect();
    let chosen = choose_set(
        model_gb,
        loom.config.memory_gb,
        &candidates,
        current,
        alone_ok,
    );
    LanRole::Head {
        workers: members_named(&ready, &chosen.workers),
        standby: members_named(&ready, &chosen.standby),
    }
}

/// Whether a head with `loaded` could run on fewer relayed workers by taking on a member with a direct
/// path, choosing among `eligible` as a reload would. A bigger relayed member replacing two relayed
/// workers doesn't count. New members aren't in `eligible`, so an arrival can't make this true.
pub fn heal_due(
    model_gb: f64,
    head_gb: f64,
    alone_ok: bool,
    loaded: &[Candidate],
    eligible: &[Candidate],
) -> bool {
    let relayed = |c: &Candidate| matches!(c.link, PeerLink::Relay { .. });
    let pick = choose_set(model_gb, head_gb, eligible, None, alone_ok);
    let picked = || {
        eligible
            .iter()
            .filter(|c| pick.workers.contains(&c.machine_id))
    };
    let fewer_relayed =
        picked().filter(|c| relayed(c)).count() < loaded.iter().filter(|c| relayed(c)).count();
    let takes_direct = picked().any(|c| {
        matches!(c.link, PeerLink::Direct { .. })
            && !loaded.iter().any(|l| l.machine_id == c.machine_id)
    });
    fewer_relayed && takes_direct
}

/// Given memory in half GBs, as the fingerprint rounds it.
fn half_gb(gb: f64) -> i64 {
    (gb * 2.0).round() as i64
}

/// What a head's split depends on: the role's kind, the head machine, the members' given memory
/// (rounded to 0.5 GB) and the model. Addresses, uids and load never enter it, so presence churn
/// never reloads the head; nor do a split internet loom's standby members while its loaded set
/// covers the model (else `unloaded_print`).
pub fn fingerprint(loom: &RuntimeLoom, role: &LanRole) -> u64 {
    let head = loom.head.as_ref().map(|h| h.machine_id.as_str());
    let kind: u8 = match role {
        LanRole::Head { workers, .. } => {
            if let Some(head) = head {
                let head = SplitMember {
                    machine_id: head.to_owned(),
                    given_gb: loom.config.memory_gb,
                };
                return head_print(&head, workers, &loom.model_id);
            }
            0
        }
        LanRole::Worker { .. } => 1,
        LanRole::Idle { .. } => 2,
    };
    let mut members: Vec<(&str, i64)> = loom
        .peers
        .iter()
        .filter(|p| p.online)
        .filter_map(|p| Some((p.machine_id.as_str(), half_gb(p.given_memory_gb?))))
        .collect();
    members.sort_unstable();
    let mut hasher = DefaultHasher::new();
    (kind, head, members, &loom.model_id).hash(&mut hasher);
    hasher.finish()
}

/// A split internet head's fingerprint while no loaded set covers the model (it is short, or not
/// loaded yet): its standbys count too, with their given memory rounded as the workers', so a member
/// that becomes ready (or gives more) re-arms the reload, which refills the set from them. Workers and
/// standbys hash as one sorted list: a reload's pick splits them by link and `apply`'s role can't, and
/// a print that saw the difference would re-arm on every `apply`. Without standbys it is `head_print`.
fn unloaded_print(
    head: &SplitMember,
    workers: &[LanWorker],
    standby: &[LanWorker],
    model_id: &str,
) -> u64 {
    let members: Vec<LanWorker> = workers.iter().chain(standby).cloned().collect();
    head_print(head, &members, model_id)
}

/// A head's fingerprint for the split of `head` and `workers`.
fn head_print(head: &SplitMember, workers: &[LanWorker], model_id: &str) -> u64 {
    let mut members: Vec<(&str, i64)> = workers
        .iter()
        .map(|w| (w.machine_id.as_str(), half_gb(w.given_gb)))
        .chain(iter::once((
            head.machine_id.as_str(),
            half_gb(head.given_gb),
        )))
        .collect();
    members.sort_unstable();
    let mut hasher = DefaultHasher::new();
    (0u8, Some(head.machine_id.as_str()), members, model_id).hash(&mut hasher);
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
    /// Pre-seeds the engine's tensor cache with `set`'s tensors from this machine's copy of `model`, so
    /// the head doesn't upload them (a split internet loom's worker, before it answers the `Hello`).
    fn preseed(
        &self,
        model: &CatalogueModel,
        set: LayerSet,
    ) -> impl Future<Output = anyhow::Result<()>> + Send;
    /// The tensor a split's head keeps; `None` leaves it on the last worker.
    fn output_tensor(
        &self,
        model: &CatalogueModel,
    ) -> impl Future<Output = Option<OutputTensor>> + Send;
    /// Holds a client connection to `head`, replacing any previous hold: a split internet loom's
    /// worker or standby, so iroh hole-punches from this side too and applies the path to the head's
    /// RPC connection.
    fn hold_head(&self, head: &PeerAddr);
    /// Drops the hold `hold_head` started.
    fn release_head(&self);
    /// Dials `peer` on the RPC ALPN with no stream, so `link` can read a path before any tunnel opens.
    /// A failure only logs: that member then reads `PeerLink::Unknown`.
    fn dial(&self, peer: &PeerAddr) -> impl Future<Output = ()> + Send;
    /// The selected path of this machine's RPC connection to `node`, as it reads right now.
    fn link(&self, node: &EndpointId) -> PeerLink;
    /// This machine's RPC connection to `node` is open.
    fn rpc_open(&self, node: &EndpointId) -> bool;
    /// The dev override `SHARELOOM_SPLIT_SWA_FULL` is on (`swa_full_args`). A test env answers for
    /// itself: the tests of a binary share one environment.
    fn swa_full(&self) -> bool {
        swa_full_override(std::env::var_os("SHARELOOM_SPLIT_SWA_FULL").as_deref())
    }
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
/// reaches every worker through its tunnel, within `timeout` (`rpc_list_timeout`).
pub async fn list_rpc_devices(
    engine: &Engine,
    ports: &[u16],
    timeout: Duration,
) -> anyhow::Result<Vec<String>> {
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
    let output = tokio::time::timeout(timeout, command.output())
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
    /// When it last went `Ready`.
    ready_at: Option<Instant>,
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
    /// A split internet loom's worker also holds the output layer (from the head's `Hello`): only a
    /// head leaving it on its last worker says so (an older app, the dev override, or a model whose
    /// table can't be read).
    output: bool,
    /// The head told this split internet loom's member that it stands by.
    standby: bool,
    /// The layer set last pre-seeded for this head; streams lock it while one seeds.
    seeded: Arc<tokio::sync::Mutex<Option<LayerSet>>>,
    /// This head's open assignment pipes.
    pipes: Arc<Pipes>,
    traffic: Arc<Traffic>,
    throttle: AbortOnDrop,
}

/// How many of a worker's assignment streams (a `Hello` with layers or the output layer) are open,
/// and when the last one closed. A serving head's `llama-server` holds its RPC sockets for as long as
/// it lives, so pipes that stay closed mean the head let this worker go: nothing tells a worker so
/// (a lan connection closed with 451 can't, and a head that went short doesn't), and a head alone's
/// standby notice can be lost.
#[derive(Default)]
struct Pipes(Mutex<(usize, Option<Instant>)>);

impl Pipes {
    fn open(self: &Arc<Pipes>) -> PipeGuard {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).0 += 1;
        PipeGuard(self.clone())
    }

    /// Every pipe has been closed for at least `grace`.
    fn closed_for(&self, grace: Duration) -> bool {
        let (open, since) = *self.0.lock().unwrap_or_else(PoisonError::into_inner);
        open == 0 && since.is_some_and(|since| since.elapsed() >= grace)
    }
}

/// One open assignment pipe, counted until it drops.
struct PipeGuard(Arc<Pipes>);

impl Drop for PipeGuard {
    fn drop(&mut self) {
        let mut pipes = self.0.0.lock().unwrap_or_else(PoisonError::into_inner);
        pipes.0 -= 1;
        if pipes.0 == 0 {
            pipes.1 = Some(Instant::now());
        }
    }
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
    /// The loom is an internet loom with the split layout.
    split_internet: bool,
    /// The loom's model, as `apply` saw it last.
    model: Option<CatalogueModel>,
    /// Split internet: the machine ids of the workers the head loaded (empty: the head alone), while
    /// they cover the model. `None` while nothing is loaded yet, or the head is short.
    chosen: Option<Vec<String>>,
    /// Split internet: the fingerprint of the set the head loaded, for the next `apply` to adopt (or
    /// `rearm_for_anyone`'s).
    loaded_print: Option<u64>,
    /// Split internet: the role's workers and standby as the last `apply` saw them, what a reload
    /// picks from.
    ready: Vec<LanWorker>,
    /// Split internet: the standby members told so since the head loaded.
    told: HashSet<String>,
    /// Split internet: the head's `half_gb` when it failed alone: a crash before the process was ever
    /// ready, or supervision giving up on it. Until its given memory changes it takes workers, across
    /// head terms too.
    alone_failed: Option<i64>,
    /// Split internet: who may heal the loaded set away (`heal_due`): whoever was ready at the load,
    /// refused it or dropped out of the set, never a member that came online since. Empty after a heal.
    heal_from: HashSet<String>,
    /// Split internet: the last heal, across reloads and head terms.
    last_heal: Option<Instant>,
}

impl State {
    fn next_id(&mut self) -> u64 {
        self.last_id += 1;
        self.last_id
    }

    /// The chosen set changes when the head does: forget the loaded one and who was told.
    fn forget_set(&mut self) {
        self.chosen = None;
        self.loaded_print = None;
        self.told.clear();
        self.heal_from.clear();
    }

    /// A split internet head is about to load `loaded`, with `chosen` still the set before it. Whoever
    /// refused stays eligible: `open_split_internet` writes such a member off for the load and nothing
    /// probes it, so this is its only way back.
    fn note_load(&mut self, job: &Reload, loaded: &[LanWorker]) {
        if job.healing {
            self.heal_from.clear();
            return;
        }
        let was_chosen = self.chosen.iter().flatten().cloned();
        let armed = job.workers.iter().chain(&job.standby);
        self.heal_from = was_chosen
            .chain(armed.map(|w| w.machine_id.clone()))
            .filter(|id| !loaded.iter().any(|w| &w.machine_id == id))
            .collect();
    }
}

/// The chosen workers whose presence went while their RPC connection holds: they keep their place,
/// with no timer of their own (QUIC's 60 s idle timeout is the timer). Their given is the one the set
/// loaded with, so the head's print doesn't move and nothing re-arms. A pause (online, not ready) ends
/// this at once, and a member gone from `loom.peers` is no peer: `revalidate` closes its connection.
/// Only a split internet head has a `chosen` set, so a lan loom has none.
fn held_workers<E: LanEnv>(state: &State, loom: &RuntimeLoom, env: &E) -> Vec<LanWorker> {
    let Some(chosen) = &state.chosen else {
        return Vec::new();
    };
    state
        .ready
        .iter()
        .filter(|w| {
            chosen.contains(&w.machine_id)
                && loom
                    .peers
                    .iter()
                    .any(|p| p.machine_id == w.machine_id && !p.online)
                && env.rpc_open(&w.peer.node_id)
        })
        .cloned()
        .collect()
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
    /// The head this machine holds a connection to (`LanEnv::hold_head`); it follows the role.
    held: Option<EndpointId>,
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
                split_internet: false,
                model: None,
                chosen: None,
                loaded_print: None,
                ready: Vec::new(),
                told: HashSet::new(),
                alone_failed: None,
                heal_from: HashSet::new(),
                last_heal: None,
            })),
            armed: None,
            reload: None,
            held: None,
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
        let split_internet = loom.network == NetworkMode::Internet && loom.layout == Layout::Split;
        let (chosen, alone_ok, held) = {
            let mut state = lock(&self.state);
            state.split_internet = split_internet;
            state.model = Some(model.clone());
            // The set the head loaded, which a refusal may have refilled from its standbys.
            if split_internet && let Some(print) = state.loaded_print.take() {
                self.armed = Some(print);
            }
            state.cap_pct = loom.config.gpu_cap_pct;
            if let Some(head) = &state.head {
                head.proc
                    .throttle()
                    .set(state.cap_pct, self.meter.in_flight() > 0);
            }
            // A new given tries alone again.
            if state.alone_failed != Some(half_gb(loom.config.memory_gb)) {
                state.alone_failed = None;
            }
            let held = held_workers(&state, loom, self.env.as_ref());
            (state.chosen.clone(), state.alone_failed.is_none(), held)
        };
        if matches!(gate, Gate::Pause { .. }) {
            self.halt(Current::Paused).await;
            return;
        }
        let me = self.env.machine_id();
        let role = if split_internet {
            split_role(
                loom,
                me,
                model_ready,
                model.memory_gb,
                chosen.as_deref(),
                alone_ok,
                &held,
            )
        } else {
            lan_role(loom, me, model_ready)
        };
        let print = match &role {
            // Short, or not loaded yet: a member that becomes ready later must re-arm, or the head
            // keeps probing only the members it armed with.
            LanRole::Head { workers, standby } if split_internet && chosen.is_none() => {
                let head = SplitMember {
                    machine_id: me.to_owned(),
                    given_gb: loom.config.memory_gb,
                };
                unloaded_print(&head, workers, standby, &loom.model_id)
            }
            _ => fingerprint(loom, &role),
        };
        match role {
            LanRole::Idle { reason } => self.halt(Current::Idle(reason)).await,
            LanRole::Worker { head } => {
                self.leave_head().await;
                self.run_worker(head.node_id).await;
                if split_internet {
                    if self.held != Some(head.node_id) {
                        self.env.hold_head(&head);
                        self.held = Some(head.node_id);
                    }
                } else {
                    self.release_hold();
                }
            }
            LanRole::Head { workers, standby } => {
                self.release_hold();
                let worker = lock(&self.state).worker.take();
                stop_worker(worker).await;
                if split_internet {
                    lock(&self.state).ready = workers.iter().chain(&standby).cloned().collect();
                }
                if self.armed != Some(print) {
                    self.arm(print, loom, model, workers, standby.clone(), split_internet);
                }
                if split_internet {
                    self.tell_new_standby(standby);
                }
            }
        }
    }

    /// While the head serves a loaded set, every ready member outside it hears once that it stands by;
    /// a member that left the standby list is told again when it comes back.
    fn tell_new_standby(&self, standby: Vec<LanWorker>) {
        let epoch = {
            let mut state = lock(&self.state);
            if state.chosen.is_none() || state.reloading {
                return;
            }
            state
                .told
                .retain(|id| standby.iter().any(|w| &w.machine_id == id));
            state.epoch
        };
        tell_standby(&self.env, &self.state, epoch, &self.loom_id, standby);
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
                Some(worker) => {
                    let let_go = (worker.layers.is_some() || worker.output)
                        && worker
                            .pipes
                            .closed_for(head_gone_after(state.split_internet));
                    match (worker.health, worker.layers) {
                        (Proc::Ready, _) if worker.standby => (
                            LoomState::Idle,
                            None,
                            false,
                            Some(reasons::STANDING_BY.into()),
                        ),
                        (Proc::Ready, _) if let_go => (
                            LoomState::Idle,
                            None,
                            false,
                            Some(reasons::WAITING_FOR_HEAD.into()),
                        ),
                        (Proc::Ready, Some(layers)) => {
                            (LoomState::Serving, Some(layers), false, None)
                        }
                        // A worker an older head gave too little for a repeating layer holds just
                        // the output layer. Only a head leaving it on its last worker sets it: an
                        // older app, the dev override, or a model whose table can't be read.
                        (Proc::Ready, None) if worker.output => {
                            (LoomState::Serving, None, false, None)
                        }
                        (Proc::Ready, None) => (LoomState::Idle, None, false, None),
                        (other, _) => {
                            let (s, error) = other.unready();
                            (s, None, false, error)
                        }
                    }
                }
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
    /// while paused or without a ready `rpc-server`. A split internet loom's worker pre-seeds an
    /// assignment's layers before it answers (once per layer set); a standby notice is answered and
    /// ends there. The future doesn't borrow the runner, so a long-lived stream never holds it.
    pub fn on_rpc_stream(
        &self,
        hello: Hello,
        s: BiStream,
    ) -> impl Future<Output = Result<(), String>> + Send + use<E> {
        let admitted = {
            let mut guard = lock(&self.state);
            let state = &mut *guard;
            let working = state.current == Current::Worker;
            match state.worker.as_mut() {
                // A notice doesn't use the rpc-server, so it is taken while that still starts.
                Some(worker) if working && hello.standby => {
                    worker.standby = true;
                    worker.layers = None;
                    worker.output = false;
                    Ok(None)
                }
                Some(worker) if working && worker.health == Proc::Ready => {
                    let assigned = hello.layers.is_some() || hello.output;
                    let seed = match &state.model {
                        Some(model) if state.split_internet && assigned => {
                            worker.standby = false;
                            worker.layers = hello.layers;
                            worker.output = hello.output;
                            let set = LayerSet {
                                layers: hello
                                    .layers
                                    .map_or_else(Vec::new, |[a, b]| (a..=b).collect()),
                                output: hello.output,
                            };
                            Some((worker.seeded.clone(), model.clone(), set))
                        }
                        _ => {
                            if hello.layers.is_some() {
                                worker.layers = hello.layers;
                            }
                            None
                        }
                    };
                    // A probe (no layers) isn't the head using this worker.
                    let pipe = assigned.then(|| worker.pipes.open());
                    Ok(Some((worker.port, worker.traffic.clone(), seed, pipe)))
                }
                _ => Err(reasons::NOT_SERVING.to_owned()),
            }
        };
        let env = self.env.clone();
        let loom_id = self.loom_id.clone();
        async move {
            let Some((port, traffic, seed, _pipe)) = admitted? else {
                let mut s = s;
                return accept_hello(&mut s).await.map_err(|e| e.to_string());
            };
            if let Some((seeded, model, set)) = seed {
                // Concurrent streams of one tunnel wait here instead of seeding again.
                let mut seeded = seeded.lock().await;
                if seeded.as_ref() != Some(&set) {
                    match env.preseed(&model, set.clone()).await {
                        Ok(()) => *seeded = Some(set),
                        Err(e) => log::warn!("lan loom {loom_id}: pre-seed failed: {e:#}"),
                    }
                }
            }
            let mut s = s;
            accept_hello(&mut s).await.map_err(|e| e.to_string())?;
            pipe_metered(s, port, traffic)
                .await
                .map_err(|e| e.to_string())
        }
    }

    /// Drops the hold on the head, if there is one.
    fn release_hold(&mut self) {
        if self.held.take().is_some() {
            self.env.release_head();
        }
    }

    /// Aborts a pending reload and stops both processes (the head's tunnels go with it).
    async fn halt(&mut self, current: Current) {
        self.release_hold();
        self.reload = None;
        self.armed = None;
        let (head, worker) = {
            let mut state = lock(&self.state);
            state.epoch += 1;
            state.current = current;
            state.reloading = false;
            state.short = None;
            state.forget_set();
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
            state.forget_set();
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
        standby: Vec<LanWorker>,
        split_internet: bool,
    ) {
        self.armed = Some(print);
        let (epoch, alone_ok) = {
            let mut state = lock(&self.state);
            state.epoch += 1;
            state.current = Current::Head;
            state.reloading = true;
            state.short = None;
            (state.epoch, state.alone_failed.is_none())
        };
        let job = Reload {
            loom_id: self.loom_id.clone(),
            head: SplitMember {
                machine_id: self.env.machine_id().to_owned(),
                given_gb: loom.config.memory_gb,
            },
            workers,
            standby,
            alone_ok,
            split_internet,
            model: model.clone(),
            output: None,
            healing: false,
            closed: Vec::new(),
            skip_closed: false,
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
                    // A new head assigns its own layers. A seed still running for the old head
                    // finishes into the dropped memo, and the old head's pipes into the dropped
                    // count.
                    worker.head = head;
                    worker.layers = None;
                    worker.output = false;
                    worker.standby = false;
                    worker.seeded = Arc::default();
                    worker.pipes = Arc::default();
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
            output: false,
            standby: false,
            seeded: Arc::default(),
            pipes: Arc::default(),
            traffic,
            throttle: AbortOnDrop(throttle),
        });
        drop(state);
        tokio::spawn(watch(self.state.clone(), id, rx, None));
    }
}

/// What a head reload splits, as it was when armed; a split internet loom's `pick_set` replaces
/// `workers` and `standby` before each reload.
struct Reload {
    loom_id: String,
    head: SplitMember,
    workers: Vec<LanWorker>,
    /// The ready members outside the chosen set, in `rank` order: they refill the set when a worker
    /// refuses. Empty for a lan loom.
    standby: Vec<LanWorker>,
    /// False once the head failed alone (`State.alone_failed`): it takes a worker even when it covers
    /// the model.
    alone_ok: bool,
    /// An internet loom with the split layout (not `loom.is_split()`, which a lan loom is too): its
    /// workers get llama.cpp's exact layers and are refilled from `standby`.
    split_internet: bool,
    model: CatalogueModel,
    /// The tensor the head keeps, read at the top of `head_loop`; `None` leaves it on the last worker.
    output: Option<OutputTensor>,
    /// This reload is a heal: nobody may heal what it loads, so the worst case is one wasted reload.
    healing: bool,
    /// The chosen workers found closed, by a tick or after a crash, for this reload only.
    closed: Vec<String>,
    /// A tick found them, so `pick_set` skips them while the rest can serve. After a crash the pick
    /// still reads them: a path change exits `llama-server` too, and a new dial may be all they need.
    skip_closed: bool,
}

impl Reload {
    /// The layers llama.cpp gives each of `n` workers of a split internet loom under `plan`: worker `i`
    /// is `-dev` device `i`, after the head's GPU when it has one.
    fn worker_sets(&self, plan: &SplitPlan, head_has_gpu: bool, n: usize) -> Vec<LayerSet> {
        (0..n)
            .map(|i| {
                let device = i + usize::from(head_has_gpu);
                let mut set =
                    device_layers(self.model.layers, plan.ngl, &plan.tensor_split, device);
                // The `-ot` of the head overrides the placement `-ts` gives the output.
                set.output &= self.output.is_none();
                set
            })
            .collect()
    }

    /// The head's own layers under `plan`, as the status reports them: up to the first layer a worker
    /// holds (a split internet loom), or the plan's first range (a lan loom).
    fn head_range(&self, plan: &SplitPlan, head_has_gpu: bool, n: usize) -> [u32; 2] {
        if !self.split_internet {
            return plan.ranges[0].1;
        }
        let first = self
            .worker_sets(plan, head_has_gpu, n)
            .iter()
            .filter_map(|set| set.layers.first().copied())
            .min();
        match first {
            Some(first) => [0, first.saturating_sub(1)],
            None => [0, self.model.layers.saturating_sub(1)],
        }
    }

    /// The workers to probe after a load: none on a split internet loom, whose load covers the model,
    /// so its set stays as it is.
    fn probe_after(&self, loaded: &[LanWorker]) -> Vec<LanWorker> {
        if self.split_internet {
            Vec::new()
        } else {
            self.left_out(loaded)
        }
    }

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
        // The head's share leaves room for the output tensor. Only the share: the set's total, so
        // `short` and the fingerprint, doesn't change when the tensor moves inside it.
        let head = SplitMember {
            given_gb: self.head.given_gb
                - self.output.map_or(0.0, |output| output.nbytes as f64 / 1e9),
            ..self.head.clone()
        };
        plan_split(self.model.layers, &head, head_has_gpu, &members)
    }

    fn short(&self, workers: &[LanWorker]) -> Option<u32> {
        memory_short_gb(self.model.memory_gb, &self.givens(workers))
    }

    /// The armed workers that aren't in `open`, and the closed ones among the standbys: if this goes
    /// short, no `apply` may come, so the probes are all that can bring them back.
    fn left_out(&self, open: &[LanWorker]) -> Vec<LanWorker> {
        let closed = self
            .standby
            .iter()
            .filter(|w| self.closed.contains(&w.machine_id));
        self.workers
            .iter()
            .chain(closed)
            .filter(|w| !open.iter().any(|o| o.machine_id == w.machine_id))
            .cloned()
            .collect()
    }
}

/// A head's reloads, until the next arm, pause or stop. The first runs after the 5 s debounce. Another
/// follows (debounced too) when the head's process crashes while it has workers: a worker that paused
/// or left takes its RPC device with it, and the head's fingerprint can't see a pause. A split internet
/// head alone whose process crashes before it was ever ready couldn't load the model: it takes a worker
/// on that reload, and any later crash is supervision's until supervision gives up; then, with a member
/// ready, it takes a worker the same way. And one runs at once when a worker the last reload left out
/// accepts a probe (after 30 s, doubling up to 8 min); a worker that keeps refusing never stops the
/// running head. A split internet head with workers also looks at its set every `SET_TICK`
/// (`check_set`). It picks its set again before each of these (`pick_set`). Everything here runs in the
/// task `LanRunner.reload` holds, so an arm, a pause, a stop or leaving the head ends a wait at once,
/// the debounce and the settle alike.
async fn head_loop<E: LanEnv + 'static>(
    env: Arc<E>,
    state: Shared,
    epoch: u64,
    job: Reload,
    meter: Arc<LoadMeter>,
) {
    let mut job = job;
    job.output = env.output_tensor(&job.model).await;
    let mut debounce = true;
    let mut retry = RETRY_FIRST;
    let mut crash_resplits = 0;
    loop {
        if debounce {
            tokio::time::sleep(DEBOUNCE).await;
        }
        if job.split_internet {
            pick_set(&env, &state, &mut job).await;
        }
        let (head, left_out) = match reload(&env, &state, epoch, &job, &meter).await {
            Reloaded::Superseded => return,
            Reloaded::NoPort => {
                tokio::time::sleep(retry).await;
                retry = (retry * 2).min(RETRY_MAX);
                debounce = false;
                continue;
            }
            Reloaded::Short { left_out } => {
                if !job.closed.is_empty() {
                    rearm_for_anyone(&state, epoch, &job);
                }
                (None, left_out)
            }
            Reloaded::Spawned { id, lost, left_out } => (Some((id, lost)), left_out),
        };
        job.healing = false;
        job.closed.clear();
        job.skip_closed = false;
        if left_out.is_empty() {
            retry = RETRY_FIRST;
            // Nobody to probe, and no head to watch (a lan head alone, or short with every worker):
            // only a new fingerprint changes anything.
            if !matches!(head, Some((_, Some(_)))) {
                return;
            }
        }
        // Off with a probe to run, which only a short head has: the probe's sleep below starts over on
        // every turn of this loop, so a tick beside it would stop it ever firing. The tick's own
        // deadline outlives the turns, so a crash that stays in this loop doesn't push it back.
        let ticking = job.split_internet && head.is_some() && !job.workers.is_empty();
        let mut next_tick = Instant::now() + SET_TICK;
        let mut due_ticks: u32 = 0;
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
                    let alone = job.split_internet && job.workers.is_empty();
                    let (was_ready, gave_up, takes_worker) = {
                        let mut guard = lock(&state);
                        let state = &mut *guard;
                        let Some(current) = state
                            .head
                            .as_ref()
                            .filter(|h| state.epoch == epoch && h.id == *id)
                        else {
                            return;
                        };
                        let was_ready = current.was_ready;
                        let gave_up = current.health == Proc::GaveUp;
                        // `reloading` in this loop is `watch`'s: it gave up with a member ready. Or the
                        // process never got ready, the first time.
                        let takes_worker = state.reloading
                            || (alone && !was_ready && state.alone_failed.is_none());
                        // Gave up with nobody ready: `error` stands, and a member that turns ready
                        // re-arms it with a worker.
                        if takes_worker || (alone && gave_up) {
                            state.alone_failed = Some(half_gb(job.head.given_gb));
                            state.chosen = None;
                        }
                        (was_ready, gave_up, takes_worker)
                    };
                    if takes_worker {
                        // The next pick takes a worker.
                        job.alone_ok = false;
                        let failed = if gave_up {
                            "keeps stopping"
                        } else {
                            "couldn't load the model"
                        };
                        log::info!(
                            "lan loom {}: the head {failed} alone, splitting",
                            job.loom_id
                        );
                        debounce = true;
                        break;
                    }
                    // A crash after it was ready that supervision hasn't given up on, or a second
                    // failure: supervision has it.
                    if alone {
                        continue;
                    }
                    if was_ready {
                        crash_resplits = 0;
                    }
                    if crash_resplits < CRASH_RESPLITS {
                        crash_resplits += 1;
                        // A worker's closed connection can crash the process before a tick sees it.
                        job.closed = closed_workers(env.as_ref(), &lock(&state));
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
                () = tokio::time::sleep_until(next_tick), if ticking => {
                    next_tick = Instant::now() + SET_TICK;
                    match check_set(env.as_ref(), &state, epoch, &job, &meter, &mut due_ticks) {
                        SetCheck::Keep => {}
                        SetCheck::Closed(workers) => {
                            job.closed = workers;
                            job.skip_closed = true;
                            debounce = false;
                            break;
                        }
                        SetCheck::Heal => {
                            job.healing = true;
                            debounce = false;
                            break;
                        }
                    }
                }
            }
        }
        if !begin_resplit(&state, epoch) {
            return;
        }
    }
}

/// The chosen workers in `ready` whose RPC connection closed.
fn closed_workers<E: LanEnv>(env: &E, state: &State) -> Vec<String> {
    let Some(chosen) = &state.chosen else {
        return Vec::new();
    };
    state
        .ready
        .iter()
        .filter(|w| chosen.contains(&w.machine_id) && !env.rpc_open(&w.peer.node_id))
        .map(|w| w.machine_id.clone())
        .collect()
}

/// What a `SET_TICK` found.
enum SetCheck {
    Keep,
    /// These chosen workers' connections closed: that `llama-server` has already lost the device, so
    /// this reload runs at once, even mid-request.
    Closed(Vec<String>),
    /// A relayed worker can go, and the loom is idle: the reload picks among everyone ready, since it
    /// is already paid.
    Heal,
}

/// One tick of a split internet head with workers. `due_ticks` counts the ticks in a row `heal_due`
/// held. A heal needs the process ready for `HEAL_AFTER` and no request in flight.
fn check_set<E: LanEnv>(
    env: &E,
    state: &Mutex<State>,
    epoch: u64,
    job: &Reload,
    meter: &LoadMeter,
    due_ticks: &mut u32,
) -> SetCheck {
    let mut state = lock(state);
    if state.epoch != epoch || state.reloading {
        return SetCheck::Keep;
    }
    let Some(chosen) = state.chosen.as_ref().filter(|c| !c.is_empty()) else {
        return SetCheck::Keep;
    };
    let closed = closed_workers(env, &state);
    if !closed.is_empty() {
        log::info!(
            "lan loom {}: the RPC connection to {} closed, splitting again",
            job.loom_id,
            closed.join(", ")
        );
        return SetCheck::Closed(closed);
    }
    let read = |w: &LanWorker| w.candidate(env.link(&w.peer.node_id));
    let loaded: Vec<Candidate> = members_named(&state.ready, chosen)
        .iter()
        .map(read)
        .collect();
    let others = state
        .ready
        .iter()
        .filter(|w| state.heal_from.contains(&w.machine_id));
    let eligible: Vec<Candidate> = loaded.iter().cloned().chain(others.map(read)).collect();
    let (model_gb, head_gb) = (job.model.memory_gb, job.head.given_gb);
    *due_ticks = if heal_due(model_gb, head_gb, job.alone_ok, &loaded, &eligible) {
        *due_ticks + 1
    } else {
        0
    };
    // A loading process has no request in flight either, and a heal would throw the load away.
    let settled = state
        .head
        .as_ref()
        .filter(|h| h.health == Proc::Ready)
        .and_then(|h| h.ready_at)
        .is_some_and(|at| at.elapsed() >= HEAL_AFTER);
    let spaced = state.last_heal.is_none_or(|at| at.elapsed() >= HEAL_GAP);
    if *due_ticks < HEAL_TICKS || !settled || !spaced || meter.in_flight() > 0 {
        return SetCheck::Keep;
    }
    state.last_heal = Some(Instant::now());
    log::info!(
        "lan loom {}: a member can take over from a relayed worker, choosing again",
        job.loom_id
    );
    SetCheck::Heal
}

/// A reload that followed a closed connection went short. The worker it lost may be the one thing that
/// makes the set whole, and its print is the one `armed` already holds, so its return wouldn't re-arm
/// anything: it would wait for a probe, up to `RETRY_MAX`. This has the next `apply` re-arm for any
/// ready member, and do nothing while nobody is, so the probes go on.
fn rearm_for_anyone(state: &Mutex<State>, epoch: u64, job: &Reload) {
    let mut state = lock(state);
    if state.epoch == epoch {
        state.loaded_print = Some(head_print(&job.head, &[], &job.model.id));
    }
}

/// Each of `ids` with the link `read` holds for it.
fn linked<'a>(read: &[Candidate], ids: &'a [String]) -> Vec<(&'a str, PeerLink)> {
    ids.iter()
        .filter_map(|id| {
            let found = read.iter().find(|c| &c.machine_id == id)?;
            Some((id.as_str(), found.link))
        })
        .collect()
}

/// Chooses a split internet loom's workers for the coming reload from who is ready now, by their
/// links, and logs the pick. With no real choice (no worker needed, or nobody spare) it dials nobody
/// and doesn't wait. Otherwise it dials each ready member on the key the tunnels reuse and, for at most
/// `LINK_SETTLE`, reads the paths again each `LINK_READ_EVERY` and whenever the dials end, until every
/// worker it would pick reads direct: a relayed member that may never go direct, or a dial that hangs,
/// doesn't hold up a pick that doesn't need it. Any reading can be momentary, and a member that refuses
/// can read direct for an instant: the tunnels find that out, and the standbys refill the set.
///
/// A healing pick reads once, with no dial and no wait: it just read 4 ticks in a row, and a request
/// that starts during a settle would be cut. A member never dialled reads unknown and ranks last.
///
/// With `job.skip_closed`, a tick found `job.closed`. While the rest can serve, this pick skips them
/// and they end the standby list, so the refill reaches them, `tell_standby` dials them again and
/// `heal_from` holds them. When the rest can't serve, it keeps them and the reload dials them: going
/// short would leave nothing to wake the head if their presence never changed, as only a change brings
/// an `apply`.
///
/// The dials live in this future, so they end when it returns, before `reload` opens a tunnel that
/// could race one for the connection (`Transport::connection` has no per-key lock, and `link` reads the
/// later one), and also when the task is aborted.
async fn pick_set<E: LanEnv + 'static>(env: &Arc<E>, state: &Shared, job: &mut Reload) {
    let everyone = lock(state).ready.clone();
    let (skipped, rest): (Vec<LanWorker>, Vec<LanWorker>) = everyone
        .iter()
        .cloned()
        .partition(|w| job.skip_closed && job.closed.contains(&w.machine_id));
    let skipping = job.short(&rest).is_none() && (job.alone_ok || !rest.is_empty());
    let ready = if skipping { rest } else { everyone.clone() };
    let (model_gb, head_gb, alone_ok) = (job.model.memory_gb, job.head.given_gb, job.alone_ok);
    let choose = |read: &[Candidate]| choose_set(model_gb, head_gb, read, None, alone_ok);
    let read_links = || -> Vec<Candidate> {
        ready
            .iter()
            .map(|w| w.candidate(env.link(&w.peer.node_id)))
            .collect()
    };
    let unread: Vec<Candidate> = ready
        .iter()
        .map(|w| w.candidate(PeerLink::Unknown))
        .collect();
    let mut pick = choose(&unread);
    // What the log names, also for a member this pick doesn't dial: its connection may be open.
    let mut read = read_links();
    if job.healing {
        pick = choose(&read);
    } else if !pick.workers.is_empty() && !pick.standby.is_empty() {
        let deadline = Instant::now() + LINK_SETTLE;
        let dials = join_all(ready.iter().map(|w| env.dial(&w.peer)));
        tokio::pin!(dials);
        let mut dialing = true;
        loop {
            let wait = LINK_READ_EVERY.min(deadline.saturating_duration_since(Instant::now()));
            tokio::select! {
                _ = &mut dials, if dialing => dialing = false,
                () = tokio::time::sleep(wait) => {}
            }
            read = read_links();
            pick = choose(&read);
            let all_direct = linked(&read, &pick.workers)
                .iter()
                .all(|(_, link)| matches!(link, PeerLink::Direct { .. }));
            if all_direct || Instant::now() >= deadline {
                break;
            }
        }
    }
    if skipping {
        read.extend(
            skipped
                .iter()
                .map(|w| w.candidate(env.link(&w.peer.node_id))),
        );
        pick.standby
            .extend(skipped.iter().map(|w| w.machine_id.clone()));
    }
    log::info!(
        "{}",
        chose_line(
            &job.loom_id,
            &linked(&read, &pick.workers),
            &linked(&read, &pick.standby),
        )
    );
    job.workers = members_named(&everyone, &pick.workers);
    job.standby = members_named(&everyone, &pick.standby);
}

/// How a reload ended.
enum Reloaded {
    /// A newer arm, a pause or a stop took over.
    Superseded,
    /// The head runs as `id`. `lost` (with workers, or on a split internet loom) is notified when its
    /// process crashes; `left_out` are the armed workers it couldn't reach.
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
    let left_out = job.probe_after(&workers);
    let range = job.head_range(&plan, gpu.is_some(), workers.len());
    let port = match free_loopback_port() {
        Ok(port) => port,
        Err(e) => {
            log::warn!("lan loom {}: no port for llama-server: {e}", job.loom_id);
            return Reloaded::NoPort;
        }
    };
    let mut extra = Vec::new();
    extra.extend(output_on_head_args(
        job.output,
        gpu.as_deref(),
        !tunnels.ports.is_empty(),
    ));
    if let Some(output) = job.output.filter(|_| !extra.is_empty()) {
        log::info!("{}", head_keeps_line(&job.loom_id, output));
    }
    extra.extend(no_state_saves_args(
        job.split_internet,
        !tunnels.ports.is_empty(),
    ));
    let swa_full = swa_full_args(
        job.split_internet,
        !tunnels.ports.is_empty(),
        env.swa_full(),
    );
    if !swa_full.is_empty() {
        log::info!(
            "lan loom {}: SHARELOOM_SPLIT_SWA_FULL runs the head with --swa-full",
            job.loom_id
        );
    }
    extra.extend(swa_full);
    extra.extend(alone_cache_args(
        job.split_internet,
        !tunnels.ports.is_empty(),
    ));
    let args = LlamaServerArgs {
        model: env.model_path(&job.model),
        port,
        api_key: launch_key(),
        ngl: plan.ngl,
        rpc: tunnels.ports.clone(),
        devices: gpu.into_iter().chain(names).collect(),
        tensor_split: plan.tensor_split,
        extra,
    };
    let (events, rx) = mpsc::channel(16);
    // Before the first `set`, so no request start or end is missed.
    let busy = meter.watch();
    let lost = (!workers.is_empty() || job.split_internet).then(|| Arc::new(Notify::new()));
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
            ready_at: None,
            port,
            range,
            tunnels,
            throttle: AbortOnDrop(throttle),
        });
        guard.reloading = false;
        if job.split_internet {
            guard.note_load(job, &workers);
            if workers.is_empty() && guard.alone_failed.is_some() {
                // A head that failed alone and still has nobody isn't a loaded set: an arrival re-arms
                // it through `unloaded_print`, here over every ready member, as the next `apply`
                // computes it, or members that refuse would reload it on every `apply`.
                guard.chosen = None;
                guard.loaded_print = Some(unloaded_print(
                    &job.head,
                    &job.workers,
                    &job.standby,
                    &job.model.id,
                ));
            } else {
                guard.chosen = Some(workers.iter().map(|w| w.machine_id.clone()).collect());
                guard.loaded_print = Some(head_print(&job.head, &workers, &job.model.id));
            }
            guard.told.clear();
        }
        id
    };
    tokio::spawn(watch(state.clone(), id, rx, lost.clone()));
    if job.split_internet {
        // A refill moved some standbys into the set: a notice would clear their layers.
        let standby = job
            .standby
            .iter()
            .filter(|s| !workers.iter().any(|w| w.machine_id == s.machine_id))
            .cloned()
            .collect();
        tell_standby(env, state, epoch, &job.loom_id, standby);
    }
    Reloaded::Spawned { id, lost, left_out }
}

/// Tells each of `members` not told yet that it stands by: a tunnel whose `Hello` is a standby notice,
/// closed once the member answered (`open_tunnel` awaits its reply). Each dial runs in a task of its
/// own, never awaited by `apply` or a reload: an internet dial can take long. A member that refuses or
/// doesn't answer stays told; it hears again only after it left the standby list and came back.
fn tell_standby<E: LanEnv + 'static>(
    env: &Arc<E>,
    state: &Mutex<State>,
    epoch: u64,
    loom_id: &str,
    members: Vec<LanWorker>,
) {
    let members: Vec<LanWorker> = {
        let mut state = lock(state);
        if state.epoch != epoch {
            return;
        }
        members
            .into_iter()
            .filter(|m| state.told.insert(m.machine_id.clone()))
            .collect()
    };
    for member in members {
        let env = env.clone();
        let loom_id = loom_id.to_owned();
        let hello = Hello {
            v: HELLO_V,
            loom_id: loom_id.clone(),
            engine: ENGINE_BUILD.into(),
            layers: None,
            output: false,
            standby: true,
        };
        tokio::spawn(async move {
            let name = &member.machine_id;
            // Only a split internet loom has standbys.
            let timeout = tunnel_timeout(true);
            match tokio::time::timeout(timeout, env.open_tunnel(&member.peer, hello)).await {
                Ok(Ok(port)) => {
                    env.close_tunnel(port);
                    log::info!("lan loom {loom_id}: {name} stands by");
                }
                Ok(Err(e)) => log::info!("lan loom {loom_id}: {name} not told it stands by: {e}"),
                Err(_) => log::info!(
                    "lan loom {loom_id}: {name} not told it stands by: no tunnel within {} s",
                    timeout.as_secs()
                ),
            }
        });
    }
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
    state.forget_set();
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
            output: false,
            standby: false,
        };
        tokio::time::timeout(
            tunnel_timeout(job.split_internet),
            env.open_tunnel(&worker.peer, hello),
        )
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
/// within `tunnel_timeout` are left out and the rest split once more, their tunnels reopened for their new
/// layers; a worker that fails that second round is left out without reopening the others. Returns
/// the plan, the open tunnels and the workers they reach, in split order. A split internet loom works
/// as `open_split_internet` does instead.
async fn open_split<E: LanEnv + 'static>(
    env: &Arc<E>,
    job: &Reload,
    head_has_gpu: bool,
) -> (SplitPlan, Tunnels, Vec<LanWorker>) {
    let mut workers = job.workers.clone();
    workers.sort_by(|a, b| a.machine_id.cmp(&b.machine_id));
    if job.split_internet {
        return open_split_internet(env, job, head_has_gpu, workers).await;
    }
    let mut resplit = true;
    loop {
        let plan = job.split(head_has_gpu, &workers);
        let (tunnels, open) = open_tunnels(env, job, &workers, &plan, head_has_gpu).await;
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

/// A split internet loom's steps 1–2: every round opens the tunnels of its whole set with that set's
/// plan, so each worker's `Hello` carries the layers llama.cpp will give it (it pre-seeds them). After
/// a round in which some worker refused, the survivors are refilled from the standbys in order while
/// the set falls short of the model, or is empty after a failed alone load, and split again in
/// machine-id order; a set still short is returned without tunnels. Every round drops a refusing
/// worker and each standby is used once, so the rounds end; an empty set runs alone.
async fn open_split_internet<E: LanEnv + 'static>(
    env: &Arc<E>,
    job: &Reload,
    head_has_gpu: bool,
    mut workers: Vec<LanWorker>,
) -> (SplitPlan, Tunnels, Vec<LanWorker>) {
    let mut standby = job.standby.iter();
    loop {
        let plan = job.split(head_has_gpu, &workers);
        if workers.is_empty() {
            return (plan, Tunnels::new(env), workers);
        }
        let (tunnels, open) = open_tunnels(env, job, &workers, &plan, head_has_gpu).await;
        if open.len() == workers.len() {
            return (plan, tunnels, open);
        }
        // This round's tunnels close here.
        drop(tunnels);
        workers = open;
        while job.short(&workers).is_some() || (workers.is_empty() && !job.alone_ok) {
            let Some(next) = standby.next() else { break };
            workers.push(next.clone());
        }
        // `plan_split` orders its members by machine id, and `--rpc` and `-dev` follow `workers`.
        workers.sort_by(|a, b| a.machine_id.cmp(&b.machine_id));
        // Short even with every standby: the reload stops there, so no worker pre-seeds for it.
        if job.short(&workers).is_some() {
            return (
                job.split(head_has_gpu, &workers),
                Tunnels::new(env),
                workers,
            );
        }
    }
}

/// Opens every worker's tunnel at once. Each port joins the returned `Tunnels` as soon as it opens,
/// so an aborted reload closes it too.
async fn open_tunnels<E: LanEnv + 'static>(
    env: &Arc<E>,
    job: &Reload,
    workers: &[LanWorker],
    plan: &SplitPlan,
    head_has_gpu: bool,
) -> (Tunnels, Vec<LanWorker>) {
    let assigned: Vec<(Option<[u32; 2]>, bool)> = if job.split_internet {
        job.worker_sets(plan, head_has_gpu, workers.len())
            .iter()
            .map(|set| (range_of(set), set.output))
            .collect()
    } else {
        plan.ranges[1..]
            .iter()
            .map(|&(_, range)| (Some(range), false))
            .collect()
    };
    let timeout = tunnel_timeout(job.split_internet);
    let mut opening: FuturesUnordered<_> = workers
        .iter()
        .zip(assigned)
        .enumerate()
        .map(|(i, (worker, (layers, output)))| {
            let hello = Hello {
                v: HELLO_V,
                loom_id: job.loom_id.clone(),
                engine: ENGINE_BUILD.into(),
                layers,
                output,
                standby: false,
            };
            let open = tokio::time::timeout(timeout, env.open_tunnel(&worker.peer, hello));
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
                "lan loom {}: {name} left out: no tunnel within {} s",
                job.loom_id,
                timeout.as_secs()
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
/// crash (`Restarting`, `GaveUp`) also notifies `lost`, and supervision's `GaveUp` on a head alone starts
/// its re-split while a member is ready.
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
            if health == Proc::Ready {
                head.ready_at = Some(Instant::now());
            }
            // A head alone that gave up takes a worker while a member is ready (`head_loop`). `status`
            // reads under this lock, so `error` never shows first: `decideHead` would release on it,
            // and a smaller head would hand back to this one, to load alone and crash again. Only a
            // split internet head has a `chosen` set, and it is `None` once the head failed alone.
            let loaded_alone = state.chosen.as_ref().is_some_and(Vec::is_empty);
            if health == Proc::GaveUp && loaded_alone && !state.ready.is_empty() {
                state.reloading = true;
            }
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

/// Caps the worker's `rpc-server` at the loom's GPU cap while tunnel bytes flowed within the
/// `traffic_window`.
async fn throttle_worker(state: Shared, id: u64, traffic: Arc<Traffic>) {
    let mut applied = None;
    loop {
        tokio::time::sleep(THROTTLE_EVERY).await;
        let state = lock(&state);
        let Some(worker) = state.worker.as_ref().filter(|w| w.id == id) else {
            return;
        };
        let window = traffic_window(state.split_internet);
        let wanted = (state.cap_pct, traffic.flowed_within(window));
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

    use std::collections::{HashMap, HashSet};
    use std::net::SocketAddr;
    use std::sync::atomic::AtomicU16;

    use iroh::endpoint::{Connection, presets};
    use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, SecretKey};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use crate::runtime::catalogue;
    use crate::runtime::gate::DRAIN_SECS;
    use crate::runtime::sidecar::{
        BackoffPolicy, Health, ProcSpec, bind_just_freed, inherited_env,
    };
    use crate::runtime::transport::{HelloReply, OpenError, read_frame, write_frame};
    use crate::runtime::types::{HeadRef, Layout, ModelConfig, NetworkMode, Peer, RunWhen};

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
            ready: true,
        }
    }

    /// This machine gives 16 GB.
    fn lan_loom(head: Option<&str>, peers: Vec<Peer>) -> RuntimeLoom {
        RuntimeLoom {
            loom_id: LOOM.into(),
            network: NetworkMode::Lan,
            layout: Layout::Split,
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

    /// A split internet loom; this machine gives 16 GB, as in `lan_loom`.
    fn split_loom(head: Option<&str>, peers: Vec<Peer>) -> RuntimeLoom {
        RuntimeLoom {
            network: NetworkMode::Internet,
            layout: Layout::Split,
            ..lan_loom(head, peers)
        }
    }

    fn ids(names: &[&str]) -> Vec<String> {
        names.iter().map(|&n| n.to_owned()).collect()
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
        /// When each of `heads` spawned.
        head_spawned: Vec<Instant>,
        workers: Vec<RpcServerArgs>,
        /// Every pre-seed, as `(model id, layer set, when)`.
        preseeded: Vec<(String, LayerSet, Instant)>,
        /// Every head held, in order.
        holds: Vec<EndpointId>,
        releases: usize,
        /// While set, `spawn_head` binds no listener: the process never reads as ready, so a test can
        /// kill it before it was.
        heads_unready: bool,
        /// While set, `spawn_head` supervises with this policy, so a test can reach a give-up quickly.
        head_policy: Option<BackoffPolicy>,
        /// Each member's path; a member not listed reads `Direct { rtt_ms: 10 }`.
        links: HashMap<EndpointId, PeerLink>,
        /// Every dial, in order.
        dials: Vec<EndpointId>,
        /// The members whose dials never finish.
        dials_hang: HashSet<EndpointId>,
        /// The hanging dials still running: one the runner dropped no longer counts.
        hanging: usize,
        /// The members whose RPC connection closed.
        rpc_closed: HashSet<EndpointId>,
    }

    type SharedCalls = Arc<Mutex<Calls>>;

    fn calls(c: &SharedCalls) -> MutexGuard<'_, Calls> {
        c.lock().unwrap()
    }

    /// A hanging dial, counted in `Calls.hanging` until the runner drops it.
    struct HangingDial(SharedCalls);

    impl HangingDial {
        fn new(log: SharedCalls) -> HangingDial {
            calls(&log).hanging += 1;
            HangingDial(log)
        }
    }

    impl Drop for HangingDial {
        fn drop(&mut self) {
            calls(&self.0).hanging -= 1;
        }
    }

    /// Records what the runner asks for. Tunnels get made-up ports; processes are real and harmless.
    struct FakeEnv {
        calls: SharedCalls,
        gpu: Option<String>,
        output: Option<OutputTensor>,
        no_rpc_devices: bool,
        swa_full: bool,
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
                // Size 0, so a test that doesn't care keeps its shares.
                output: Some(OutputTensor {
                    name: "output.weight",
                    nbytes: 0,
                }),
                no_rpc_devices: false,
                swa_full: false,
                next_port: AtomicU16::new(41_000),
                logs: tempfile::tempdir().unwrap(),
            };
            (env, calls)
        }

        /// `sleep 30`, ready once a TCP connect to `port` succeeds: the fake listens there and echoes,
        /// standing in for the process's server.
        fn process(
            &self,
            port: u16,
            policy: BackoffPolicy,
            events: mpsc::Sender<ProcEvent>,
        ) -> Supervised {
            let listener = bind_just_freed(port);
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
            self.unready_process(port, policy, events)
        }

        /// `process` with nothing listening on `port`.
        fn unready_process(
            &self,
            port: u16,
            policy: BackoffPolicy,
            events: mpsc::Sender<ProcEvent>,
        ) -> Supervised {
            let (program, args) = long_running();
            let spec = ProcSpec {
                program,
                args,
                env: inherited_env().collect(),
                cwd: std::env::temp_dir(),
                health: Health::Tcp { port },
                log_name: "fake".into(),
            };
            Supervised::spawn(spec, policy, self.logs.path(), events)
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
            {
                let mut calls = calls(&self.calls);
                calls.tunnels.push((peer.node_id, hello, port));
                // A tunnel that opens re-dials a closed connection, as `Transport::connection` does.
                if !refused {
                    calls.rpc_closed.remove(&peer.node_id);
                }
            }
            if refused {
                return Err(OpenError::Refused(reasons::NOT_SERVING.into()).into());
            }
            Ok(port)
        }

        async fn rpc_device_names(&self, ports: &[u16]) -> anyhow::Result<Vec<String>> {
            anyhow::ensure!(!self.no_rpc_devices, "no RPC devices");
            Ok((0..ports.len()).map(|i| format!("RPC{i}")).collect())
        }

        async fn local_gpu(&self) -> Option<String> {
            self.gpu.clone()
        }

        fn spawn_head(&self, args: LlamaServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
            let port = args.port;
            let (unready, policy) = {
                let mut calls = calls(&self.calls);
                calls.heads.push(args);
                calls.head_spawned.push(Instant::now());
                (calls.heads_unready, calls.head_policy.unwrap_or_default())
            };
            if unready {
                self.unready_process(port, policy, events)
            } else {
                self.process(port, policy, events)
            }
        }

        fn spawn_worker(&self, args: RpcServerArgs, events: mpsc::Sender<ProcEvent>) -> Supervised {
            let port = args.port;
            calls(&self.calls).workers.push(args);
            self.process(port, BackoffPolicy::default(), events)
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

        async fn output_tensor(&self, _model: &CatalogueModel) -> Option<OutputTensor> {
            self.output
        }

        async fn preseed(&self, model: &CatalogueModel, set: LayerSet) -> anyhow::Result<()> {
            calls(&self.calls)
                .preseeded
                .push((model.id.clone(), set, Instant::now()));
            Ok(())
        }

        fn hold_head(&self, head: &PeerAddr) {
            calls(&self.calls).holds.push(head.node_id);
        }

        fn release_head(&self) {
            calls(&self.calls).releases += 1;
        }

        async fn dial(&self, peer: &PeerAddr) {
            let hangs = {
                let mut calls = calls(&self.calls);
                calls.dials.push(peer.node_id);
                let hangs = calls.dials_hang.contains(&peer.node_id);
                // A dial that lands re-opens a closed connection, as `Transport::connection` does.
                if !hangs && !calls.refuse.contains(&peer.node_id) {
                    calls.rpc_closed.remove(&peer.node_id);
                }
                hangs
            };
            if hangs {
                let _running = HangingDial::new(self.calls.clone());
                std::future::pending::<()>().await;
            }
        }

        /// A closed connection has no path to read, as `Transport::link` finds.
        fn link(&self, node: &EndpointId) -> PeerLink {
            let calls = calls(&self.calls);
            if calls.rpc_closed.contains(node) {
                return PeerLink::Unknown;
            }
            calls
                .links
                .get(node)
                .copied()
                .unwrap_or(PeerLink::Direct { rtt_ms: 10 })
        }

        fn rpc_open(&self, node: &EndpointId) -> bool {
            !calls(&self.calls).rpc_closed.contains(node)
        }

        fn swa_full(&self) -> bool {
            self.swa_full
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

    /// The loom head's `Hello` without layers.
    fn test_hello() -> Hello {
        Hello {
            v: 1,
            loom_id: LOOM.into(),
            engine: ENGINE_BUILD.into(),
            layers: None,
            output: false,
            standby: false,
        }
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
            self.stream_with(Hello {
                layers,
                ..test_hello()
            })
            .await
        }

        /// `stream`, the head sending `hello`.
        async fn stream_with(&self, hello: Hello) -> (BiStream, Hello, BiStream) {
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
        assert_eq!(plan.tensor_split, vec![18, 19]);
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
        assert_eq!(plan.ngl, Ngl::Layers(19));
        assert_eq!(plan.tensor_split, vec![19]);
        assert_eq!(ranges(&plan), vec![[0, 17], [18, 35]]);
    }

    #[test]
    fn split_every_member_gets_at_least_one_layer() {
        let plan = plan_split(24, &member(ME, 100.0), true, &[member("machine-b", 0.5)]);
        assert_eq!(ranges(&plan), vec![[0, 22], [23, 23]]);
        assert_eq!(plan.tensor_split, vec![23, 2]);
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
                    let mut split = if gpu {
                        counts.clone()
                    } else {
                        counts[1..].to_vec()
                    };
                    *split.last_mut().unwrap() += 1;
                    assert_eq!(plan.tensor_split, split, "{case}");
                    if gpu {
                        assert_eq!(plan.ngl, Ngl::All, "{case}");
                    } else {
                        assert_eq!(plan.ngl, Ngl::Layers(total - counts[0] + 1), "{case}");
                    }
                }
            }
        }
    }

    #[test]
    fn split_places_exactly_the_planned_layers() {
        // Same totals and worker sets as split_ranges_cover_all_layers_exactly_once.
        let worker_sets: [&[f64]; 4] = [
            &[16.0],
            &[8.0, 24.0],
            &[0.5, 12.0, 3.3],
            &[64.0, 1.0, 7.5, 16.0],
        ];
        for total in [24, 36, 40, 64] {
            for givens in worker_sets {
                for gpu in [true, false] {
                    let workers: Vec<SplitMember> = givens
                        .iter()
                        .enumerate()
                        .rev()
                        .map(|(i, &g)| member(&format!("machine-{i}"), g))
                        .collect();
                    let plan = plan_split(total, &member("machine-head", 10.0), gpu, &workers);
                    let case = format!("L={total} givens={givens:?} gpu={gpu}");
                    for (i, (_, [first, last])) in plan.ranges.iter().enumerate() {
                        if i == 0 && !gpu {
                            continue; // a CPU-only head isn't a -dev device
                        }
                        let device = if gpu { i } else { i - 1 };
                        let set = device_layers(total, plan.ngl, &plan.tensor_split, device);
                        assert_eq!(set.layers, (*first..=*last).collect::<Vec<_>>(), "{case}");
                        assert_eq!(set.output, i == plan.ranges.len() - 1, "{case}");
                    }
                    if !gpu {
                        // The first layer on a device is the first one the head doesn't keep.
                        let first_offloaded =
                            device_layers(total, plan.ngl, &plan.tensor_split, 0).layers[0];
                        assert_eq!(first_offloaded, plan.ranges[0].1[1] + 1, "{case}");
                    }
                }
            }
        }
    }

    #[test]
    fn output_on_head_args_name_the_head_device() {
        let weight = Some(OutputTensor {
            name: "output.weight",
            nbytes: 1,
        });
        let tied = Some(OutputTensor {
            name: "token_embd.weight",
            nbytes: 1,
        });
        for gpu in ["MTL0", "Vulkan0", "CUDA0"] {
            assert_eq!(
                output_on_head_args(weight, Some(gpu), true),
                ["-ot".to_owned(), format!(r"^output\.weight$={gpu}")]
            );
        }
        assert_eq!(
            output_on_head_args(weight, None, true),
            ["-ot", r"^output\.weight$=CPU"]
        );
        assert_eq!(
            output_on_head_args(tied, Some("MTL0"), true),
            ["-ot", r"^token_embd\.weight$=MTL0"]
        );
        assert!(
            output_on_head_args(weight, Some("MTL0"), false).is_empty(),
            "alone"
        );
        assert!(output_on_head_args(None, Some("MTL0"), true).is_empty());
    }

    #[test]
    fn no_state_saves_only_for_a_split_internet_head_with_workers() {
        assert_eq!(
            no_state_saves_args(true, true),
            ["--ctx-checkpoints", "0", "--cache-ram", "0"]
        );
        assert!(no_state_saves_args(true, false).is_empty(), "alone");
        assert!(no_state_saves_args(false, true).is_empty(), "lan");
    }

    #[test]
    fn swa_full_only_for_a_split_internet_head_with_workers_under_the_override() {
        assert_eq!(swa_full_args(true, true, true), ["--swa-full"]);
        assert!(
            swa_full_args(true, true, false).is_empty(),
            "override unset"
        );
        assert!(swa_full_args(true, false, true).is_empty(), "alone");
        assert!(swa_full_args(false, true, true).is_empty(), "lan");
        assert!(swa_full_override(Some(OsStr::new("1"))));
        assert!(!swa_full_override(Some(OsStr::new(""))));
        assert!(!swa_full_override(None));
    }

    #[test]
    fn alone_cache_args_only_for_a_split_internet_head_alone() {
        assert_eq!(
            alone_cache_args(true, false),
            ["--cache-ram", "0", "--ctx-checkpoints", "4"]
        );
        assert!(alone_cache_args(true, true).is_empty(), "with workers");
        assert!(alone_cache_args(false, false).is_empty(), "lan");
    }

    #[test]
    fn output_on_worker_override_is_any_non_empty_value() {
        for (value, expected) in [
            (None, false),
            (Some(""), false),
            (Some("1"), true),
            (Some("0"), true),
        ] {
            assert_eq!(
                output_on_worker_override(value.map(OsStr::new)),
                expected,
                "{value:?}"
            );
        }
    }

    /// Step 14 of `docs/testing/two-machine-internet-split.md` quotes this line: `510 MB`, not `511`.
    #[test]
    fn head_keeps_line_names_what_the_owner_step_reads() {
        let output = OutputTensor {
            name: "output.weight",
            nbytes: 510_500_000,
        };
        assert_eq!(
            head_keeps_line("LM-7K2Q-9XWD", output),
            "lan loom LM-7K2Q-9XWD: the head keeps output.weight (510 MB)"
        );
    }

    #[test]
    fn a_head_given_less_than_the_output_still_holds_a_layer() {
        let plan = plan_split(36, &member(ME, -0.5), true, &[member("machine-b", 8.0)]);
        assert_eq!(ranges(&plan), vec![[0, 0], [1, 35]]);
        assert_eq!(plan.tensor_split, vec![1, 36]);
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
        let LanRole::Head { workers, .. } = lan_role(&loom, ME, true) else {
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

    fn c(machine_id: &str, gb: u32) -> Candidate {
        l(machine_id, f64::from(gb), PeerLink::Unknown)
    }

    fn l(machine_id: &str, given_gb: f64, link: PeerLink) -> Candidate {
        Candidate {
            machine_id: machine_id.into(),
            given_gb,
            link,
        }
    }

    fn d(rtt_ms: u32) -> PeerLink {
        PeerLink::Direct { rtt_ms }
    }

    fn r(rtt_ms: u32) -> PeerLink {
        PeerLink::Relay { rtt_ms }
    }

    fn chosen(workers: &[&str], standby: &[&str], short_gb: Option<u32>) -> Chosen {
        Chosen {
            workers: ids(workers),
            standby: ids(standby),
            short_gb,
        }
    }

    #[test]
    fn choose_set_rule() {
        // model, head, ready, current → workers, standby, short
        type Row = (f64, f64, Vec<Candidate>, Option<Vec<String>>, Chosen);
        let rows: [Row; 15] = [
            // fits with two machines
            (
                20.0,
                16.0,
                vec![c("b", 16), c("c", 8), c("d", 4)],
                None,
                chosen(&["b"], &["c", "d"], None),
            ),
            // a head that covers the model runs alone
            (20.0, 24.0, vec![c("c", 8)], None, chosen(&[], &["c"], None)),
            // alone when nobody else is ready
            (20.0, 24.0, vec![], None, chosen(&[], &[], None)),
            (
                40.0,
                16.0,
                vec![c("b", 16), c("c", 8)],
                None,
                chosen(&["b", "c"], &[], None),
            ),
            (
                40.0,
                16.0,
                vec![c("b", 16)],
                None,
                chosen(&["b"], &[], Some(8)),
            ),
            // tie: machineId order
            (
                20.0,
                8.0,
                vec![c("z", 16), c("a", 16)],
                None,
                chosen(&["a"], &["z"], None),
            ),
            // sticky
            (
                20.0,
                16.0,
                vec![c("b", 16), c("c", 8)],
                Some(ids(&["c"])),
                chosen(&["c"], &["b"], None),
            ),
            // c left: recomputed
            (
                20.0,
                16.0,
                vec![c("b", 16)],
                Some(ids(&["c"])),
                chosen(&["b"], &[], None),
            ),
            // c no longer fits
            (
                30.0,
                16.0,
                vec![c("b", 16), c("c", 8)],
                Some(ids(&["c"])),
                chosen(&["b"], &["c"], None),
            ),
            // alone stays alone
            (
                20.0,
                24.0,
                vec![c("c", 8)],
                Some(ids(&[])),
                chosen(&[], &["c"], None),
            ),
            // exactly the model's memory covers
            (
                20.0,
                20.0,
                vec![c("b", 16)],
                None,
                chosen(&[], &["b"], None),
            ),
            // the head rose past the model while split: alone outranks sticky
            (
                20.0,
                24.0,
                vec![c("b", 16), c("c", 8)],
                Some(ids(&["b"])),
                chosen(&[], &["b", "c"], None),
            ),
            // the head fell below the model while alone
            (
                20.0,
                16.0,
                vec![c("b", 16), c("c", 8)],
                Some(ids(&[])),
                chosen(&["b"], &["c"], None),
            ),
            // the same with nobody ready: short
            (
                20.0,
                16.0,
                vec![],
                Some(ids(&[])),
                chosen(&[], &[], Some(4)),
            ),
            // a standby that could hold the model alone doesn't move a loaded set
            (
                20.0,
                8.0,
                vec![c("b", 24), c("c", 16)],
                Some(ids(&["c"])),
                chosen(&["c"], &["b"], None),
            ),
        ];
        for (i, (model_gb, head_gb, ready, current, expected)) in rows.iter().enumerate() {
            assert_eq!(
                choose_set(*model_gb, *head_gb, ready, current.as_deref(), true),
                *expected,
                "row {i}"
            );
        }
    }

    #[test]
    fn choose_set_ranks_links() {
        // model, head, ready, current → workers, standby
        type Row = (f64, f64, Vec<Candidate>, Option<Vec<String>>, Chosen);
        let rows: [Row; 11] = [
            // the real loom, a tie the machine ID used to decide
            (
                22.2,
                16.0,
                vec![l("a-m3", 9.6, r(130)), l("z-m5", 9.6, d(8))],
                None,
                chosen(&["z-m5"], &["a-m3"], None),
            ),
            // direct first even with more machines
            (
                20.0,
                8.0,
                vec![l("a", 8.0, d(9)), l("c", 8.0, d(9)), l("b", 16.0, r(130))],
                None,
                chosen(&["a", "c"], &["b"], None),
            ),
            // a worker the set turns out not to need is dropped
            (
                20.0,
                8.0,
                vec![l("a", 8.0, d(9)), l("b", 16.0, r(130))],
                None,
                chosen(&["b"], &["a"], None),
            ),
            // every worker the set doesn't need is dropped; standby keeps rank order
            (
                20.0,
                8.0,
                vec![l("s", 2.0, d(8)), l("t", 2.0, d(9)), l("b", 16.0, r(130))],
                None,
                chosen(&["b"], &["s", "t"], None),
            ),
            // the worst rank goes first: t, not s, though either would do
            (
                21.0,
                8.0,
                vec![l("s", 6.0, d(8)), l("t", 6.0, d(9)), l("b", 8.0, r(130))],
                None,
                chosen(&["b", "s"], &["t"], None),
            ),
            // inside a 25 ms band, more memory first: fewest machines
            (
                20.0,
                16.0,
                vec![l("x", 4.0, d(8)), l("y", 16.0, d(19))],
                None,
                chosen(&["y"], &["x"], None),
            ),
            // across bands, lower RTT first
            (
                20.0,
                16.0,
                vec![l("x", 4.0, d(8)), l("y", 16.0, d(40))],
                None,
                chosen(&["x"], &["y"], None),
            ),
            // a tie goes to the lower RTT before the machine ID
            (
                20.0,
                16.0,
                vec![l("a", 8.0, d(9)), l("z", 8.0, d(7))],
                None,
                chosen(&["z"], &["a"], None),
            ),
            // a known relay before an unknown path
            (
                20.0,
                16.0,
                vec![l("u", 16.0, PeerLink::Unknown), l("r", 4.0, r(130))],
                None,
                chosen(&["r"], &["u"], None),
            ),
            // only relayed machines can cover: they serve
            (
                20.0,
                16.0,
                vec![l("r", 8.0, r(130))],
                None,
                chosen(&["r"], &[], None),
            ),
            // sticky ignores links: a better one doesn't move a loaded set
            (
                20.0,
                16.0,
                vec![l("a", 8.0, d(8)), l("b", 8.0, r(130))],
                Some(ids(&["b"])),
                chosen(&["b"], &["a"], None),
            ),
        ];
        for (i, (model_gb, head_gb, ready, current, expected)) in rows.iter().enumerate() {
            assert_eq!(
                choose_set(*model_gb, *head_gb, ready, current.as_deref(), true),
                *expected,
                "row {i}"
            );
        }
    }

    /// Dropping what the rest covers without never empties the set of a head whose alone load failed.
    #[test]
    fn choose_set_after_a_failed_alone_load_keeps_a_worker_it_ranks_first() {
        assert_eq!(
            choose_set(
                20.0,
                24.0,
                &[l("a", 8.0, d(9)), l("b", 16.0, r(130))],
                None,
                false
            ),
            chosen(&["a"], &["b"], None)
        );
    }

    /// `alone_ok` false, and a head that covers the model.
    #[test]
    fn choose_set_after_a_failed_alone_load_takes_a_worker() {
        type Row = (Vec<Candidate>, Option<Vec<String>>, Chosen);
        let rows: [Row; 4] = [
            (vec![c("c", 8)], None, chosen(&["c"], &[], None)),
            // an empty current isn't kept
            (
                vec![c("b", 16), c("c", 8)],
                Some(ids(&[])),
                chosen(&["b"], &["c"], None),
            ),
            // sticky
            (
                vec![c("b", 16), c("c", 8)],
                Some(ids(&["c"])),
                chosen(&["c"], &["b"], None),
            ),
            // nobody to take
            (vec![], None, chosen(&[], &[], None)),
        ];
        for (i, (ready, current, expected)) in rows.iter().enumerate() {
            assert_eq!(
                choose_set(20.0, 24.0, ready, current.as_deref(), false),
                *expected,
                "row {i}"
            );
        }
    }

    /// m3 and m6 are relayed, m5 direct.
    #[test]
    fn heal_due_rule() {
        let m3 = |gb| l("m3", gb, r(130));
        let m5 = |gb| l("m5", gb, d(8));
        let m6 = |gb| l("m6", gb, r(135));
        let m7 = |gb| l("m7", gb, r(130));
        type Row = (f64, f64, bool, Vec<Candidate>, Vec<Candidate>, bool);
        let rows: [Row; 9] = [
            // fewer relayed, but relayed for relayed: no member with a direct path
            (
                22.2,
                16.0,
                true,
                vec![m3(4.0), m6(4.0)],
                vec![m3(4.0), m6(4.0), m7(9.6)],
                false,
            ),
            // a direct member that the pick drops, because the bigger relayed one alone covers
            (
                22.2,
                16.0,
                true,
                vec![m3(4.0), m6(4.0)],
                vec![m3(4.0), m6(4.0), m7(9.6), m5(1.0)],
                false,
            ),
            // the direct worker is already loaded, and a bigger relayed one would replace a relayed one
            (
                22.2,
                16.0,
                true,
                vec![m5(4.0), m3(1.0), m6(1.5)],
                vec![m5(4.0), m3(1.0), m6(1.5), m7(2.3)],
                false,
            ),
            // fewer relayed
            (
                22.2,
                16.0,
                true,
                vec![m3(9.6)],
                vec![m3(9.6), m5(9.6)],
                true,
            ),
            // already direct
            (
                22.2,
                16.0,
                true,
                vec![m5(9.6)],
                vec![m5(9.6), m3(9.6)],
                false,
            ),
            // relayed either way
            (
                22.2,
                16.0,
                true,
                vec![m3(9.6)],
                vec![m3(9.6), m6(9.6)],
                false,
            ),
            // m5 alone falls short, so m3 stays
            (
                30.0,
                16.0,
                true,
                vec![m3(14.0)],
                vec![m3(14.0), m5(9.6)],
                false,
            ),
            // a head that failed alone keeps a worker
            (
                20.0,
                24.0,
                false,
                vec![m3(9.6)],
                vec![m3(9.6), m5(9.6)],
                true,
            ),
            // nobody else eligible
            (22.2, 16.0, true, vec![m3(9.6)], vec![m3(9.6)], false),
        ];
        for (i, (model_gb, head_gb, alone_ok, loaded, eligible, due)) in rows.iter().enumerate() {
            assert_eq!(
                heal_due(*model_gb, *head_gb, *alone_ok, loaded, eligible),
                *due,
                "row {i}"
            );
        }
    }

    #[test]
    fn split_role_uses_ready_members_only() {
        let b = peer("machine-b", Some(16.0), true);
        let mut c = peer("machine-c", Some(8.0), true);
        c.ready = false;
        let loom = split_loom(Some(ME), vec![b.clone(), c]);
        assert_eq!(
            split_role(&loom, ME, true, 20.0, None, true, &[]),
            LanRole::Head {
                workers: vec![LanWorker {
                    machine_id: "machine-b".into(),
                    peer: PeerAddr::from_peer(&b).unwrap(),
                    given_gb: 16.0,
                }],
                standby: Vec::new(),
            }
        );

        // Readiness gates choosing, not following.
        let mut head = peer("machine-head", Some(16.0), true);
        head.ready = false;
        let loom = split_loom(Some("machine-head"), vec![head.clone()]);
        assert_eq!(
            split_role(&loom, ME, false, 20.0, None, true, &[]),
            LanRole::Worker {
                head: PeerAddr::from_peer(&head).unwrap()
            }
        );

        // A head giving exactly the model's memory runs alone; the ready members stand by, most first.
        let loom = split_loom(
            Some(ME),
            vec![
                peer("machine-c", Some(8.0), true),
                peer("machine-b", Some(16.0), true),
            ],
        );
        let LanRole::Head { workers, standby } = split_role(&loom, ME, true, 16.0, None, true, &[])
        else {
            panic!("head is me");
        };
        assert!(workers.is_empty(), "{workers:?}");
        let standby: Vec<&str> = standby.iter().map(|w| w.machine_id.as_str()).collect();
        assert_eq!(standby, ["machine-b", "machine-c"]);
    }

    /// As presence reads a member whose presence went away.
    fn gone(peer: &mut Peer) {
        peer.online = false;
        peer.ready = false;
        peer.given_memory_gb = None;
    }

    /// A held worker stays in the set with the given it loaded with, so the print doesn't move.
    #[test]
    fn split_role_keeps_a_held_worker_in_its_set() {
        let b = peer("machine-b", Some(16.0), true);
        let c = peer("machine-c", Some(8.0), true);
        let held = LanWorker {
            machine_id: "machine-b".into(),
            peer: PeerAddr::from_peer(&b).unwrap(),
            given_gb: 16.0,
        };
        let standby = LanWorker {
            machine_id: "machine-c".into(),
            peer: PeerAddr::from_peer(&c).unwrap(),
            given_gb: 8.0,
        };
        let mut away = b.clone();
        gone(&mut away);
        let loom = split_loom(Some(ME), vec![away, c]);
        let current = ids(&["machine-b"]);

        let role = split_role(
            &loom,
            ME,
            true,
            20.0,
            Some(&current),
            true,
            std::slice::from_ref(&held),
        );
        assert_eq!(
            role,
            LanRole::Head {
                workers: vec![held.clone()],
                standby: vec![standby.clone()],
            }
        );
        let head = member(ME, 16.0);
        assert_eq!(
            fingerprint(&loom, &role),
            head_print(&head, std::slice::from_ref(&held), &loom.model_id),
            "the print the set loaded with"
        );

        // Nothing held: the set moves on.
        assert_eq!(
            split_role(&loom, ME, true, 20.0, Some(&current), true, &[]),
            LanRole::Head {
                workers: vec![standby],
                standby: Vec::new(),
            }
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
        assert_eq!(calls(&log).heads[1].tensor_split, vec![14, 23]);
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
            assert_eq!(head.tensor_split, [18, 19]);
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
        assert!(calls(&log).preseeded.is_empty(), "a lan worker never seeds");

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

    /// The head ends the stream it opened: the worker's pipe to its rpc-server closes.
    async fn end_pipe(mut head_side: BiStream, served: JoinHandle<Result<(), String>>) {
        head_side.write_all(b"tensor bytes").await.unwrap();
        head_side.shutdown().await.unwrap();
        let mut back = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), head_side.read_to_end(&mut back))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(served.await.unwrap(), Ok(()));
    }

    /// A worker whose head stopped using it (the head went short, ran alone, or split without it)
    /// says it waits for a head once its assignment's pipes stayed closed past a head's reload:
    /// on a lan, the 5 s debounce, the 10 s tunnels and the 30 s device listing.
    #[tokio::test]
    async fn worker_reports_waiting_for_head_after_its_head_lets_go() {
        let (env, _log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(
            Some("machine-head"),
            vec![peer("machine-head", Some(16.0), true)],
        );
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, false)
            .await;
        assert!(eventually(|| runner.status() == (LoomState::Idle, None, false, None)).await);

        let link = Link::new().await;
        let (mut head_side, hello, worker_side) = link.stream(Some([18, 35])).await;
        let served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        end_pipe(head_side, served).await;
        let serving = (LoomState::Serving, Some([18, 35]), false, None);
        assert_eq!(runner.status(), serving, "a reload's gap");

        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(44)).await;
        assert_eq!(runner.status(), serving);
        tokio::time::advance(Duration::from_secs(2)).await;
        assert_eq!(
            runner.status(),
            (
                LoomState::Idle,
                None,
                false,
                Some("Waiting for a head".into())
            )
        );
        tokio::time::resume();

        // A probe's tunnel carries no layers: the head still doesn't use this worker.
        let link = Link::new().await;
        let (mut head_side, hello, worker_side) = link.stream(None).await;
        let served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        assert_eq!(runner.status().3.as_deref(), Some("Waiting for a head"));
        end_pipe(head_side, served).await;

        // A new assignment serves again.
        let (mut head_side, hello, worker_side) = link.stream(Some([12, 23])).await;
        let _served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        assert_eq!(
            runner.status(),
            (LoomState::Serving, Some([12, 23]), false, None)
        );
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

    /// The tunnels to `machine_id` that carried no layers and no standby notice: the head's probes of a
    /// left-out worker.
    fn probes(log: &SharedCalls, machine_id: &str) -> Vec<u16> {
        calls(log)
            .tunnels
            .iter()
            .filter(|(n, h, _)| *n == node(machine_id) && h.layers.is_none() && !h.standby)
            .map(|(_, _, port)| *port)
            .collect()
    }

    /// `calls.tunnels` as `(node, layers, output, standby)`.
    type Opened = (EndpointId, Option<[u32; 2]>, bool, bool);

    fn opened(calls: &Calls) -> Vec<Opened> {
        calls
            .tunnels
            .iter()
            .map(|(n, h, _)| (*n, h.layers, h.output, h.standby))
            .collect()
    }

    /// The last tunnel to `machine_id`, and its port.
    fn last_tunnel(calls: &Calls, machine_id: &str) -> (Opened, u16) {
        let (n, h, port) = calls
            .tunnels
            .iter()
            .rev()
            .find(|(n, _, _)| *n == node(machine_id))
            .unwrap();
        ((*n, h.layers, h.output, h.standby), *port)
    }

    /// The standby notices sent to `machine_id`.
    fn notices(log: &SharedCalls, machine_id: &str) -> Vec<u16> {
        calls(log)
            .tunnels
            .iter()
            .filter(|(n, h, _)| *n == node(machine_id) && h.standby)
            .map(|(_, _, port)| *port)
            .collect()
    }

    /// A split internet loom headed here, b (16 GB) and c (8 GB) ready, a 36-layer 20 GB model: b is
    /// chosen and c stands by. Returns after the 5 s debounce.
    async fn split_head_b_c() -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let peers = vec![
            peer("machine-b", Some(16.0), true),
            peer("machine-c", Some(8.0), true),
        ];
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model(36, 20.0),
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        (runner, log, peers)
    }

    /// A split internet loom headed here that covers the model alone: this machine and b give 16 GB,
    /// c 8 GB, on a 36-layer 10 GB model. Returns after the 5 s debounce.
    async fn split_head_alone() -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        split_head_alone_with(false).await
    }

    /// `split_head_alone`, with `Calls.heads_unready` as given.
    async fn split_head_alone_with(
        heads_unready: bool,
    ) -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        calls(&log).heads_unready = heads_unready;
        let mut runner = LanRunner::new(LOOM.into(), env);
        let peers = vec![
            peer("machine-b", Some(16.0), true),
            peer("machine-c", Some(8.0), true),
        ];
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model(36, 10.0),
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        (runner, log, peers)
    }

    /// `split_loom` headed here, this machine giving `memory_gb`.
    fn split_loom_giving(memory_gb: f64, peers: Vec<Peer>) -> RuntimeLoom {
        let mut loom = split_loom(Some(ME), peers);
        loom.config.memory_gb = memory_gb;
        loom
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_that_fits_serves_alone_and_tells_everyone() {
        let (mut runner, log, _) = split_head_alone().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert!(calls.heads[0].rpc.is_empty(), "{:?}", calls.heads[0].rpc);
            assert_eq!(
                calls.heads[0].extra,
                ["--cache-ram", "0", "--ctx-checkpoints", "4"]
            );
            assert!(
                calls
                    .tunnels
                    .iter()
                    .all(|(_, h, _)| h.layers.is_none() && h.standby),
                "{:?}",
                opened(&calls)
            );
            assert!(calls.preseeded.is_empty());
            assert!(calls.holds.is_empty());
        }
        assert!(
            eventually(
                || notices(&log, "machine-b").len() == 1 && notices(&log, "machine-c").len() == 1
            )
            .await
        );
        assert_eq!(lock(&runner.state).chosen, Some(Vec::new()));
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 35]), true, None)).await
        );
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_raising_memory_past_the_model_drops_its_worker() {
        let (mut runner, log, peers) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        runner
            .apply(
                &split_loom_giving(24.0, peers),
                &model(36, 20.0),
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert!(calls(&log).heads[1].rpc.is_empty());
        assert_eq!(lock(&runner.state).chosen, Some(Vec::new()));
        assert!(eventually(|| notices(&log, "machine-b").len() == 1).await);
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 35]), true, None)).await
        );
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_lowering_memory_below_the_model_takes_a_worker() {
        let (mut runner, log, peers) = split_head_alone().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        runner
            .apply(
                &split_loom_giving(8.0, peers),
                &model(36, 10.0),
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            let ((_, layers, _, standby), port) = last_tunnel(&calls, "machine-b");
            assert!(layers.is_some() && !standby, "b is assigned");
            assert_eq!(calls.heads[1].rpc, [port]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_alone_lowering_with_nobody_ready_goes_short_then_refills() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let model = model(36, 10.0);
        runner
            .apply(&split_loom(Some(ME), Vec::new()), &model, &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        runner
            .apply(
                &split_loom_giving(8.0, Vec::new()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        // The old head's stop takes real time.
        let short = (
            LoomState::Idle,
            None,
            true,
            Some("Needs 2 GB more online".to_owned()),
        );
        assert!(
            eventually(|| runner.status() == short).await,
            "{:?}",
            runner.status()
        );

        runner
            .apply(
                &split_loom_giving(8.0, vec![peer("machine-b", Some(8.0), true)]),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert_eq!(calls(&log).heads[1].rpc.len(), 1);
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_alone_changing_memory_reloads_alone() {
        let (mut runner, log, peers) = split_head_alone().await;
        let model = model(36, 10.0);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        // Inside the half GB the fingerprint rounds to.
        runner
            .apply(
                &split_loom_giving(16.2, peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);

        runner
            .apply(&split_loom_giving(24.0, peers), &model, &Gate::Run, true)
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert!(calls(&log).heads[1].rpc.is_empty());
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_cpu_head_serves_alone() {
        let (env, log) = FakeEnv::new(None, &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = split_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        runner
            .apply(&loom, &model(36, 10.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].ngl, Ngl::Layers(0));
            assert!(calls.heads[0].devices.is_empty());
            assert!(calls.heads[0].tensor_split.is_empty());
            assert!(calls.heads[0].rpc.is_empty());
        }
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 35]), true, None)).await
        );
        runner.stop().await;
    }

    /// The running head's pid.
    #[cfg(unix)]
    fn head_pid(runner: &LanRunner<FakeEnv>) -> Option<u32> {
        head_proc(runner).and_then(|(pid, _)| pid)
    }

    /// Kills the running head's process as a crash would, and returns its pid.
    #[cfg(unix)]
    async fn kill_head(runner: &LanRunner<FakeEnv>) -> u32 {
        assert!(eventually(|| head_pid(runner).is_some()).await);
        let pid = head_pid(runner).unwrap();
        let raw = nix::unistd::Pid::from_raw(i32::try_from(pid).unwrap());
        nix::sys::signal::kill(raw, nix::sys::signal::Signal::SIGKILL).unwrap();
        pid
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_alone_restarts_itself_after_a_crash() {
        let (mut runner, log, _) = split_head_alone().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        let pid = kill_head(&runner).await;
        assert!(
            eventually(|| head_pid(&runner).is_some_and(|new| new != pid)).await,
            "supervision restarts it"
        );
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 35]), true, None)).await
        );
        tokio::time::sleep(Duration::from_secs(6)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "no re-split");
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    /// A split internet head alone among `peers`, serving 36 layers of a model it covers, whose
    /// supervision gives up at its second exit.
    #[cfg(unix)]
    async fn serving_alone_until_it_gives_up(peers: &[Peer]) -> (LanRunner<FakeEnv>, SharedCalls) {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        calls(&log).head_policy = Some(BackoffPolicy {
            give_up_after: 2,
            ..BackoffPolicy::default()
        });
        let mut runner = LanRunner::new(LOOM.into(), env);
        runner
            .apply(
                &split_loom(Some(ME), peers.to_vec()),
                &model(36, 10.0),
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        (runner, log)
    }

    /// Crashes the ready head until supervision gives up. Nothing re-splits before that: the first exit
    /// is supervision's, which restarts the same process.
    #[cfg(unix)]
    async fn crash_until_it_gives_up(runner: &LanRunner<FakeEnv>, log: &SharedCalls) {
        let pid = kill_head(runner).await;
        assert!(
            eventually(|| head_pid(runner).is_some_and(|new| new != pid)).await,
            "supervision restarts it first"
        );
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        assert_eq!(calls(log).heads.len(), 1, "no re-split before it gives up");
        kill_head(runner).await;
    }

    /// What a status read gets the moment supervision's `GaveUp` lands, before `head_loop` can wake:
    /// `watch` runs here with no `lost`, so nothing else moves. An `error` read in this window would
    /// release the head (`decideHead`), whatever the re-split does next.
    async fn status_as_it_gives_up(
        runner: &LanRunner<FakeEnv>,
    ) -> (LoomState, Option<[u32; 2]>, bool, Option<String>) {
        let id = lock(&runner.state).head.as_ref().unwrap().id;
        let (events, rx) = mpsc::channel(1);
        events
            .send(ProcEvent::GaveUp {
                last_log: String::new(),
            })
            .await
            .unwrap();
        drop(events);
        watch(runner.state.clone(), id, rx, None).await;
        runner.status()
    }

    /// Final review I-1: a head that went ready alone and keeps crashing under load. Without this it
    /// runs to `error`, releases, comes back as a smaller head's worker, gets the head back 2 idle
    /// minutes later (`formerBack`), loads alone and crashes again, dark about 20 min in every 25.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_alone_that_gives_up_takes_a_worker_and_stays_head() {
        let peers = vec![
            peer("machine-b", Some(16.0), true),
            peer("machine-c", Some(8.0), true),
        ];
        let (mut runner, log) = serving_alone_until_it_gives_up(&peers).await;
        let model = model(36, 10.0);

        crash_until_it_gives_up(&runner, &log).await;
        let killed = Instant::now();
        let split = eventually(|| {
            assert_ne!(
                runner.status().0,
                LoomState::Error,
                "the head would release"
            );
            calls(&log).heads.len() == 2
        });
        assert!(split.await);
        assert!(
            killed.elapsed() < Duration::from_secs(8),
            "one debounce: {:?}",
            killed.elapsed()
        );
        assert_eq!(calls(&log).heads[1].rpc.len(), 1);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));
        let serving = eventually(|| {
            let (state, _, is_head, _) = runner.status();
            assert_ne!(state, LoomState::Error, "the head would release");
            assert!(is_head, "it stays head");
            state == LoomState::Serving
        });
        assert!(serving.await);

        // It stays split, as a failed load does.
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_secs(60)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2);

        // A new given tries alone again.
        runner
            .apply(&split_loom_giving(24.0, peers), &model, &Gate::Run, true)
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        assert!(calls(&log).heads[2].rpc.is_empty());
        assert_eq!(lock(&runner.state).alone_failed, None);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_alone_giving_up_never_reads_error_with_a_member_ready() {
        let peers = [peer("machine-b", Some(16.0), true)];
        let (mut runner, _) = serving_alone_until_it_gives_up(&peers).await;
        assert_eq!(
            status_as_it_gives_up(&runner).await,
            (LoomState::Loading, None, true, None)
        );
        runner.stop().await;
    }

    /// With nobody to split with it stays supervision's, as it always was: `error`, which releases the
    /// head (`decideHead`), and no process of its own making. A member that turns ready re-arms it with
    /// a worker, as after a failed load, rather than waiting out another round of supervision.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_alone_that_gives_up_with_nobody_ready_ends_in_error() {
        let (mut runner, log) = serving_alone_until_it_gives_up(&[]).await;
        let model = model(36, 10.0);
        let gave_up = (
            LoomState::Error,
            Some([0, 35]),
            true,
            Some(reasons::ENGINE_GAVE_UP.to_owned()),
        );

        crash_until_it_gives_up(&runner, &log).await;
        assert!(eventually(|| runner.status() == gave_up).await);
        assert_eq!(head_pid(&runner), None);

        for _ in 0..3 {
            runner
                .apply(&split_loom(Some(ME), Vec::new()), &model, &Gate::Run, true)
                .await;
            tokio::time::sleep(Duration::from_secs(60)).await;
            settle().await;
        }
        assert_eq!(calls(&log).heads.len(), 1, "no further heads");
        assert_eq!(runner.status(), gave_up);
        assert_eq!(head_pid(&runner), None);

        runner
            .apply(
                &split_loom(Some(ME), vec![peer("machine-b", Some(8.0), true)]),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert_eq!(calls(&log).heads[1].rpc.len(), 1);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_alone_giving_up_reads_error_with_nobody_ready() {
        let (mut runner, _) = serving_alone_until_it_gives_up(&[]).await;
        assert_eq!(
            status_as_it_gives_up(&runner).await,
            (
                LoomState::Error,
                Some([0, 35]),
                true,
                Some(reasons::ENGINE_GAVE_UP.to_owned())
            )
        );
        runner.stop().await;
    }

    /// The release and the claim back, as `decideHead` does them: `alone_failed` outlives the term, so
    /// the new term's arrival takes a worker. A new given then tries alone again.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_that_gave_up_alone_tries_alone_again_on_a_new_given() {
        let (mut runner, log) = serving_alone_until_it_gives_up(&[]).await;
        let model = model(36, 10.0);
        crash_until_it_gives_up(&runner, &log).await;
        assert!(eventually(|| runner.status().0 == LoomState::Error).await);

        runner
            .apply(&split_loom(None, Vec::new()), &model, &Gate::Run, true)
            .await;
        assert!(!runner.status().2, "it released");
        runner
            .apply(&split_loom(Some(ME), Vec::new()), &model, &Gate::Run, true)
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert!(calls(&log).heads[1].rpc.is_empty(), "nobody to take");
        assert_eq!(lock(&runner.state).chosen, None, "an arrival re-arms it");
        assert!(lock(&runner.state).alone_failed.is_some());

        runner
            .apply(
                &split_loom_giving(24.0, Vec::new()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        assert!(calls(&log).heads[2].rpc.is_empty());
        assert_eq!(lock(&runner.state).alone_failed, None);
        assert_eq!(lock(&runner.state).chosen, Some(Vec::new()), "a loaded set");
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    /// A lan head's give-up reads as it always did, whoever else is online.
    #[tokio::test(start_paused = true)]
    async fn lan_head_giving_up_reads_error() {
        let (env, _) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        let (state, _, is_head, error) = status_as_it_gives_up(&runner).await;
        assert_eq!(state, LoomState::Error);
        assert!(is_head);
        assert_eq!(error.as_deref(), Some(reasons::ENGINE_GAVE_UP));
        runner.stop().await;
    }

    /// Review Focus 2: the Metal limit's likeliest failure. Its re-split takes a worker within one
    /// debounce, and it stays split until its given memory changes, across head terms too.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_alone_that_fails_to_load_takes_a_worker() {
        let (mut runner, log, peers) = split_head_alone_with(true).await;
        let model = model(36, 10.0);
        assert_eq!(runner.status().0, LoomState::Loading);
        assert!(calls(&log).heads[0].rpc.is_empty(), "alone first");

        kill_head(&runner).await;
        calls(&log).heads_unready = false;
        let killed = Instant::now();
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert!(
            killed.elapsed() < Duration::from_secs(8),
            "one debounce: {:?}",
            killed.elapsed()
        );
        assert_eq!(calls(&log).heads[1].rpc.len(), 1);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        // No way back to alone.
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_secs(60)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2);

        // Nor through another head's term.
        runner
            .apply(
                &split_loom(Some("machine-b"), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        assert_eq!(calls(&log).heads[2].rpc.len(), 1);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        // A new given tries alone again.
        runner
            .apply(&split_loom_giving(24.0, peers), &model, &Gate::Run, true)
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 4).await);
        assert!(calls(&log).heads[3].rpc.is_empty());
        runner.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_alone_that_fails_with_nobody_ready_takes_a_late_member() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        calls(&log).heads_unready = true;
        let mut runner = LanRunner::new(LOOM.into(), env);
        let model = model(36, 10.0);
        runner
            .apply(&split_loom(Some(ME), Vec::new()), &model, &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;

        kill_head(&runner).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert!(calls(&log).heads[1].rpc.is_empty(), "alone again");
        assert_eq!(lock(&runner.state).chosen, None);

        // Supervision has it now.
        let pid = kill_head(&runner).await;
        assert!(eventually(|| head_pid(&runner).is_some_and(|new| new != pid)).await);
        tokio::time::sleep(Duration::from_secs(6)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2, "no re-split");

        calls(&log).heads_unready = false;
        runner
            .apply(
                &split_loom(Some(ME), vec![peer("machine-b", Some(8.0), true)]),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        assert_eq!(calls(&log).heads[2].rpc.len(), 1);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    /// Every ready member refuses the re-split of a failed alone load, so the head runs alone again:
    /// the next applies don't reload it for those same members, or supervision would never give up.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_that_failed_alone_doesnt_reload_for_members_that_refuse() {
        let (mut runner, log, mut peers) = split_head_alone_with(true).await;
        let model = model(36, 10.0);
        calls(&log).refuse = [node("machine-b"), node("machine-c")].into();
        kill_head(&runner).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert!(calls(&log).heads[1].rpc.is_empty(), "alone again");
        assert_eq!(lock(&runner.state).chosen, None);

        for _ in 0..3 {
            runner
                .apply(
                    &split_loom(Some(ME), peers.clone()),
                    &model,
                    &Gate::Run,
                    true,
                )
                .await;
            tokio::time::sleep(Duration::from_secs(10)).await;
            settle().await;
        }
        assert_eq!(calls(&log).heads.len(), 2, "no reload for the same members");

        // An arrival re-arms it, and it tries them all again.
        calls(&log).refuse.clear();
        peers.push(peer("machine-d", Some(8.0), true));
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        assert_eq!(calls(&log).heads[2].rpc.len(), 1);
        runner.stop().await;
    }

    /// As above, with links that rank the members against largest-first, the order the role in `apply`
    /// knows: `pick_set`'s order must not reach the print, or every `apply` reloads this head.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_that_failed_alone_doesnt_reload_whatever_the_link_order() {
        let (mut runner, log, mut peers) = split_head_alone_with(true).await;
        let model = model(36, 10.0);
        calls(&log).links = [(node("machine-b"), r(130)), (node("machine-c"), d(8))].into();
        calls(&log).refuse = [node("machine-b"), node("machine-c")].into();
        kill_head(&runner).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert!(calls(&log).heads[1].rpc.is_empty(), "alone again");
        assert_eq!(lock(&runner.state).chosen, None);
        {
            let calls = calls(&log);
            let tried: Vec<EndpointId> = calls
                .tunnels
                .iter()
                .filter(|(_, hello, _)| !hello.standby)
                .map(|(n, _, _)| *n)
                .collect();
            assert_eq!(
                tried,
                [node("machine-c"), node("machine-b")],
                "the link order, not largest-first"
            );
        }

        for _ in 0..3 {
            runner
                .apply(
                    &split_loom(Some(ME), peers.clone()),
                    &model,
                    &Gate::Run,
                    true,
                )
                .await;
            tokio::time::sleep(Duration::from_secs(10)).await;
            settle().await;
        }
        assert_eq!(calls(&log).heads.len(), 2, "no reload for the same members");

        // An arrival still re-arms it.
        calls(&log).refuse.clear();
        peers.push(peer("machine-d", Some(8.0), true));
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        assert_eq!(calls(&log).heads[2].rpc.len(), 1);
        runner.stop().await;
    }

    /// A split internet loom headed here, this machine giving 16 GB of a 36-layer 20 GB model, with
    /// `members`' given memory and paths. Doesn't wait out the 5 s debounce.
    async fn split_head_with_links(
        members: &[(&str, f64, PeerLink)],
    ) -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        calls(&log).links = members
            .iter()
            .map(|&(m, _, link)| (node(m), link))
            .collect();
        let mut runner = LanRunner::new(LOOM.into(), env);
        let peers: Vec<Peer> = members
            .iter()
            .map(|&(m, gb, _)| peer(m, Some(gb), true))
            .collect();
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model(36, 20.0),
                &Gate::Run,
                true,
            )
            .await;
        (runner, log, peers)
    }

    /// The port of `machine_id`'s latest tunnel, which isn't a standby notice.
    fn assigned_port(calls: &Calls, machine_id: &str) -> u16 {
        let ((_, layers, _, standby), port) = last_tunnel(calls, machine_id);
        assert!(layers.is_some() && !standby, "{machine_id} is assigned");
        port
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_prefers_a_direct_member_over_a_relayed_tie() {
        let (mut runner, log, _) =
            split_head_with_links(&[("machine-a", 8.0, r(130)), ("machine-z", 8.0, d(8))]).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].rpc, [assigned_port(&calls, "machine-z")]);
            let dialled: HashSet<EndpointId> = calls.dials.iter().copied().collect();
            assert_eq!(dialled, [node("machine-a"), node("machine-z")].into());
        }
        assert!(eventually(|| notices(&log, "machine-a").len() == 1).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_waits_for_a_path_to_settle() {
        let (mut runner, log, _) = split_head_with_links(&[
            ("machine-b", 16.0, PeerLink::Unknown),
            ("machine-c", 8.0, r(130)),
        ])
        .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(
            calls(&log).heads.is_empty(),
            "the relay may still go direct"
        );

        calls(&log).links.insert(node("machine-c"), d(8));
        tokio::time::sleep(Duration::from_secs(2)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].rpc, [assigned_port(&calls, "machine-c")]);
        }
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_takes_the_relay_when_nothing_settles() {
        let (mut runner, log, _) = split_head_with_links(&[
            ("machine-b", 16.0, PeerLink::Unknown),
            ("machine-c", 8.0, r(130)),
        ])
        .await;
        tokio::time::sleep(Duration::from_millis(14_900)).await;
        settle().await;
        assert!(calls(&log).heads.is_empty(), "10 s after the debounce");

        tokio::time::sleep(Duration::from_millis(200)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].rpc, [assigned_port(&calls, "machine-c")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-c"])));
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_doesnt_wait_without_a_choice() {
        let (mut runner, log, _) = split_head_with_links(&[("machine-b", 8.0, r(130))]).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].rpc, [assigned_port(&calls, "machine-b")]);
            assert!(calls.dials.is_empty(), "{:?}", calls.dials);
        }
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_alone_never_dials() {
        let (mut runner, log, _) = split_head_alone().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert!(calls.dials.is_empty(), "{:?}", calls.dials);
        }
        runner.stop().await;
    }

    /// `split_head_with_links` where machine-b, 16 GB, reads unknown because its dial never finishes,
    /// and machine-c, 8 GB, reads `c_link`.
    async fn split_head_b_hanging(
        c_link: PeerLink,
    ) -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let started = split_head_with_links(&[
            ("machine-b", 16.0, PeerLink::Unknown),
            ("machine-c", 8.0, c_link),
        ])
        .await;
        calls(&started.1).dials_hang.insert(node("machine-b"));
        started
    }

    /// A dial that hangs doesn't hold up a pick that doesn't need it, and doesn't run on into the
    /// reload, whose tunnel to that member could race it for the connection `link` reads.
    #[tokio::test(start_paused = true)]
    async fn split_head_doesnt_wait_for_a_dial_it_doesnt_need() {
        let (mut runner, log, _) = split_head_b_hanging(d(8)).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert_eq!(
            calls(&log).hanging,
            1,
            "still dialling b until the first read"
        );
        assert!(calls(&log).heads.is_empty());

        tokio::time::sleep(Duration::from_secs(1)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].rpc, [assigned_port(&calls, "machine-c")]);
            assert_eq!(calls.hanging, 0, "no dial runs on into the reload");
        }
        runner.stop().await;
    }

    /// The settle ends at 10 s with a dial still hanging: that dial is dropped too.
    #[tokio::test(start_paused = true)]
    async fn split_head_settle_ends_with_a_dial_that_hangs() {
        let (mut runner, log, _) = split_head_b_hanging(r(130)).await;
        tokio::time::sleep(Duration::from_millis(15_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].rpc, [assigned_port(&calls, "machine-c")]);
            assert_eq!(calls.hanging, 0);
        }
        runner.stop().await;
    }

    /// Mid-settle, 6 s after the arm: b's dial hangs and c is relayed.
    async fn split_head_settling() -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let started = split_head_b_hanging(r(130)).await;
        tokio::time::sleep(Duration::from_secs(6)).await;
        settle().await;
        assert!(calls(&started.1).heads.is_empty());
        assert_eq!(calls(&started.1).hanging, 1);
        started
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_leaving_the_head_ends_the_settle_at_once() {
        let (mut runner, log, peers) = split_head_settling().await;
        runner
            .apply(
                &split_loom(Some("machine-b"), peers),
                &model(36, 20.0),
                &Gate::Run,
                true,
            )
            .await;
        settle().await;
        assert_eq!(calls(&log).hanging, 0, "the dials end with the settle");
        assert!(eventually(|| runner.status().0 != LoomState::Loading).await);
        assert_eq!(calls(&log).workers.len(), 1);

        tokio::time::sleep(Duration::from_secs(15)).await;
        settle().await;
        assert!(calls(&log).heads.is_empty(), "this machine isn't the head");
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_stop_ends_the_settle_at_once() {
        let (mut runner, log, _) = split_head_settling().await;
        runner.stop().await;
        settle().await;
        assert_eq!(calls(&log).hanging, 0, "the dials end with the settle");

        tokio::time::sleep(Duration::from_secs(15)).await;
        settle().await;
        assert!(calls(&log).heads.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_new_arm_replaces_the_settle_at_once() {
        let (mut runner, log, peers) = split_head_settling().await;
        // Now it covers the model: the new arm has no choice to make and doesn't wait for the old one.
        runner
            .apply(
                &split_loom_giving(24.0, peers),
                &model(36, 20.0),
                &Gate::Run,
                true,
            )
            .await;
        settle().await;
        assert_eq!(calls(&log).hanging, 0, "the dials end with the settle");

        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1, "6 s + 5 s, inside the old 15 s");
            assert!(calls.heads[0].rpc.is_empty());
        }
        runner.stop().await;
    }

    /// `machine-a` relayed at 130 ms and `machine-z` at 140 ms, 8 GB each: a is chosen after the 10 s
    /// settle, and serves.
    async fn split_head_on_two_relays() -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let (runner, log, peers) =
            split_head_with_links(&[("machine-a", 8.0, r(130)), ("machine-z", 8.0, r(140))]).await;
        tokio::time::sleep(Duration::from_millis(15_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].rpc, [assigned_port(&calls, "machine-a")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-a"])));
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        (runner, log, peers)
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_rechooses_on_any_reload() {
        let (mut runner, log, peers) = split_head_on_two_relays().await;
        calls(&log).links.insert(node("machine-z"), d(8));
        let model = model(36, 20.0);

        // A better link alone moves nothing.
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_secs(20)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "sticky");

        runner
            .apply(
                &split_loom_giving(16.5, peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-z")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        assert!(eventually(|| notices(&log, "machine-a").len() == 1).await);

        // The next apply adopts the pick: its link-free role keeps z, sticky, and nothing re-arms.
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner
            .apply(&split_loom_giving(16.5, peers), &model, &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_secs(20)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2);
        runner.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_rechooses_after_a_crash() {
        let (mut runner, log, _) = split_head_on_two_relays().await;
        calls(&log).links.insert(node("machine-z"), d(8));
        kill_head(&runner).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-z")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        runner.stop().await;
    }

    /// A member that came online during the debounce re-arms nothing, and the pick still sees it.
    #[tokio::test(start_paused = true)]
    async fn split_head_picks_from_who_is_ready_at_the_reload() {
        let (mut runner, log, mut peers) = split_head_on_two_relays().await;
        let model = model(36, 20.0);
        runner
            .apply(
                &split_loom_giving(16.5, peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        calls(&log).links.insert(node("machine-d"), d(8));
        peers.push(peer("machine-d", Some(8.0), true));
        runner
            .apply(&split_loom_giving(16.5, peers), &model, &Gate::Run, true)
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-d")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-d"])));
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn lan_head_never_dials() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert!(calls.dials.is_empty(), "{:?}", calls.dials);
            assert_eq!(calls.heads[0].rpc, [assigned_port(&calls, "machine-b")]);
        }
        runner.stop().await;
    }

    /// Applies `peers` to a split internet loom headed here, this machine giving 16 GB of a 36-layer
    /// 20 GB model.
    async fn apply_peers(runner: &mut LanRunner<FakeEnv>, peers: &[Peer]) {
        runner
            .apply(
                &split_loom(Some(ME), peers.to_vec()),
                &model(36, 20.0),
                &Gate::Run,
                true,
            )
            .await;
    }

    /// Review Focus 3: a worker's Wi-Fi or RTDB blip. Presence goes while QUIC survives: nothing
    /// reloads and nobody tells b it stands by, past any tick and across applies.
    #[tokio::test(start_paused = true)]
    async fn split_head_keeps_a_worker_whose_presence_blips_while_its_connection_holds() {
        let (mut runner, log, mut peers) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        let b = peers[0].clone();

        gone(&mut peers[0]);
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "no reload for a blip");
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));
        assert!(notices(&log, "machine-b").is_empty(), "b keeps its layers");

        // No timer of its own: only the connection ends it.
        tokio::time::sleep(Duration::from_secs(120)).await;
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(120)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));

        peers[0] = b;
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(
            calls(&log).heads.len(),
            1,
            "nothing re-arms when it returns"
        );
        assert!(notices(&log, "machine-b").is_empty());
        runner.stop().await;
    }

    /// Review Focus 3: when the connection does close, the head reloads by itself within 15 s, with
    /// no apply to tell it, instead of failing the next request.
    #[tokio::test(start_paused = true)]
    async fn split_head_replaces_a_worker_whose_connection_closed() {
        let (mut runner, log, mut peers) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        gone(&mut peers[0]);
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);

        let closed_at = Instant::now();
        calls(&log).rpc_closed.insert(node("machine-b"));
        tokio::time::sleep(SET_TICK).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-c")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-c"])));
        // The tick, plus at most the old process's 5 s stop.
        let spawned = calls(&log).head_spawned[1];
        assert!(spawned.duration_since(closed_at) <= Duration::from_secs(20));
        // The exclusion lasted that pick: it stands by, and can be healed back to.
        assert!(eventually(|| notices(&log, "machine-b").len() == 1).await);
        assert!(lock(&runner.state).heal_from.contains("machine-b"));

        // The next apply adopts the set: b is gone, and nothing re-arms.
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2);
        runner.stop().await;
    }

    /// A worker that goes while its connection is already closed has no grace at all.
    #[tokio::test(start_paused = true)]
    async fn split_head_doesnt_hold_a_worker_whose_connection_is_closed() {
        let (mut runner, log, mut peers) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        calls(&log).rpc_closed.insert(node("machine-b"));
        gone(&mut peers[0]);
        apply_peers(&mut runner, &peers).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-c"])));
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_drops_a_paused_worker_at_once() {
        let (mut runner, log, mut peers) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        peers[0].ready = false;
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-c")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-c"])));
        runner.stop().await;
    }

    /// A member gone from the loom is no peer: `revalidate` closes its connection, so there is nothing
    /// to hold, even if this fake still reads it open.
    #[tokio::test(start_paused = true)]
    async fn split_head_doesnt_hold_a_worker_gone_from_the_members() {
        let (mut runner, log, mut peers) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        peers.remove(0);
        apply_peers(&mut runner, &peers).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-c"])));
        runner.stop().await;
    }

    /// `machine-b`, 16 GB, is the only other member and serves with this head.
    async fn split_head_b_only() -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let peers = vec![peer("machine-b", Some(16.0), true)];
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        (runner, log, peers)
    }

    /// Nobody can replace it, and no apply is coming (its presence never changed): the reload dials it
    /// again rather than go short with nothing left to wake it.
    #[tokio::test(start_paused = true)]
    async fn split_head_redials_a_closed_worker_nobody_can_replace() {
        let (mut runner, log, _) = split_head_b_only().await;
        calls(&log).rpc_closed.insert(node("machine-b"));
        tokio::time::sleep(SET_TICK).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-b")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        tokio::time::sleep(Duration::from_secs(60)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2, "the new connection holds");
        runner.stop().await;
    }

    /// `split_head_b_only`, then b's presence goes, its connection closes and it refuses the re-dial:
    /// the head is short.
    async fn split_head_short_after_b_closed() -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let (mut runner, log, mut peers) = split_head_b_only().await;
        gone(&mut peers[0]);
        apply_peers(&mut runner, &peers).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "held");
        {
            let mut calls = calls(&log);
            calls.rpc_closed.insert(node("machine-b"));
            calls.refuse.insert(node("machine-b"));
        }
        tokio::time::sleep(SET_TICK).await;
        assert!(eventually(|| runner.status().0 == LoomState::Idle).await);
        assert_eq!(
            runner.status(),
            (
                LoomState::Idle,
                None,
                true,
                Some("Needs 4 GB more online".into())
            )
        );
        (runner, log, peers)
    }

    /// While short, a member that becomes ready re-arms the reload. The worker the print still names
    /// (it never left the set by presence) does too, rather than wait up to 8 min for a probe.
    #[tokio::test(start_paused = true)]
    async fn split_head_short_after_a_closed_connection_rearms_when_the_worker_returns() {
        let (mut runner, log, mut peers) = split_head_short_after_b_closed().await;
        calls(&log).refuse.clear();
        peers[0] = peer("machine-b", Some(16.0), true);
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-b")]);
        }
        assert!(probes(&log, "machine-b").is_empty(), "no probe was needed");
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        // Adopted: the next apply re-arms nothing.
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2);
        runner.stop().await;
    }

    /// No apply at all: the probe brings it back. The tick stays off while short, or its turns would
    /// restart the probe's sleep for ever.
    #[tokio::test(start_paused = true)]
    async fn split_head_short_after_a_closed_connection_keeps_probing() {
        let (mut runner, log, _) = split_head_short_after_b_closed().await;
        tokio::time::sleep(RETRY_FIRST + Duration::from_secs(1)).await;
        settle().await;
        assert_eq!(probes(&log, "machine-b"), [0], "refused after 30 s");

        calls(&log).refuse.clear();
        tokio::time::sleep(RETRY_FIRST * 2).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-b")]);
        }
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    /// While short, an apply that finds nobody ready doesn't re-arm the reload, so the probe goes on.
    #[tokio::test(start_paused = true)]
    async fn split_head_short_after_a_closed_connection_stays_armed_with_nobody_ready() {
        let (mut runner, log, peers) = split_head_short_after_b_closed().await;
        let opened = calls(&log).tunnels.len();
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).tunnels.len(), opened, "nothing to reload for");
        assert_eq!(runner.status().0, LoomState::Idle);
        runner.stop().await;
    }

    /// A head that failed alone keeps a worker: with nobody else it re-dials its closed one, rather
    /// than run alone again, which it already can't.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_that_failed_alone_redials_a_closed_worker() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        calls(&log).heads_unready = true;
        let mut runner = LanRunner::new(LOOM.into(), env);
        let model = model(36, 10.0);
        let loom = split_loom(Some(ME), vec![peer("machine-b", Some(8.0), true)]);
        runner.apply(&loom, &model, &Gate::Run, true).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(calls(&log).heads[0].rpc.is_empty(), "alone");
        kill_head(&runner).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));

        calls(&log).rpc_closed.insert(node("machine-b"));
        tokio::time::sleep(SET_TICK).await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[2].rpc, [assigned_port(&calls, "machine-b")]);
        }
        runner.stop().await;
    }

    /// The tick keeps its deadline across the inner loop's other turns: a crash supervision keeps (no
    /// re-split left) doesn't push it back.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_tick_keeps_its_time_across_a_crash() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        calls(&log).heads_unready = true;
        let mut runner = LanRunner::new(LOOM.into(), env);
        let peers = vec![
            peer("machine-b", Some(16.0), true),
            peer("machine-c", Some(8.0), true),
        ];
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        for heads in 2..=1 + CRASH_RESPLITS as usize {
            kill_head(&runner).await;
            assert!(eventually(|| calls(&log).heads.len() == heads).await);
        }
        let loaded_at = calls(&log).head_spawned[2];

        tokio::time::sleep_until(loaded_at + Duration::from_secs(10)).await;
        assert_eq!(calls(&log).heads.len(), 3);
        calls(&log).rpc_closed.insert(node("machine-b"));
        // Supervision has this crash: no re-split left.
        let pid = kill_head(&runner).await;
        assert!(eventually(|| head_pid(&runner).is_some_and(|new| new != pid)).await);

        tokio::time::sleep_until(loaded_at + SET_TICK).await;
        assert!(eventually(|| calls(&log).heads.len() == 4).await);
        // Restarted by the crash, the tick would come at 25 s; the old process's stop takes at most 5 s.
        let reloaded_at = calls(&log).head_spawned[3];
        assert!(reloaded_at.duration_since(loaded_at) < Duration::from_secs(25));
        runner.stop().await;
    }

    /// `machine-a` relayed at 130 ms and `machine-z` direct at 8 ms, 8 GB each: z is chosen, and serves.
    async fn split_head_a_relayed_z_direct() -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let (runner, log, peers) =
            split_head_with_links(&[("machine-a", 8.0, r(130)), ("machine-z", 8.0, d(8))]).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        (runner, log, peers)
    }

    /// z (`peers[1]`) goes offline with its connection closed, so a loads, serves, and z returns and
    /// is told it stands by. Ends with the relayed a chosen, one head more.
    async fn z_leaves_and_returns(
        runner: &mut LanRunner<FakeEnv>,
        log: &SharedCalls,
        peers: &mut [Peer],
    ) {
        let heads = calls(log).heads.len();
        gone(&mut peers[1]);
        calls(log).rpc_closed.insert(node("machine-z"));
        apply_peers(runner, peers).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        assert!(eventually(|| calls(log).heads.len() == heads + 1).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-a"])));
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        let told = notices(log, "machine-z").len();
        calls(log).rpc_closed.clear();
        peers[1] = peer("machine-z", Some(8.0), true);
        apply_peers(runner, peers).await;
        assert!(eventually(|| notices(log, "machine-z").len() == told + 1).await);
        assert_eq!(calls(log).heads.len(), heads + 1);
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_moves_back_to_a_direct_worker_that_returns() {
        let (mut runner, log, mut peers) = split_head_a_relayed_z_direct().await;
        z_leaves_and_returns(&mut runner, &log, &mut peers).await;
        let told_a = notices(&log, "machine-a").len();
        let ready_at = head_ready_at(&runner);

        // Due for several ticks by now, and it still waits out the 2 minutes after going ready.
        tokio::time::sleep_until(ready_at + Duration::from_secs(110)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2);

        tokio::time::sleep_until(ready_at + Duration::from_secs(190)).await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[2].rpc, [assigned_port(&calls, "machine-z")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        assert!(eventually(|| notices(&log, "machine-a").len() > told_a).await);

        // The next apply adopts it, and a stands by: nothing moves.
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(30)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 3);
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_heal_waits_for_idle() {
        let (mut runner, log, mut peers) = split_head_a_relayed_z_direct().await;
        z_leaves_and_returns(&mut runner, &log, &mut peers).await;

        let request = runner.meter.begin(Instant::now());
        tokio::time::sleep(Duration::from_secs(300)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 2, "a request is in flight");

        drop(request);
        tokio::time::sleep(Duration::from_secs(30)).await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        runner.stop().await;
    }

    /// The anti-goal: a member that comes online never reshuffles a set that serves, whatever its link.
    #[tokio::test(start_paused = true)]
    async fn split_head_stays_on_a_relayed_set_when_a_direct_member_arrives() {
        let (mut runner, log, mut peers) =
            split_head_with_links(&[("machine-a", 8.0, r(130))]).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        calls(&log).links.insert(node("machine-z"), d(8));
        peers.push(peer("machine-z", Some(8.0), true));
        apply_peers(&mut runner, &peers).await;
        assert!(eventually(|| notices(&log, "machine-z").len() == 1).await);

        tokio::time::sleep(Duration::from_secs(600)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-a"])));
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_moves_to_a_standby_that_went_direct() {
        let (mut runner, log, _) =
            split_head_with_links(&[("machine-a", 8.0, r(130)), ("machine-b", 8.0, r(135))]).await;
        tokio::time::sleep(Duration::from_millis(15_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-a"])));

        calls(&log).links.insert(node("machine-b"), d(8));
        tokio::time::sleep(Duration::from_secs(190)).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-b")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));
        runner.stop().await;
    }

    /// Review Focus 5: a direct pair reading "relay" for half a minute, which this Mac's log shows 11
    /// times in two days, doesn't move the set.
    #[tokio::test(start_paused = true)]
    async fn split_head_relay_flip_doesnt_move_the_set() {
        let (mut runner, log, _) =
            split_head_with_links(&[("machine-z", 8.0, d(8)), ("machine-a", 8.0, d(20))]).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));

        tokio::time::sleep(Duration::from_secs(130)).await;
        calls(&log).links.insert(node("machine-z"), r(130));
        tokio::time::sleep(Duration::from_secs(40)).await;
        calls(&log).links.insert(node("machine-z"), d(8));
        tokio::time::sleep(Duration::from_secs(300)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        runner.stop().await;
    }

    /// A false reading resets the count: a candidate has to read direct for all of the 4 ticks.
    #[tokio::test(start_paused = true)]
    async fn split_head_heal_counts_its_readings_in_a_row() {
        let (mut runner, log, _) = split_head_on_two_relays().await;
        tokio::time::sleep(Duration::from_secs(125)).await;

        // At most 3 ticks in 40 s, twice over, with a relayed reading between.
        calls(&log).links.insert(node("machine-z"), d(8));
        tokio::time::sleep(Duration::from_secs(40)).await;
        calls(&log).links.insert(node("machine-z"), r(140));
        tokio::time::sleep(Duration::from_secs(20)).await;
        calls(&log).links.insert(node("machine-z"), d(8));
        tokio::time::sleep(Duration::from_secs(40)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);

        tokio::time::sleep(Duration::from_secs(30)).await;
        assert!(
            eventually(|| calls(&log).heads.len() == 2).await,
            "4 in a row by now"
        );
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        runner.stop().await;
    }

    /// Once per load, also past the 20 minutes: a heal that z refuses ends on a again, with nobody
    /// left to heal to. The worst case is this one wasted reload.
    #[tokio::test(start_paused = true)]
    async fn split_head_heals_once_per_load() {
        let (mut runner, log, mut peers) = split_head_a_relayed_z_direct().await;
        z_leaves_and_returns(&mut runner, &log, &mut peers).await;
        let ready_at = head_ready_at(&runner);

        tokio::time::sleep_until(ready_at + Duration::from_secs(110)).await;
        calls(&log).refuse.insert(node("machine-z"));
        tokio::time::sleep_until(ready_at + Duration::from_secs(150)).await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[2].rpc, [assigned_port(&calls, "machine-a")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-a"])));
        assert!(lock(&runner.state).heal_from.is_empty());

        // z would accept now.
        calls(&log).refuse.clear();
        tokio::time::sleep(Duration::from_secs(600)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 3);
        tokio::time::sleep(HEAL_GAP).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 3);
        runner.stop().await;
    }

    /// A refusal can be the member's view of the head lagging: it stays eligible, since the probes
    /// never look at it and this is its only way back.
    #[tokio::test(start_paused = true)]
    async fn split_head_heals_back_a_worker_that_refused_at_the_load() {
        let (mut runner, log, _) =
            split_head_with_links(&[("machine-a", 8.0, r(130)), ("machine-z", 8.0, d(8))]).await;
        calls(&log).refuse.insert(node("machine-z"));
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        assert_eq!(calls(&log).heads.len(), 1);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-a"])));

        calls(&log).refuse.clear();
        tokio::time::sleep(Duration::from_secs(190)).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-z")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        runner.stop().await;
    }

    /// A 556 s flip was measured, so a pair can't chain heals: a load that isn't a heal makes z
    /// eligible again, and it waits out the 20 minutes.
    #[tokio::test(start_paused = true)]
    async fn split_head_heals_at_most_every_20_minutes() {
        let (mut runner, log, mut peers) = split_head_a_relayed_z_direct().await;
        z_leaves_and_returns(&mut runner, &log, &mut peers).await;
        tokio::time::sleep(Duration::from_secs(190)).await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        let healed_at = lock(&runner.state).last_heal.unwrap();

        // A load, not a heal.
        z_leaves_and_returns(&mut runner, &log, &mut peers).await;
        assert_eq!(calls(&log).heads.len(), 4);
        assert_eq!(lock(&runner.state).last_heal, Some(healed_at));

        tokio::time::sleep(Duration::from_secs(300)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 4);
        tokio::time::sleep_until(healed_at + HEAL_GAP - Duration::from_secs(1)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 4);

        tokio::time::sleep_until(healed_at + HEAL_GAP + SET_TICK).await;
        assert!(eventually(|| calls(&log).heads.len() == 5).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[4].rpc, [assigned_port(&calls, "machine-z")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        runner.stop().await;
    }

    /// A heal's reload is already paid: it picks among everyone ready now, even one that couldn't have
    /// triggered it.
    #[tokio::test(start_paused = true)]
    async fn split_head_heal_chooses_among_everyone_ready() {
        let (mut runner, log, mut peers) = split_head_a_relayed_z_direct().await;
        z_leaves_and_returns(&mut runner, &log, &mut peers).await;
        {
            let mut calls = calls(&log);
            calls.links.insert(node("machine-z"), d(30));
            calls.links.insert(node("machine-d"), d(8));
        }
        peers.push(peer("machine-d", Some(8.0), true));
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_secs(190)).await;
        assert!(eventually(|| calls(&log).heads.len() == 3).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[2].rpc, [assigned_port(&calls, "machine-d")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-d"])));
        runner.stop().await;
    }

    /// When the running head last went ready.
    fn head_ready_at(runner: &LanRunner<FakeEnv>) -> Instant {
        lock(&runner.state)
            .head
            .as_ref()
            .and_then(|h| h.ready_at)
            .unwrap()
    }

    /// `machine-a` relayed and `machine-z` direct. z refused the load, so it is eligible, and a loaded.
    /// The head's process isn't ready.
    async fn split_head_loading_on_a_relay() -> (LanRunner<FakeEnv>, SharedCalls, Vec<Peer>) {
        let (runner, log, peers) =
            split_head_with_links(&[("machine-a", 8.0, r(130)), ("machine-z", 8.0, d(8))]).await;
        {
            let mut calls = calls(&log);
            calls.refuse.insert(node("machine-z"));
            calls.heads_unready = true;
        }
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-a"])));
        calls(&log).refuse.clear();
        (runner, log, peers)
    }

    /// The meter says nothing during a load: no request can be in flight yet, and a heal would throw
    /// the load away.
    #[tokio::test(start_paused = true)]
    async fn split_head_doesnt_heal_a_head_still_loading() {
        let (mut runner, log, _) = split_head_loading_on_a_relay().await;
        tokio::time::sleep(Duration::from_secs(600)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);
        assert_eq!(runner.status().0, LoomState::Loading);
        assert_eq!(lock(&runner.state).last_heal, None);
        runner.stop().await;
    }

    /// Due all through a long load, and it still gives the head that just went ready the full 2 minutes.
    #[tokio::test(start_paused = true)]
    async fn split_head_heal_counts_from_the_head_going_ready() {
        let (mut runner, log, _) = split_head_loading_on_a_relay().await;
        tokio::time::sleep(Duration::from_secs(300)).await;
        settle().await;

        let port = calls(&log).heads[0].port;
        let _listening = bind_just_freed(port);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        let ready_at = head_ready_at(&runner);

        tokio::time::sleep_until(ready_at + HEAL_AFTER - Duration::from_secs(1)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);

        tokio::time::sleep_until(ready_at + HEAL_AFTER + SET_TICK).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-z"])));
        runner.stop().await;
    }

    /// The exclusion lasts one pick. b's connection closed and c, which can serve instead, refuses:
    /// the refill reaches b, which is online and reachable, and the loom doesn't go short.
    #[tokio::test(start_paused = true)]
    async fn split_head_refill_takes_back_a_closed_worker() {
        let (mut runner, log, _) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        {
            let mut calls = calls(&log);
            calls.refuse.insert(node("machine-c"));
            calls.rpc_closed.insert(node("machine-b"));
        }
        tokio::time::sleep(SET_TICK).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-b")]);
            let ((_, layers, _, _), port) = last_tunnel(&calls, "machine-c");
            assert!(layers.is_some() && port == 0, "c was tried first");
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    /// The refill can't reach b either, so the head is short and no apply is coming. The probes ask b
    /// too: asking only c, which keeps refusing, would leave the loom dark.
    #[tokio::test(start_paused = true)]
    async fn split_head_probes_a_closed_worker_the_refill_couldnt_reach() {
        let (mut runner, log, _) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        {
            let mut calls = calls(&log);
            calls.refuse.insert(node("machine-c"));
            calls.refuse.insert(node("machine-b"));
            calls.rpc_closed.insert(node("machine-b"));
        }
        tokio::time::sleep(SET_TICK).await;
        assert!(eventually(|| runner.status().0 == LoomState::Idle).await);

        calls(&log).refuse.remove(&node("machine-b"));
        tokio::time::sleep(RETRY_FIRST + Duration::from_secs(1)).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-b")]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-b"])));
        runner.stop().await;
    }

    /// A held worker's connection closes mid-request: `llama-server` can crash before the tick, and
    /// the reload that follows goes short. Its return re-arms at once, as after a tick.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_crash_on_a_closed_connection_rearms_when_the_worker_returns() {
        let (mut runner, log, mut peers) = split_head_b_only().await;
        let b = peers[0].clone();
        gone(&mut peers[0]);
        apply_peers(&mut runner, &peers).await;
        settle().await;
        {
            let mut calls = calls(&log);
            calls.rpc_closed.insert(node("machine-b"));
            calls.refuse.insert(node("machine-b"));
        }
        kill_head(&runner).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        assert!(eventually(|| runner.status().0 == LoomState::Idle).await);
        assert_eq!(calls(&log).heads.len(), 1);

        calls(&log).refuse.clear();
        peers[0] = b;
        apply_peers(&mut runner, &peers).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert!(probes(&log, "machine-b").is_empty(), "no probe was needed");
        runner.stop().await;
    }

    /// After a crash the pick still reads a closed worker: a path change exits `llama-server` too, and
    /// here a new dial finds b as good as it was.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_crash_on_a_closed_connection_can_pick_the_same_worker() {
        let (mut runner, log, _) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        calls(&log).rpc_closed.insert(node("machine-b"));
        kill_head(&runner).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-b")]);
        }
        runner.stop().await;
    }

    /// After a crash too, the probes ask a closed worker that ended up a standby: b reads unknown and
    /// c direct, so c is picked. Both refuse and the head is short, with no apply coming.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn split_head_probes_a_closed_standby_after_a_crash() {
        let (mut runner, log, _) = split_head_b_c().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        {
            let mut calls = calls(&log);
            calls.rpc_closed.insert(node("machine-b"));
            calls.links.insert(node("machine-b"), PeerLink::Unknown);
            calls.refuse.insert(node("machine-b"));
            calls.refuse.insert(node("machine-c"));
        }
        kill_head(&runner).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        assert!(eventually(|| runner.status().0 == LoomState::Idle).await);

        calls(&log).refuse.remove(&node("machine-b"));
        tokio::time::sleep(RETRY_FIRST + Duration::from_secs(1)).await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc, [assigned_port(&calls, "machine-b")]);
        }
        runner.stop().await;
    }

    /// A heal cuts any request that starts during its settle, and it just read 4 ticks in a row: its
    /// pick reads once, with no dial and no wait, even though it keeps a relayed worker.
    #[tokio::test(start_paused = true)]
    async fn split_head_heal_doesnt_settle() {
        let (mut runner, log, _) = split_head_with_links(&[
            ("machine-a", 3.0, r(130)),
            ("machine-b", 3.0, r(135)),
            ("machine-z", 3.0, r(140)),
        ])
        .await;
        tokio::time::sleep(Duration::from_millis(15_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        assert_eq!(
            lock(&runner.state).chosen,
            Some(ids(&["machine-a", "machine-b"]))
        );
        let dials = calls(&log).dials.len();

        calls(&log).links.insert(node("machine-z"), d(8));
        // The heal's tick comes 120 or 135 s after the spawn, by when the process read ready. `eventually`
        // (10 s of this clock each) keeps the clock from jumping past the old process's real stop, so
        // the time below means something.
        let loaded_at = calls(&log).head_spawned[0];
        tokio::time::sleep_until(loaded_at + Duration::from_secs(115)).await;
        for _ in 0..3 {
            if eventually(|| calls(&log).heads.len() == 2).await {
                break;
            }
        }
        assert_eq!(calls(&log).heads.len(), 2);
        assert_eq!(
            lock(&runner.state).chosen,
            Some(ids(&["machine-a", "machine-z"]))
        );
        assert_eq!(calls(&log).dials.len(), dials, "no dial");
        // A settle would add its 10 s.
        let healed_at = lock(&runner.state).last_heal.unwrap();
        let spawned = calls(&log).head_spawned[1];
        assert!(spawned.duration_since(healed_at) < LINK_SETTLE);
        runner.stop().await;
    }

    /// A lan loom has neither the grace nor the tick.
    #[tokio::test(start_paused = true)]
    async fn lan_head_has_no_tick_and_no_grace() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let mut peers = vec![
            peer("machine-b", Some(16.0), true),
            peer("machine-c", Some(16.0), true),
        ];
        let model = model(36, 20.0);
        runner
            .apply(&lan_loom(Some(ME), peers.clone()), &model, &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        assert_eq!(calls(&log).heads[0].rpc.len(), 2);

        calls(&log).rpc_closed.insert(node("machine-b"));
        tokio::time::sleep(Duration::from_secs(60)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "no tick");

        // The connection reads open, and presence still ends it.
        calls(&log).rpc_closed.clear();
        peers[1].online = false;
        runner
            .apply(&lan_loom(Some(ME), peers), &model, &Gate::Run, true)
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert_eq!(calls(&log).heads[1].rpc.len(), 1, "no grace");
        runner.stop().await;
    }

    /// Every test's log lines; each test reads its own loom's.
    struct CapturedLog(Mutex<Vec<String>>);

    impl log::Log for CapturedLog {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }

        fn log(&self, record: &log::Record) {
            let mut lines = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            lines.push(record.args().to_string());
        }

        fn flush(&self) {}
    }

    static CAPTURED_LOG: CapturedLog = CapturedLog(Mutex::new(Vec::new()));

    /// Sends this test binary's log to `CAPTURED_LOG`. No other test here sets a logger.
    fn capture_log() {
        static INSTALL: std::sync::Once = std::sync::Once::new();
        INSTALL.call_once(|| {
            log::set_logger(&CAPTURED_LOG).unwrap();
            log::set_max_level(log::LevelFilter::Info);
        });
    }

    /// The `chose` lines of `loom_id`, in order.
    fn chose_lines(loom_id: &str) -> Vec<String> {
        let prefix = format!("lan loom {loom_id}: chose ");
        let lines = CAPTURED_LOG
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        lines
            .iter()
            .filter(|l| l.starts_with(&prefix))
            .cloned()
            .collect()
    }

    /// The log names the path each member read, also when there was no choice and the head dialled
    /// nobody: step 19 of the script reads `chose <M3> relay` with the M3 the only member ready.
    #[tokio::test(start_paused = true)]
    async fn the_log_names_the_links_read_with_or_without_a_choice() {
        capture_log();
        let loom_id = "LM-CHOSE-LINE";
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        calls(&log).links = [(node("machine-a"), r(130)), (node("machine-z"), d(8))].into();
        let mut runner = LanRunner::new(loom_id.into(), env);
        let model = model(36, 20.0);
        let mut peers = vec![
            peer("machine-a", Some(8.0), true),
            peer("machine-z", Some(8.0), true),
        ];
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert_eq!(
            chose_lines(loom_id),
            [
                "lan loom LM-CHOSE-LINE: chose machine-z direct 8 ms; standing by machine-a relay 130 ms"
            ]
        );
        assert_eq!(calls(&log).dials.len(), 2);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        calls(&log).rpc_closed.insert(node("machine-z"));
        peers[1].online = false;
        runner
            .apply(&split_loom(Some(ME), peers), &model, &Gate::Run, true)
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        assert_eq!(
            chose_lines(loom_id)[1],
            "lan loom LM-CHOSE-LINE: chose machine-a relay 130 ms"
        );
        assert_eq!(calls(&log).dials.len(), 2, "no choice: no dial");
        runner.stop().await;
    }

    /// Step 17 of `docs/testing/two-machine-internet-split.md` reads this line.
    #[test]
    fn chose_line_names_what_the_owner_step_reads() {
        assert_eq!(
            chose_line(
                "LM-X",
                &[("z", PeerLink::Direct { rtt_ms: 8 })],
                &[("a", PeerLink::Relay { rtt_ms: 130 })]
            ),
            "lan loom LM-X: chose z direct 8 ms; standing by a relay 130 ms"
        );
        assert_eq!(
            chose_line(
                "LM-X",
                &[("a", d(9)), ("c", PeerLink::Unknown)],
                &[("b", r(130)), ("e", r(140))]
            ),
            "lan loom LM-X: chose a direct 9 ms, c unknown; standing by b relay 130 ms, e relay 140 ms"
        );
        assert_eq!(
            chose_line("LM-X", &[("a", PeerLink::Unknown)], &[]),
            "lan loom LM-X: chose a unknown"
        );
        assert_eq!(
            chose_line("LM-X", &[], &[("a", PeerLink::Unknown)]),
            "lan loom LM-X: chose the head alone; standing by a unknown"
        );
        assert_eq!(
            chose_line("LM-X", &[], &[]),
            "lan loom LM-X: chose the head alone"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn lan_head_that_fits_still_uses_every_online_member() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = lan_loom(Some(ME), vec![peer("machine-b", Some(8.0), true)]);
        runner
            .apply(&loom, &model(36, 10.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            let ((_, layers, _, standby), port) = last_tunnel(&calls, "machine-b");
            assert!(layers.is_some() && !standby, "b has layers");
            assert_eq!(calls.heads[0].rpc, [port]);
        }
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_tells_standby_members_and_sends_exact_ranges() {
        let (mut runner, log, _) = split_head_b_c().await;
        {
            let calls = calls(&log);
            assert_eq!(
                opened(&calls),
                [
                    (node("machine-b"), Some([18, 35]), false, false),
                    (node("machine-c"), None, false, true),
                ]
            );
            assert_eq!(
                calls.closed,
                [calls.tunnels[1].2],
                "the standby notice closes at once"
            );
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].tensor_split, [18, 19]);
            assert_eq!(calls.heads[0].rpc, [calls.tunnels[0].2]);
        }
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 17]), true, None)).await
        );
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_keeps_the_output_and_no_worker_seeds_it() {
        let (mut runner, log, _) = split_head_b_c().await;
        {
            let calls = calls(&log);
            let (to_b, _) = last_tunnel(&calls, "machine-b");
            assert_eq!(to_b, (node("machine-b"), Some([18, 35]), false, false));
            let head = &calls.heads[0];
            assert_eq!(
                head.extra,
                [
                    "-ot",
                    "^output\\.weight$=MTL0",
                    "--ctx-checkpoints",
                    "0",
                    "--cache-ram",
                    "0"
                ]
            );
            assert_eq!(head.extra[1].split_once('=').unwrap().1, head.devices[0]);
        }
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn lan_head_keeps_the_output_too() {
        for (gpu, device) in [(Some("MTL0"), "MTL0"), (None, "CPU")] {
            let (env, log) = FakeEnv::new(gpu, &[]);
            let mut runner = LanRunner::new(LOOM.into(), env);
            let loom = lan_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
            runner
                .apply(&loom, &model(36, 20.0), &Gate::Run, true)
                .await;
            tokio::time::sleep(Duration::from_millis(5_100)).await;
            settle().await;
            assert_eq!(
                calls(&log).heads[0].extra,
                ["-ot".to_owned(), format!("^output\\.weight$={device}")]
            );
            runner.stop().await;
        }
    }

    /// Review Focus 2: nothing is gained alone, and on Windows and Linux the flag would turn pipeline
    /// parallelism off for nothing.
    #[tokio::test(start_paused = true)]
    async fn head_alone_has_no_output_flag() {
        type Loom = fn(Option<&str>, Vec<Peer>) -> RuntimeLoom;
        for (loom, extra) in [
            (lan_loom as Loom, Vec::new()),
            (split_loom, alone_cache_args(true, false)),
        ] {
            let b = vec![peer("machine-b", Some(16.0), true)];
            let cases: [(&str, Vec<Peer>, &[&str], bool); 3] = [
                ("no workers", Vec::new(), &[], false),
                ("every worker refused", b.clone(), &["machine-b"], false),
                ("no RPC devices", b, &[], true),
            ];
            for (case, peers, refuse, no_rpc_devices) in cases {
                let (mut env, log) = FakeEnv::new(Some("MTL0"), refuse);
                env.no_rpc_devices = no_rpc_devices;
                let mut runner = LanRunner::new(LOOM.into(), env);
                // A model the head covers alone: a short head stops before `spawn_head`.
                runner
                    .apply(&loom(Some(ME), peers), &model(36, 10.0), &Gate::Run, true)
                    .await;
                tokio::time::sleep(Duration::from_millis(5_100)).await;
                settle().await;
                {
                    let calls = calls(&log);
                    assert_eq!(calls.heads.len(), 1, "{case}");
                    assert_eq!(calls.heads[0].extra, extra, "{case}");
                    assert_eq!(calls.heads[0].tensor_split, [36], "{case}");
                }
                runner.stop().await;
            }
        }
    }

    /// `extra` of the first head a loom gets, this machine giving 16 GB of a 36-layer model.
    async fn first_head_extra(loom: &RuntimeLoom, memory_gb: f64, swa_full: bool) -> Vec<String> {
        let (mut env, log) = FakeEnv::new(Some("MTL0"), &[]);
        env.swa_full = swa_full;
        let mut runner = LanRunner::new(LOOM.into(), env);
        runner
            .apply(loom, &model(36, memory_gb), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        let extra = calls(&log).heads[0].extra.clone();
        runner.stop().await;
        extra
    }

    /// The dev override reaches the command line of a split internet head with workers, and no other.
    #[tokio::test(start_paused = true)]
    async fn swa_full_override_reaches_only_a_split_internet_head_with_workers() {
        let worker = || vec![peer("machine-b", Some(16.0), true)];
        let split = split_loom(Some(ME), worker());

        let off = first_head_extra(&split, 20.0, false).await;
        assert_eq!(
            first_head_extra(&split, 20.0, true).await,
            [off, vec!["--swa-full".to_owned()]].concat(),
            "at the end, and nothing else moves"
        );
        assert_eq!(
            first_head_extra(&split, 10.0, true).await,
            alone_cache_args(true, false),
            "a split internet head alone"
        );

        let lan = lan_loom(Some(ME), worker());
        assert_eq!(
            first_head_extra(&lan, 20.0, true).await,
            first_head_extra(&lan, 20.0, false).await,
            "a lan head with a worker"
        );
        assert!(
            first_head_extra(&lan_loom(Some(ME), Vec::new()), 10.0, true)
                .await
                .is_empty(),
            "a lan head alone"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn head_without_an_output_tensor_leaves_it_on_the_last_worker() {
        let (mut env, log) = FakeEnv::new(Some("MTL0"), &[]);
        env.output = None;
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = split_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(
                calls.heads[0].extra,
                ["--ctx-checkpoints", "0", "--cache-ram", "0"]
            );
            let (to_b, _) = last_tunnel(&calls, "machine-b");
            assert_eq!(to_b, (node("machine-b"), Some([18, 35]), true, false));
        }
        runner.stop().await;
    }

    /// A split internet head and `machine-b`, each giving 16 GB (the `g` of the tests below), with an
    /// output tensor of `0.2 * g` GB. Returns after the 5 s debounce.
    async fn split_head_with_a_large_output(model_gb: f64) -> (LanRunner<FakeEnv>, SharedCalls) {
        let (mut env, log) = FakeEnv::new(Some("MTL0"), &[]);
        env.output = Some(OutputTensor {
            name: "output.weight",
            nbytes: 3_200_000_000,
        });
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = split_loom(Some(ME), vec![peer("machine-b", Some(16.0), true)]);
        runner
            .apply(&loom, &model(36, model_gb), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        (runner, log)
    }

    /// Review Focus 4.
    #[tokio::test(start_paused = true)]
    async fn head_share_leaves_room_for_the_output() {
        let (mut runner, log) = split_head_with_a_large_output(20.0).await;
        assert_eq!(calls(&log).heads[0].tensor_split, [16, 21]);
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 15]), true, None)).await
        );
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn head_with_a_large_output_isnt_short() {
        let (mut runner, log) = split_head_with_a_large_output(32.0).await;
        assert_eq!(calls(&log).heads.len(), 1);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_standby_change_does_not_reload() {
        let (mut runner, log, mut peers) = split_head_b_c().await;
        let model = model(36, 20.0);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        peers[1].given_memory_gb = Some(12.0);
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(
            calls(&log).heads.len(),
            1,
            "a standby's memory never reloads"
        );

        // The chosen worker leaves, its connection with it: the standby takes its place.
        calls(&log).rpc_closed.insert(node("machine-b"));
        peers[0].online = false;
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| calls(&log).heads.len() == 2).await);
        {
            let calls = calls(&log);
            assert_eq!(calls.heads[1].rpc.len(), 1);
            let (to_c, port) = last_tunnel(&calls, "machine-c");
            assert_eq!(to_c, (node("machine-c"), Some([21, 35]), false, false));
            assert_eq!(calls.heads[1].rpc, [port]);
        }
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_replaces_refusing_worker_with_next_standby() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &["machine-b"]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = split_loom(
            Some(ME),
            vec![
                peer("machine-b", Some(16.0), true),
                peer("machine-c", Some(8.0), true),
            ],
        );
        let model = model(36, 20.0);
        runner.apply(&loom, &model, &Gate::Run, true).await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].rpc.len(), 1);
            let (n, hello, _) = calls
                .tunnels
                .iter()
                .find(|(_, _, port)| *port == calls.heads[0].rpc[0])
                .unwrap();
            assert_eq!(*n, node("machine-c"));
            assert!(hello.layers.is_some());
            assert!(
                calls.tunnels.iter().all(|(_, h, _)| !h.standby),
                "c is loaded: no notice clears its layers"
            );
        }
        assert_eq!(
            lock(&runner.state).chosen,
            Some(vec!["machine-c".to_owned()])
        );

        runner.apply(&loom, &model, &Gate::Run, true).await;
        // A probe of b would now be accepted.
        calls(&log).refuse.clear();
        tokio::time::sleep(Duration::from_secs(35)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1, "the refill is the loaded set");
        assert!(
            probes(&log, "machine-b").is_empty(),
            "the set covers the model: b isn't probed back"
        );
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_refill_keeps_split_order() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &["machine-d"]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = split_loom(
            Some(ME),
            vec![
                peer("machine-a", Some(6.0), true),
                peer("machine-b", Some(8.0), true),
                peer("machine-d", Some(10.0), true),
            ],
        );
        runner
            .apply(&loom, &model(36, 30.0), &Gate::Run, true)
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            let (to_a, a_port) = last_tunnel(&calls, "machine-a");
            assert_eq!(to_a, (node("machine-a"), Some([19, 25]), false, false));
            let (to_b, b_port) = last_tunnel(&calls, "machine-b");
            assert_eq!(to_b, (node("machine-b"), Some([26, 35]), false, false));
            assert_eq!(calls.heads.len(), 1);
            assert_eq!(calls.heads[0].tensor_split, [19, 7, 11]);
            assert_eq!(calls.heads[0].rpc, [a_port, b_port]);
        }
        assert!(
            eventually(|| runner.status() == (LoomState::Serving, Some([0, 18]), true, None)).await
        );
        runner.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn split_head_tells_a_late_ready_member_it_stands_by() {
        let (mut runner, log, mut peers) = split_head_b_c().await;
        let model = model(36, 20.0);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        peers.push(peer("machine-d", Some(8.0), true));
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| notices(&log, "machine-d").len() == 1).await);
        let port = notices(&log, "machine-d")[0];
        assert!(
            eventually(|| calls(&log).closed.contains(&port)).await,
            "opened, then closed"
        );
        assert_eq!(calls(&log).heads.len(), 1);

        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        settle().await;
        assert_eq!(notices(&log, "machine-d").len(), 1, "told once");

        peers[2].online = false;
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        peers[2].online = true;
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(
            eventually(|| notices(&log, "machine-d").len() == 2).await,
            "told again after it came back"
        );
        assert_eq!(calls(&log).heads.len(), 1);
        runner.stop().await;
    }

    /// The head's split internet loom is short because its only ready member refuses (another engine
    /// build, or its rpc-server gave up). A member that becomes ready later re-arms the reload, which
    /// tries the refusing one again and refills the set with the new one.
    #[tokio::test(start_paused = true)]
    async fn split_head_short_after_a_refusal_takes_a_late_ready_member() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &["machine-b"]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let model = model(36, 20.0);
        let mut peers = vec![peer("machine-b", Some(16.0), true)];
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        let short = (
            LoomState::Idle,
            None,
            true,
            Some("Needs 4 GB more online".into()),
        );
        assert_eq!(runner.status(), short);

        // Nothing changed: no reload (b is probed only after 30 s).
        let tunnels = calls(&log).tunnels.len();
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        assert_eq!(calls(&log).tunnels.len(), tunnels);
        assert_eq!(runner.status(), short);

        peers.push(peer("machine-d", Some(8.0), true));
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        settle().await;
        {
            let calls = calls(&log);
            assert_eq!(calls.heads.len(), 1);
            let ((_, layers, output, standby), port) = last_tunnel(&calls, "machine-d");
            assert!(layers.is_some() && !output && !standby, "d is assigned");
            assert_eq!(calls.heads[0].rpc, [port]);
        }
        assert_eq!(lock(&runner.state).chosen, Some(ids(&["machine-d"])));
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        // Loaded: the refusing b is a standby now, and the set stays.
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(calls(&log).heads.len(), 1);
        runner.stop().await;
    }

    /// A head alone doesn't move for its standbys: none of them reloads it, whatever it gives.
    #[tokio::test(start_paused = true)]
    async fn split_head_alone_stays_when_members_change() {
        let (mut runner, log, mut peers) = split_head_alone().await;
        let model = model(36, 10.0);
        assert!(eventually(|| runner.status().0 == LoomState::Serving).await);

        peers.push(peer("machine-d", Some(32.0), true));
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        assert!(eventually(|| notices(&log, "machine-d").len() == 1).await);

        peers[0].given_memory_gb = Some(64.0);
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;

        peers[1].online = false;
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;
        peers[1].online = true;
        runner
            .apply(
                &split_loom(Some(ME), peers.clone()),
                &model,
                &Gate::Run,
                true,
            )
            .await;

        tokio::time::sleep(Duration::from_secs(10)).await;
        settle().await;
        assert_eq!(
            calls(&log).heads.len(),
            1,
            "a standby never reloads a head alone"
        );
        assert!(
            eventually(|| notices(&log, "machine-c").len() == 2).await,
            "told again after it came back"
        );
        runner.stop().await;
    }

    /// A refill that still falls short opens no tunnel: its workers would pre-seed for a load that
    /// can't run.
    #[tokio::test(start_paused = true)]
    async fn split_head_short_after_a_refill_opens_no_tunnel() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &["machine-b"]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = split_loom(
            Some(ME),
            vec![
                peer("machine-b", Some(16.0), true),
                peer("machine-c", Some(8.0), true),
            ],
        );
        runner
            .apply(&loom, &model(36, 30.0), &Gate::Run, true)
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
        let calls = calls(&log);
        assert!(
            calls
                .tunnels
                .iter()
                .all(|(n, _, _)| *n != node("machine-c")),
            "{:?}",
            opened(&calls)
        );
        assert!(calls.heads.is_empty());
    }

    /// A split internet loom's worker for `machine-head`, its rpc-server ready.
    async fn split_worker() -> (LanRunner<FakeEnv>, SharedCalls) {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        let loom = split_loom(
            Some("machine-head"),
            vec![peer("machine-head", Some(16.0), true)],
        );
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, false)
            .await;
        assert!(eventually(|| runner.status() == (LoomState::Idle, None, false, None)).await);
        (runner, log)
    }

    #[tokio::test]
    async fn worker_reports_standing_by_from_hello() {
        let (mut runner, _log) = split_worker().await;
        let link = Link::new().await;
        let (mut head_side, hello, worker_side) = link
            .stream_with(Hello {
                layers: None,
                standby: true,
                ..test_hello()
            })
            .await;
        let served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        assert_eq!(
            runner.status(),
            (LoomState::Idle, None, false, Some("Standing by".into()))
        );
        let served = tokio::time::timeout(Duration::from_secs(10), served).await;
        assert_eq!(
            served.unwrap().unwrap(),
            Ok(()),
            "a notice doesn't hold the rpc-server"
        );

        let (mut head_side, hello, worker_side) = link
            .stream_with(Hello {
                layers: Some([3, 5]),
                output: true,
                ..test_hello()
            })
            .await;
        let _served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        assert_eq!(
            runner.status(),
            (LoomState::Serving, Some([3, 5]), false, None)
        );
        runner.stop().await;
    }

    #[tokio::test]
    async fn split_worker_holds_a_connection_to_its_head_once() {
        let (mut runner, log) = split_worker().await;
        assert_eq!(calls(&log).holds, [node("machine-head")]);
        runner
            .apply(
                &split_loom(
                    Some("machine-head"),
                    vec![peer("machine-head", Some(16.0), true)],
                ),
                &model(36, 20.0),
                &Gate::Run,
                false,
            )
            .await;
        assert_eq!(
            calls(&log).holds.len(),
            1,
            "a repeated apply doesn't re-hold"
        );
        assert_eq!(calls(&log).releases, 0);
        runner.stop().await;
        assert_eq!(calls(&log).releases, 1);
    }

    #[tokio::test]
    async fn split_worker_moves_its_hold_on_head_change() {
        let (mut runner, log) = split_worker().await;
        let peers = vec![
            peer("machine-head", Some(16.0), true),
            peer("machine-c", Some(32.0), true),
        ];
        runner
            .apply(
                &split_loom(Some("machine-c"), peers),
                &model(36, 20.0),
                &Gate::Run,
                false,
            )
            .await;
        assert_eq!(calls(&log).holds, [node("machine-head"), node("machine-c")]);
        assert_eq!(
            calls(&log).releases,
            0,
            "a move replaces, it doesn't release"
        );
        runner.stop().await;
    }

    #[tokio::test]
    async fn split_worker_releases_its_hold_when_it_becomes_head() {
        let (mut runner, log) = split_worker().await;
        runner
            .apply(
                &split_loom(Some(ME), vec![peer("machine-head", Some(16.0), true)]),
                &model(36, 20.0),
                &Gate::Run,
                true,
            )
            .await;
        assert_eq!(calls(&log).releases, 1);
        assert_eq!(calls(&log).holds.len(), 1);
        runner.stop().await;
        assert_eq!(calls(&log).releases, 1, "nothing left to release");
    }

    #[tokio::test]
    async fn split_worker_releases_its_hold_on_pause_and_holds_again_on_run() {
        let (mut runner, log) = split_worker().await;
        let loom = split_loom(
            Some("machine-head"),
            vec![peer("machine-head", Some(16.0), true)],
        );
        runner
            .apply(
                &loom,
                &model(36, 20.0),
                &Gate::Pause { reason: None },
                false,
            )
            .await; // as head_restarts_after_pause_with_same_members
        assert_eq!(calls(&log).releases, 1);
        runner
            .apply(&loom, &model(36, 20.0), &Gate::Run, false)
            .await;
        assert_eq!(
            calls(&log).holds,
            [node("machine-head"), node("machine-head")]
        );
        runner.stop().await;
    }

    #[tokio::test]
    async fn split_standby_keeps_its_hold() {
        // as worker_reports_standing_by_from_hello
        let (mut runner, log) = split_worker().await;
        let link = Link::new().await;
        let (mut head_side, hello, worker_side) = link
            .stream_with(Hello {
                layers: None,
                standby: true,
                ..test_hello()
            })
            .await;
        let _served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        // The notice can't touch the hold (`on_rpc_stream` takes `&self`); the next reconcile could.
        runner
            .apply(
                &split_loom(
                    Some("machine-head"),
                    vec![peer("machine-head", Some(16.0), true)],
                ),
                &model(36, 20.0),
                &Gate::Run,
                false,
            )
            .await;
        assert_eq!(
            runner.status(),
            (LoomState::Idle, None, false, Some("Standing by".into()))
        );
        assert_eq!(calls(&log).holds.len(), 1);
        assert_eq!(calls(&log).releases, 0);
        runner.stop().await;
    }

    /// A worker whose head went alone: the notice wins over its assignment's closed pipes, for as long
    /// as `head_gone_after` and past it, and its hold stays.
    #[tokio::test]
    async fn former_worker_stands_by_when_told_and_keeps_its_hold() {
        let (mut runner, log) = split_worker().await;
        let link = Link::new().await;
        let (mut head_side, hello, worker_side) = link.stream(Some([3, 5])).await;
        let served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        end_pipe(head_side, served).await;

        let (mut head_side, hello, worker_side) = link
            .stream_with(Hello {
                layers: None,
                standby: true,
                ..test_hello()
            })
            .await;
        let _served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        let standing_by = (LoomState::Idle, None, false, Some("Standing by".into()));
        assert_eq!(runner.status(), standing_by);

        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(546)).await;
        assert_eq!(runner.status(), standing_by);
        tokio::time::resume();
        assert_eq!(calls(&log).holds.len(), 1);
        assert_eq!(calls(&log).releases, 0);
        runner.stop().await;
    }

    #[tokio::test]
    async fn split_worker_releases_its_hold_while_its_head_is_offline() {
        let (mut runner, log) = split_worker().await;
        let with_head = |online| {
            split_loom(
                Some("machine-head"),
                vec![peer("machine-head", Some(16.0), online)],
            )
        };
        runner
            .apply(&with_head(false), &model(36, 20.0), &Gate::Run, false)
            .await;
        assert_eq!(calls(&log).releases, 1);
        assert_eq!(
            runner.status(),
            (
                LoomState::Idle,
                None,
                false,
                Some(reasons::WAITING_FOR_HEAD.into())
            )
        );
        runner
            .apply(&with_head(true), &model(36, 20.0), &Gate::Run, false)
            .await;
        assert_eq!(
            calls(&log).holds,
            [node("machine-head"), node("machine-head")]
        );
        assert_eq!(calls(&log).releases, 1);
        runner.stop().await;
    }

    #[tokio::test]
    async fn lan_worker_never_holds() {
        let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
        let mut runner = LanRunner::new(LOOM.into(), env);
        runner
            .apply(
                &lan_loom(Some("machine-b"), vec![peer("machine-b", Some(16.0), true)]),
                &model(36, 20.0),
                &Gate::Run,
                true,
            )
            .await;
        assert!(
            eventually(|| runner.status() == (LoomState::Idle, None, false, None)).await,
            "a lan worker waiting for its head"
        );
        assert!(calls(&log).holds.is_empty());
        runner.stop().await;
        assert_eq!(calls(&log).releases, 0);
    }

    #[tokio::test]
    async fn split_worker_preseeds_before_acking_layers() {
        let (mut runner, log) = split_worker().await;
        let link = Link::new().await;
        let assignment = Hello {
            layers: Some([3, 5]),
            output: true,
            ..test_hello()
        };
        let (mut head_side, hello, worker_side) = link.stream_with(assignment.clone()).await;
        let _served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        let acked = Instant::now();
        assert_eq!(reply, HelloReply::Ok);
        {
            let calls = calls(&log);
            let seeded: Vec<(&str, &LayerSet)> = calls
                .preseeded
                .iter()
                .map(|(id, set, _)| (id.as_str(), set))
                .collect();
            assert_eq!(
                seeded,
                [(
                    "qwen3-8b-q4km",
                    &LayerSet {
                        layers: vec![3, 4, 5],
                        output: true,
                    }
                )]
            );
            assert!(calls.preseeded[0].2 < acked, "seeded before the Ok");
        }

        // Every TCP client of a tunnel opens a stream with the tunnel's `Hello`.
        let (mut head_side, hello, worker_side) = link.stream_with(assignment).await;
        let _served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        assert_eq!(calls(&log).preseeded.len(), 1, "seeded once per layer set");
        runner.stop().await;
    }

    /// Review Focus 3: this head keeps the output, so the worker seeds only its layers.
    #[tokio::test]
    async fn split_worker_seeds_no_output_when_the_head_keeps_it() {
        let (mut runner, log) = split_worker().await;
        let link = Link::new().await;
        let (mut head_side, hello, worker_side) = link
            .stream_with(Hello {
                layers: Some([3, 5]),
                output: false,
                ..test_hello()
            })
            .await;
        let _served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        assert_eq!(
            calls(&log).preseeded[0].1,
            LayerSet {
                layers: vec![3, 4, 5],
                output: false,
            }
        );
        assert_eq!(
            runner.status(),
            (LoomState::Serving, Some([3, 5]), false, None)
        );
        runner.stop().await;
    }

    /// `worker_reports_waiting_for_head_after_its_head_lets_go` for a split internet loom, whose head's
    /// reload takes longer: the 5 s debounce, the 7 min tunnels and the 120 s device listing.
    #[tokio::test]
    async fn split_worker_reports_waiting_for_head_after_its_head_lets_go() {
        let (mut runner, _log) = split_worker().await;
        let link = Link::new().await;
        let (mut head_side, hello, worker_side) = link
            .stream_with(Hello {
                layers: Some([3, 5]),
                output: true,
                ..test_hello()
            })
            .await;
        let served = tokio::spawn(runner.on_rpc_stream(hello, worker_side));
        let reply: HelloReply = read_frame(&mut head_side.recv).await.unwrap();
        assert_eq!(reply, HelloReply::Ok);
        end_pipe(head_side, served).await;
        let serving = (LoomState::Serving, Some([3, 5]), false, None);
        assert_eq!(runner.status(), serving);

        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(544)).await;
        assert_eq!(runner.status(), serving, "a split internet reload's gap");
        tokio::time::advance(Duration::from_secs(2)).await;
        assert_eq!(
            runner.status(),
            (
                LoomState::Idle,
                None,
                false,
                Some("Waiting for a head".into())
            )
        );
        tokio::time::resume();
        runner.stop().await;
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
            assert_eq!(calls.heads[1].tensor_split, [18, 19]);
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
            assert_eq!(calls.heads[1].tensor_split, [12, 12, 13]);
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

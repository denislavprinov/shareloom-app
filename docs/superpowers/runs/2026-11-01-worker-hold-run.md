# Looms: worker holds a connection to its head

> Built from `docs/superpowers/plans/2026-11-01-worker-hold.md` (Tasks 1–6). Edit the plan and rebuild; don't edit
> the plan text below in this file.

## Running in worca (read first; overrides conflicting plan text)

- **Scope:** Tasks 1–6 of the plan below, in the repo this run works on (`shareloom-app`), on the
  branch `looms/worker-hold` forked from `looms/keep-models`. Read `AGENTS.md`, then the plan's **Spec** files, then the plan.
- **Stacked:** this branch carries the keep-models run, so `AGENTS.md` line numbers in the plan may have
  moved; the Refiner corrects them. Task 2 Step 4's look at a running app's log is an owner step.
- **Plan file:** the plan is in the repo at `docs/superpowers/plans/2026-11-01-worker-hold.md`; it matches the text below.
- **Repo:** you work in a worktree of an existing repo. Never run `git init`, `git remote add`,
  `git push`, and never `cd` to another checkout. Skip the plan's "Commit" steps (and any "work in a
  worktree" line): worca commits the run.
- **Refiner:** fix only real errors (a wrong command, a wrong API, a wrong line reference, a
  contradiction with the code or a stale citation). Don't rename or restructure anything in an
  **Interfaces** block, and don't change file paths, names, types, UI copy, pinned versions or task
  boundaries.
- **Decomposer:** one task file per plan task, in plan order. Put two tasks in one phase only when they
  touch disjoint files and neither needs the other's output; otherwise use consecutive phases. Keep
  every step, test name, assertion and exact value. The last phase is integration-verify: `npm run lint`, `npm run typecheck`, `npm test`, `cargo test --manifest-path src-tauri/Cargo.toml`, and the ignored engine tests the plan names (`-- --ignored engine_`, `--test security -- --ignored`, `--test split_engine -- --ignored`) when their fixtures download.
- **No owner checkpoints:** the owner isn't watching this run. Don't ask questions. Make the ruling
  yourself, record it, and list every ruling in the final report under **Rulings**. A test the plan
  expects to pass that still fails after a reasonable fix: never weaken the test; list it with its
  output under **Failures**.
- **Sidecars:** before any `cargo` command, `npm run sidecars -- --target $(rustc -vV | sed -n 's/host: //p')`.
- **Live app:** `npm run tauri dev` runs in the main checkout with a live loom on this Mac. Don't touch
  it: never kill processes by name (no `pkill`/`killall` on `shareloom-*`), stop only PIDs you started,
  and send nothing to `127.0.0.1:4141`.
- **Firebase:** emulators only (`demo-shareloom`). Never deploy rules or indexes, never read or
  write the production project `shareloom-d0d23`, with or without the Firebase MCP.
- **Owner steps:** don't attempt steps that need the owner's hands: console or account work, a
  browser sign-in, pushing, deploying, macOS permission prompts, physical machines, a VPS, a router,
  the two-machine script runs, or reading a running app's logs. Skip them, keep going, and list them
  with task and step numbers in the final report under **Owner steps left**.
- **Secrets:** never write a secret into a tracked file. `.env.local` belongs to the owner.

# Worker Hold (two-sided hole punching) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A split internet loom's worker holds one stream-less client connection to its head, so iroh hole-punches from the worker's side too and the head's RPC connection gets the direct path; the app log shows which path each connection uses.

**Architecture:** iroh 1.3.0 hole-punches only on a connection where the local side is the QUIC client (`iroh-1.3.0/src/socket/remote_map/remote_state.rs:505-535`). A path the worker opens on its hold reaches the head's RPC connection through path selection: on the head the path is established on the server side of the hold (`handle_path_event`, `:590-598`), `select_path` (`:653-675`) makes it the peer's selected path, and `apply_selected_path` (`:685-`) opens the selected path on every client connection with that peer (`open_path_on_conn` skips only server-side ones, `:1051-1062`), which includes the head's RPC connection, and its packets pass the worker's NAT because the worker's own packets to that address opened the mapping. Today only the head dials (`src-tauri/src/runtime/lan.rs:849-852` → `open_tunnel`), so a worker behind a NAT whose external port varies per destination never gets a direct path. The change adds `Transport::hold` (a redialing, stream-less `shareloom/http/1` connection), a `LanEnv::hold_head`/`release_head` pair the lan runner drives from its role, and the real env's implementation on the transport. Visibility comes from the app's own records (selected path, address changes, net reports) plus a log filter that stops iroh's per-packet spans from rotating the log away.

**Tech Stack:** Rust 1.99.1, iroh =1.3.0 (noq), tokio, tauri-plugin-log =2.10.1 (fern 0.7.1), `log` =0.4.34, `tracing` 0.1.44 (its `log` fallback).

**Spec:** `AGENTS.md` (decisions "Peer transport", "Internet looms", "Internet split looms"; open item "Lan peer with an internet path") and `docs/superpowers/specs/2026-10-31-internet-split-design.md` (lines 159-176: requests and RPC on "whatever path iroh has (direct or relay)", security unchanged from lan, the Known limit). Requirements beyond those come from the task brief and are restated per task.

## Global Constraints

- iroh stays `=1.3.0` (`src-tauri/Cargo.toml:47`); no new ALPN: `shareloom/rpc/1` and `shareloom/http/1` only (`transport.rs:47-48`).
- Security invariants (AGENTS.md "Peer transport"): a non-member is closed with 403 at the handshake (`MemberGuard`, `transport.rs:429-451`); a stream for a loom the peer isn't in is refused; RPC comes only from the loom's current head with the same engine build (`admits_stream`, `transport.rs:380-410`); lan looms never leave the LAN (`LanGuard`, the 451 path guard, `transport.rs:454-541`); no llama.cpp port listens on anything but `127.0.0.1`.
- The hold is for `Mode::Internet` only; it never touches a lan loom's connections.
- Dependency versions are pinned exactly (`"=x.y.z"`), as in `src-tauri/Cargo.toml:23-25`.
- Product word is "loom", never "pool". Log lines are plain sentences in the repo's style (`log::info!("loom {loom_id}: …")`).
- Every `cargo` command on `src-tauri` needs the sidecars first (AGENTS.md "Commands"); engine tests run with `-- --ignored engine_` and download the 19 MB fixture once.
- Execution note for the coordinator: `npm run tauri dev` runs in this checkout; never switch branches there.
- AGENTS.md is the source of truth; its updates are part of this work (Task 6).

## Review Focus

1. Head with no presence `nodeAddr` yet (a fresh member, RTDB lag): the hold must still dial by id through the relay (`transport.rs:1131-1133`) and succeed once the head is online. Pinned in Task 3's `hold_is_a_client_connection_with_no_stream` (dials with `by_relay`, `addr: None`).
2. The internet endpoint rebinds while a hold is up (`set_modes`, `transport.rs:963-988`, clears `conns` and closes the endpoint when a lan loom appears or leaves): the hold must redial on the new endpoint, not stay dead. Pinned in Task 3's `hold_survives_a_rebind`.
3. Head offline or unreachable for an hour: the hold must not spin (one dial per `dial_timeout` 30 s would be fine; one per millisecond is not). Pinned by Task 3's `hold_delay` table and `hold_by_non_member_is_refused_at_handshake` (state settles on `Refused`, the backoff caps at 60 s).
4. This machine becomes head while it holds the old head: the redial loop must stop, and the chat connection that may ride the same cached connection must not be cut. Pinned in Task 4's `split_worker_releases_its_hold_when_it_becomes_head` and Task 3's `dropping_a_hold_keeps_the_cached_connection`.
5. A lan loom's worker (same runner, `Mode::Lan`) must never hold: a lan dial with a relay URL would be rejected by `LanGuard::before_connect` (`transport.rs:470-480`) and a lan path guard would close the connection with 451. Pinned in Task 4's `lan_worker_never_holds` and Task 3's `hold_on_a_lan_only_endpoint_fails_closed`.

---

### Task 1: Log filter and size

The log file is rotated away by iroh's per-packet `poll_send` span (`iroh::socket::transports`, INFO, `iroh-1.3.0/src/socket/transports.rs:964`) and `tracing::span` records: `~/Library/Logs/app.shareloom.desktop/Shareloom.log` held 34 lines (5 KB, all `poll_send`) when checked. These records reach `log` through tracing's `log` feature, which only `noq-udp` ("tracing-log") and `tower` (via axum) turn on today (`cargo tree -e features -i tracing`). `tauri_plugin_log` keeps 40 000 bytes and one rotation by default (`tauri-plugin-log-2.10.1/src/lib.rs:53-54`).

Why per-target levels and not a tracing subscriber: fern's `level_for` matches a target exactly, then each parent module (`fern-0.7.1/src/log_impl.rs:296-311`), so `iroh` → Warn covers every `iroh::…` target. iroh's INFO spans with fields (`poll_send`, `handle_message`, `select_path`, `do_holepunching`) log under the span's own target at INFO (`tracing-0.1.44/src/span.rs:577-588`), the same targets as its debug events, so iroh's debug lines can't be let through without the spans; the app logs what it needs itself (Task 2). Portmapper's `info_span!`s have no fields, so they go to `tracing::span` (off) while its `debug!` events stay (`portmapper-0.19.3/src/current_mapping.rs:97`: `new port mapping {mapping:?}`).

**Files:**
- Modify: `src-tauri/Cargo.toml:23-25` (add `tracing = { version = "=0.1.44", features = ["log"] }` with a comment: the fallback that carries iroh's records into the app log; today only transitive features turn it on)
- Create: `src-tauri/src/logging.rs`
- Modify: `src-tauri/src/lib.rs:47-55`
- Test: `src-tauri/src/logging.rs` (unit tests in the file)

**Interfaces:**
- Produces: `pub fn apply_levels(dispatch: fern::Dispatch) -> fern::Dispatch` (the whole level table, applied to any dispatch; `fern` is `tauri_plugin_log::fern`, re-exported at `tauri-plugin-log-2.10.1/src/lib.rs:37`); `pub const LEVELS: &[(&str, log::LevelFilter)]` (the table below, used by both `apply_levels` and the plugin builder); `pub const LOG_MAX_FILE_SIZE: u128 = 4 * 1024 * 1024`.
- Table: `("iroh", Warn)`, `("noq", Warn)`, `("noq_proto", Warn)`, `("noq_udp", Warn)`, `("netwatch", Warn)`, `("portmapper", Debug)`, `("tracing::span", Off)`, `("tracing::span::active", Off)`; the default level stays `Info`.

- [ ] **Step 1: Write the failing test**

```rust
#[test]
fn levels_drop_iroh_spans_and_keep_portmapper_and_app_records() {
    let (_, logger) = apply_levels(fern::Dispatch::new().level(log::LevelFilter::Info)).into_log();
    let enabled = |target: &str, level: log::Level| {
        logger.enabled(&log::Metadata::builder().target(target).level(level).build())
    };
    assert!(!enabled("iroh::socket::transports", log::Level::Info), "poll_send spans");
    assert!(!enabled("iroh::socket::remote_map::remote_state", log::Level::Info));
    assert!(enabled("iroh::socket::remote_map::remote_state", log::Level::Warn));
    assert!(!enabled("tracing::span", log::Level::Info), "span close records");
    assert!(!enabled("tracing::span::active", log::Level::Trace));
    assert!(enabled("portmapper::current_mapping", log::Level::Debug), "new port mapping");
    assert!(enabled("shareloom_app_lib::runtime::transport", log::Level::Info));
    assert!(!enabled("shareloom_app_lib::runtime::transport", log::Level::Debug));
}
```

- [ ] **Step 2: Run it to see it fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib logging::`
Expected: compile error, `apply_levels` not found.

- [ ] **Step 3: Implement `logging.rs`**

`pub const LEVELS`, `pub fn apply_levels(dispatch: fern::Dispatch) -> fern::Dispatch` (folds `LEVELS` with `Dispatch::level_for`) and `pub const LOG_MAX_FILE_SIZE`. Add `pub mod logging;` to `lib.rs`.

- [ ] **Step 4: Wire the plugin in `lib.rs:47-55`**

`tauri_plugin_log::Builder::new()` has `level_for` (`tauri-plugin-log-2.10.1/src/lib.rs:626`) but no way to pass a prepared `Dispatch` into the file target's levels, so call `.level_for(name, level)` for each entry of `LEVELS`, and `.max_file_size(LOG_MAX_FILE_SIZE)`. Rotation stays `KeepOne`.

- [ ] **Step 5: Run the test and the lint**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib logging::` then `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets`
Expected: PASS; no warnings.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/logging.rs src-tauri/src/lib.rs
git commit -m "Keep iroh's per-packet spans out of the app log"
```

---

### Task 2: The transport logs paths, addresses and net reports

With iroh below warn, the app records the three things the owner step reads: each connection's selected path (direct or relay, remote address, RTT) when it changes, this endpoint's address set as it changes (the port-mapped address appears as a new public `Ip` entry; portmapper's debug line names it), and each net report (`udp_v4`, `global_v4`, `mapping_varies_by_dest`, `preferred_relay`). No `RuntimeStatus` change: nothing in the UI needs it, and the owner step reads the log (YAGNI; contract extension 9 stays unused).

APIs: `Connection::path_events()` (`iroh-1.3.0/src/endpoint/connection.rs:1216`; `PathEvent::{Opened, Closed, Selected, Lagged}` with `remote_addr: TransportAddr`, `path_watcher.rs:55-101`), `Connection::rtt(PathId) -> Option<Duration>` (`connection.rs:1056`), `Connection::paths()` items with `remote_addr()`, `is_ip()`, `is_relay()`, `is_selected()`, `rtt()` (`path_watcher.rs:446-495`), `Endpoint::watch_addr()` (`endpoint.rs:1289`), `Endpoint::net_report()` (`endpoint.rs:1457`; `Report` fields at `net_report/report.rs:18-37`). The existing watcher pattern is `watch_lan_paths` (`transport.rs:513-541`).

**Files:**
- Modify: `src-tauri/src/runtime/transport.rs` (new free functions next to `watch_lan_paths` at 513-541; spawn points in `connection` after the insert at 1150, in `Handler::accept` at 713-716, and in `bind` after `let endpoint = builder.bind().await?;` at 1040)
- Test: `src-tauri/src/runtime/transport.rs` tests module (from 1320)

**Interfaces:**
- Produces: `fn describe_path(remote: &TransportAddr, rtt: Option<Duration>) -> String` (`"direct 203.0.113.5:4242 rtt 23 ms"`, `"relay http://relay.test/ rtt ?"` when the RTT is unknown), `fn addr_diff(old: &EndpointAddr, new: &EndpointAddr) -> (Vec<TransportAddr>, Vec<TransportAddr>)` (added, removed; each sorted), `fn who(alpn: &[u8], node: EndpointId, dialled: bool) -> String` (`"http to 1a2b3c4d"` / `"rpc from 1a2b3c4d"`, the id as `fmt_short()`), `async fn log_paths(who: String, events: PathEventStream, conn: WeakConnectionHandle)` (`PathEvent::Selected` → `log::info!("iroh {who}: selected {}", describe_path(&remote_addr, conn.upgrade().and_then(|c| c.rtt(id))))`; `Opened`/`Closed` the same at `debug`; `Lagged` ignored; ends with the connection; `PathEvent` is `#[non_exhaustive]`, so match with a `_ => {}` arm), `async fn log_addrs(mut addrs: impl Watcher<Value = EndpointAddr>)` (one `info` line per change: `iroh address: +Ip 198.51.100.7:50123 -Ip 10.0.0.5:50123`), `async fn log_net_reports(mut reports: impl Watcher<Value = Option<iroh::net_report::NetReport>>)` (one `info` line per change: `iroh net report: udp_v4 true, global_v4 Some(198.51.100.7:50123), mapping varies by dest None, relay Some(https://…) 61 ms`; `NetReport` is `iroh-1.3.0/src/lib.rs:302`'s re-export of `net_report::Report`).

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn describe_path_names_direct_and_relay_paths_with_rtt() {
    let direct = TransportAddr::Ip("203.0.113.5:4242".parse().unwrap());
    assert_eq!(describe_path(&direct, Some(Duration::from_millis(23))), "direct 203.0.113.5:4242 rtt 23 ms");
    assert_eq!(describe_path(&TransportAddr::Relay(relay()), None), format!("relay {} rtt ?", relay()));
}

#[test]
fn addr_diff_lists_added_and_removed_entries() {
    let a = EndpointAddr::new(node()).with_ip_addr(ip("192.168.68.80:5000")).with_ip_addr(ip("10.0.0.5:5000"));
    let b = EndpointAddr::new(node()).with_ip_addr(ip("192.168.68.80:5000")).with_ip_addr(ip("198.51.100.7:50123"));
    let (added, removed) = addr_diff(&a, &b);
    assert_eq!(added, vec![TransportAddr::Ip(ip("198.51.100.7:50123"))]);
    assert_eq!(removed, vec![TransportAddr::Ip(ip("10.0.0.5:5000"))]);
}
```

(`relay()` and `node()` are the tests module's existing helpers at 1419-1426; `ip` here parses a `SocketAddr`.)

- [ ] **Step 2: Run them to see them fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib transport::tests::describe_path transport::tests::addr_diff`
Expected: compile errors, functions not found.

- [ ] **Step 3: Implement the functions and spawn the watchers**

In `connection()` after `self.inner.conns().insert(key, conn.clone())` (1150): `tokio::spawn(log_paths(who(alpn, peer.node_id, true), conn.path_events(), conn.weak_handle()))`, after one `info` line with the initial `paths()` summary (each path through `describe_path`, with `path.rtt()`). In `Handler::accept` (713) the same with `dialled = false` and `conn.alpn()`. In `bind` right after line 1040: `tokio::spawn(log_addrs(endpoint.watch_addr()))` and `tokio::spawn(log_net_reports(endpoint.net_report()))`; both loops end on `Disconnected` (the endpoint closed).

- [ ] **Step 4: Run the tests, then the transport suites**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib transport::` and `cargo test --manifest-path src-tauri/Cargo.toml --test transport`
Expected: PASS, all existing tests still green. Then start the app (`npm run tauri dev` already runs; after a rebuild) with an internet loom synced and read `Shareloom.log`: an `iroh address:` line, an `iroh net report:` line within ~10 s, and `iroh http to …: selected relay …` or `selected direct …` when a peer connects; no `poll_send` lines.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/runtime/transport.rs
git commit -m "Log each connection's selected path and the endpoint's addresses"
```

---

### Task 3: `Transport::hold`

A hold is a dialled `shareloom/http/1` connection to the head with no stream, kept in the transport's cache and redialled when it closes. Decisions:

- **ALPN `shareloom/http/1`.** The head's `Handler::accept` (`transport.rs:713-740`) only awaits `accept_bi` and revalidations on a stream-less connection: no timeout, no `Inbound` call, no per-connection state beyond the QUIC connection (nothing counts connections; presence `load` is the `LoadMeter`). `admits_conn` (`:809-819`) with no `Hello` admits any peer of either mode on revalidation; `MemberGuard::after_handshake` (`:434-451`) closes a non-member with 403 before any of that. The cache key `(head, ALPN_HTTP, Mode::Internet)` is the one member chats use (`supervisor.rs:1527` → `open(mode, peer, ALPN_HTTP, …)`), so chats ride the held connection instead of a second one. RPC's ALPN is head→worker by contract (`admits_stream`, `:380-410`); a third ALPN would need a `Router::accept`, an `UNKNOWN_PROTOCOL` change and tests for no benefit.
- **Keep-alive.** iroh's 5 s keep-alive (`iroh-1.3.0/src/endpoint/quic.rs:157-158`) holds the connection under the 60 s idle timeout (`transport.rs:64`), as it does for a quiet RPC connection today.
- **Backoff.** `hold_delay(failures)`: 0 → 0 s, then 2, 4, 8, 16, 32 s, capped at 60 s. A connection that lived ≥ `HOLD_STABLE` (60 s) resets `failures` to 0 (an immediate redial after a long-lived hold drops); every other outcome counts as a failure. Each dial is already bounded by `dial_timeout(Mode::Internet)` 30 s (`:67`). A `Refused` (403) keeps retrying at the cap: the head may simply not have synced the new member yet; the runner stops the hold on a role change anyway.
- **Dropping a hold** aborts the task and nothing else: the cached connection stays until the allowlist (`revalidate`, `:1058-1074`) or iroh closes it, exactly like every other cached connection, so a chat stream on it isn't cut.
- **Observability.** `HoldState` over a `tokio::sync::watch`, for tests and the log (`info` on `Held`/closed, `warn` on each distinct error).

**Files:**
- Modify: `src-tauri/src/runtime/transport.rs` (new items next to `LocalTunnel` at 671-681; a test-harness accessor next to `conn_paths` at 1157-1172; unit tests in the tests module)
- Test: `src-tauri/tests/transport.rs` (loopback, no engine)

**Interfaces:**
- Produces:
  - `#[derive(Debug, Clone, PartialEq, Eq)] pub enum HoldState { Connecting, Held, Refused(String), Failed(String) }`
  - `pub struct HeadHold { task: JoinHandle<()>, state: watch::Receiver<HoldState> }` with `impl Drop` (abort, as `LocalTunnel`), `pub fn state(&self) -> HoldState`, `pub fn watch(&self) -> watch::Receiver<HoldState>`.
  - `pub fn hold(&self, peer: PeerAddr, loom_id: String) -> HeadHold` on `Transport`: spawns the loop; `Mode::Internet` and `ALPN_HTTP` are fixed inside (no mode parameter exists).
  - `fn hold_delay(failures: u32) -> Duration`, `const HOLD_STABLE: Duration = Duration::from_secs(60)`.
  - `#[cfg(any(test, feature = "test-harness"))] pub fn connection_to(&self, node: EndpointId, alpn: &'static [u8], mode: Mode) -> Option<Connection>` (the cached connection, via `cached`).
- Consumes: `Transport::connection` (private, `:1104-1155`), `OpenError` (`:657-668`), `connection_error` (`:1266-1278`, maps 403 to `Refused("not a member")`), `Connection::closed()` (`connection.rs:943`).

- [ ] **Step 1: Write the failing unit test for the delay table**

```rust
#[test]
fn hold_delay_doubles_from_2s_and_caps_at_60s() {
    let secs: Vec<u64> = (0..8).map(|n| hold_delay(n).as_secs()).collect();
    assert_eq!(secs, [0, 2, 4, 8, 16, 32, 60, 60]);
}
```

- [ ] **Step 2: Write the failing integration tests in `tests/transport.rs`**

All use the helpers already there: `internet_node` (644), `online` (651), `by_relay` (659), `loom` (170), `hello` (195), `local_relay`/`spawn_relay_http` (610-620), `refusal` (217). Head `a`, worker `b`; both sync `loom(LOOM, NetworkMode::Internet, Layout::Split, &[&other], Some(&a))`.

```rust
#[tokio::test]
async fn hold_is_a_client_connection_with_no_stream() -> anyhow::Result<()> {
    // relay, a, b as in rpc_tunnel_in_internet_mode_through_relay; online(&a)
    let hold = b.transport.hold(by_relay(&a), LOOM.into());
    wait_for_state(&hold, |s| *s == HoldState::Held).await?;          // within 10 s
    let conn = b.transport.connection_to(a.id, ALPN_HTTP, Mode::Internet).expect("cached");
    assert!(conn.side().is_client());
    assert_eq!(a.inbound.calls(), 0, "a hold opens no stream");
    // A chat-style stream reuses the held connection.
    let s = b.transport.open(Mode::Internet, &by_relay(&a), ALPN_HTTP, &hello(LOOM)).await?;
    assert_eq!(round_trip(s, b"hi").await?, b"hi");
    assert_eq!(a.inbound.http_calls.load(Ordering::SeqCst), 1);
    assert_eq!(b.transport.connection_to(a.id, ALPN_HTTP, Mode::Internet).unwrap().stable_id(), conn.stable_id());
    Ok(())
}

#[tokio::test]
async fn hold_by_non_member_is_refused_at_handshake() -> anyhow::Result<()> {
    // a syncs the loom WITHOUT b; b syncs it with a as head
    let hold = b.transport.hold(by_relay(&a), LOOM.into());
    wait_for_state(&hold, |s| matches!(s, HoldState::Refused(_))).await?;
    assert_eq!(hold.state(), HoldState::Refused("not a member".into()));
    assert_eq!(a.inbound.calls(), 0);
    assert!(b.transport.connection_to(a.id, ALPN_HTTP, Mode::Internet).is_none());
    Ok(())
}

#[tokio::test]
async fn hold_grants_no_capability() -> anyhow::Result<()> {
    // hold Held as above, then b tries RPC towards the head
    let rpc = b.transport.rpc_tunnel(Mode::Internet, &by_relay(&a), hello(LOOM)).await.expect_err("rpc to the head");
    assert_eq!(rpc.downcast_ref::<OpenError>(), Some(&OpenError::Refused("this machine is the head".into())));
    // and the head's own RPC to b still works over its own dial
    *b.inbound.rpc.lock().unwrap() = RpcBehaviour::Echo;
    let s = a.transport.open(Mode::Internet, &by_relay(&b), ALPN_RPC, &hello(LOOM)).await?;
    assert_eq!(round_trip(s, b"rpc").await?, b"rpc");
    Ok(())
}

#[tokio::test]
async fn revalidate_closes_a_removed_members_hold() -> anyhow::Result<()> {
    // hold Held; then a.sync(&[]); a.transport.revalidate();
    wait_for_state(&hold, |s| *s != HoldState::Held).await?;
    wait_for_state(&hold, |s| *s == HoldState::Refused("not a member".into())).await?; // the redial, ≤ 2 s backoff
    Ok(())
}

#[tokio::test]
async fn dropping_a_hold_keeps_the_cached_connection() -> anyhow::Result<()> {
    // hold Held; let id = connection_to(..).unwrap().stable_id(); drop(hold);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let conn = b.transport.connection_to(a.id, ALPN_HTTP, Mode::Internet).expect("still cached");
    assert_eq!(conn.stable_id(), id);
    assert!(conn.close_reason().is_none());
    Ok(())
}

#[tokio::test]
async fn hold_survives_a_rebind() -> anyhow::Result<()> {
    // hold Held; let before = stable_id; b.transport.set_modes(true, true).await?; (lan joins internet)
    wait_for_state(&hold, |s| *s != HoldState::Held).await?;
    wait_for_state(&hold, |s| *s == HoldState::Held).await?;                    // within 15 s
    assert_ne!(b.transport.connection_to(a.id, ALPN_HTTP, Mode::Internet).unwrap().stable_id(), before);
    Ok(())
}

#[tokio::test]
async fn hold_on_a_lan_only_endpoint_fails_closed() -> anyhow::Result<()> {
    let a = Node::lan("machine-a").await?; let b = Node::lan("machine-b").await?; // lan loom both sides
    let hold = b.transport.hold(a.lan_addr(), LAN_LOOM.into());
    wait_for_state(&hold, |s| matches!(s, HoldState::Failed(_))).await?;
    assert_eq!(hold.state(), HoldState::Failed("mode off".into()));
    assert!(b.transport.connection_to(a.id, ALPN_HTTP, Mode::Lan).is_none(), "no lan connection either");
    Ok(())
}
```

Add one helper: `async fn wait_for_state(hold: &HeadHold, pred: impl Fn(&HoldState) -> bool) -> anyhow::Result<()>` (a `watch` receiver loop under a 15 s timeout).

- [ ] **Step 3: Run them to see them fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib transport::tests::hold_delay` and `cargo test --manifest-path src-tauri/Cargo.toml --test transport hold`
Expected: compile errors (`hold`, `HeadHold`, `HoldState`, `connection_to` not found).

- [ ] **Step 4: Implement `hold_delay`, `HoldState`, `HeadHold`, `Transport::hold`, `connection_to`**

The loop (the one body the signatures don't determine):

```
failures = 0
loop {
    state = Connecting
    match self.connection(Mode::Internet, &peer, ALPN_HTTP).await {
        Ok(conn) => { state = Held; info "loom {loom_id}: holding a connection to head {short}";
                      opened = now; reason = conn.closed().await; info "…: hold closed: {reason}";
                      failures = if opened.elapsed() >= HOLD_STABLE { 0 } else { failures + 1 } }
        Err(OpenError::Refused(r)) => { state = Refused(r); warn once per distinct state; failures += 1 }
        Err(e) => { state = Failed(e.to_string()); warn once per distinct state; failures += 1 }
    }
    sleep(hold_delay(failures))
}
```

`HeadHold::drop` aborts the task (as `LocalTunnel`, `:676-681`).

- [ ] **Step 5: Run the tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib transport::` and `cargo test --manifest-path src-tauri/Cargo.toml --test transport`
Expected: PASS, including the pre-existing `rpc_stream_only_from_current_head`, `revalidate_closes_removed_member`, `lan_rpc_still_refuses_relay_and_public_addrs_while_internet_bound`.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/src/runtime/transport.rs src-tauri/tests/transport.rs
git commit -m "Add Transport::hold: a stream-less connection a worker keeps to its head"
```

---

### Task 4: The lan runner holds by role

The runner already computes the role per `apply` (`lan.rs:801-865`): `split_role` returns `LanRole::Worker { head: PeerAddr }` for every non-head member of a split internet loom (`lan.rs:268`), standbys included (a standby is a worker the head told to stand by, `lan.rs:970-981`), so "standbys hold too" falls out of the role: their hold is up when a promotion lands. The hold follows the role: start or move on `Worker { head }` when `split_internet`; release on `Head`, `Idle`, pause (`halt`, `:1031-1044`) and `stop` (`:883-885`). Both env calls are synchronous (spawn/abort), so RPC and role changes aren't delayed.

**Files:**
- Modify: `src-tauri/src/runtime/lan.rs:476-509` (trait), `:755-764` (runner field), `:849-862` (apply branches), `:1031-1044` (halt), tests `:1980-1990` (`Calls`), `:2059-2113` (`FakeEnv`), new tests after `:3402`
- Test: `src-tauri/src/runtime/lan.rs` tests module

**Interfaces:**
- Produces on `LanEnv`: `fn hold_head(&self, head: &PeerAddr);` ("Holds a client connection to `head`, replacing any previous hold: a split internet loom's worker or standby, so iroh hole-punches from this side too and applies the path to the head's RPC connection") and `fn release_head(&self);`.
- Runner: field `held: Option<EndpointId>`; private `fn release_hold(&mut self)` (calls `env.release_head()` only if `held.take()` was `Some`).
- `Calls` gains `holds: Vec<EndpointId>` and `releases: usize`; `FakeEnv::hold_head` pushes `head.node_id`, `release_head` increments.

- [ ] **Step 1: Write the failing tests** (helpers: `split_worker()` at 3346, `split_loom`/`lan_loom`/`peer`/`node`/`model` at 1917-1976, `ME`/`LOOM` at 1896-1897, `eventually`, `settle`)

```rust
#[tokio::test]
async fn split_worker_holds_a_connection_to_its_head_once() {
    let (mut runner, log) = split_worker().await;
    assert_eq!(calls(&log).holds, [node("machine-head")]);
    runner.apply(&split_loom(Some("machine-head"), vec![peer("machine-head", Some(16.0), true)]), &model(36, 20.0), &Gate::Run, false).await;
    assert_eq!(calls(&log).holds.len(), 1, "a repeated apply doesn't re-hold");
    assert_eq!(calls(&log).releases, 0);
    runner.stop().await;
    assert_eq!(calls(&log).releases, 1);
}

#[tokio::test]
async fn split_worker_moves_its_hold_on_head_change() {
    let (mut runner, log) = split_worker().await;
    let peers = vec![peer("machine-head", Some(16.0), true), peer("machine-c", Some(32.0), true)];
    runner.apply(&split_loom(Some("machine-c"), peers), &model(36, 20.0), &Gate::Run, false).await;
    assert_eq!(calls(&log).holds, [node("machine-head"), node("machine-c")]);
    assert_eq!(calls(&log).releases, 0, "a move replaces, it doesn't release");
    runner.stop().await;
}

#[tokio::test]
async fn split_worker_releases_its_hold_when_it_becomes_head() {
    let (mut runner, log) = split_worker().await;
    runner.apply(&split_loom(Some(ME), vec![peer("machine-head", Some(16.0), true)]), &model(36, 20.0), &Gate::Run, true).await;
    assert_eq!(calls(&log).releases, 1);
    assert_eq!(calls(&log).holds.len(), 1);
    runner.stop().await;
    assert_eq!(calls(&log).releases, 1, "nothing left to release");
}

#[tokio::test]
async fn split_worker_releases_its_hold_on_pause_and_holds_again_on_run() {
    let (mut runner, log) = split_worker().await;
    let loom = split_loom(Some("machine-head"), vec![peer("machine-head", Some(16.0), true)]);
    runner.apply(&loom, &model(36, 20.0), &Gate::Pause { reason: None }, false).await; // as head_restarts_after_pause_with_same_members (2885)
    assert_eq!(calls(&log).releases, 1);
    runner.apply(&loom, &model(36, 20.0), &Gate::Run, false).await;
    assert_eq!(calls(&log).holds, [node("machine-head"), node("machine-head")]);
    runner.stop().await;
}

#[tokio::test]
async fn split_standby_keeps_its_hold() {
    // as worker_reports_standing_by_from_hello (3361): after the standby Hello is answered Ok
    assert_eq!(calls(&log).holds.len(), 1);
    assert_eq!(calls(&log).releases, 0);
}

#[tokio::test]
async fn lan_worker_never_holds() {
    let (env, log) = FakeEnv::new(Some("MTL0"), &[]);
    let mut runner = LanRunner::new(LOOM.into(), env);
    runner.apply(&lan_loom(Some("machine-b"), vec![peer("machine-b", Some(16.0), true)]), &model(36, 20.0), &Gate::Run, true).await;
    assert!(eventually(|| runner.status() == (LoomState::Idle, None, false, None)).await, "a lan worker waiting for its head");
    assert!(calls(&log).holds.is_empty());
    runner.stop().await;
    assert_eq!(calls(&log).releases, 0);
}
```

- [ ] **Step 2: Run them to see them fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib lan::tests::split_worker_holds lan::tests::split_worker_moves lan::tests::split_worker_releases lan::tests::split_standby_keeps lan::tests::lan_worker_never_holds`
Expected: compile errors (`holds`, `releases`, `hold_head` missing).

- [ ] **Step 3: Implement**

Trait methods and docs at `lan.rs:476-509`; `held` on `LanRunner` (`:755-764`, initialised `None` in `with_meter`); in `apply`'s `Worker { head }` branch (`:849-852`) after `run_worker`: `if split_internet { if self.held != Some(head.node_id) { self.env.hold_head(&head); self.held = Some(head.node_id); } } else { self.release_hold(); }`; `self.release_hold()` first thing in the `Head` branch (`:853`) and in `halt` (`:1031`). `FakeEnv` records as above.

- [ ] **Step 4: Run the lan suite**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib lan::`
Expected: PASS, including `head_change_stops_head_and_starts_worker` (2804) and `worker_reports_standing_by_from_hello` (3361).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/runtime/lan.rs
git commit -m "A split internet worker holds a connection to its head by role"
```

---

### Task 5: The real env and the engine test

`AppLanEnv` (`supervisor.rs:1318-1335`) is one per loom runner and dies with it, so a `HeadHold` stored on it is dropped (task aborted) when the loom stops even without an explicit release. Its `mode` is `Internet` for a split internet loom (`:1461-1466`); the runner never calls `hold_head` otherwise (Task 4), and `Transport::hold` can't dial in lan mode (Task 3).

**Files:**
- Modify: `src-tauri/src/runtime/supervisor.rs:1318-1324` (field), `:1337-1384` (impl), `:1461-1466` (construction)
- Test: `src-tauri/tests/security.rs` (new ignored engine test after `engine_lan_rule_holds_beside_a_split_internet_loom`, 757-870, whose setup it reuses)

**Interfaces:**
- Consumes: `Transport::hold(PeerAddr, String) -> HeadHold`, `Transport::connection_to` (Task 3); `LanEnv::hold_head`/`release_head` (Task 4).
- Produces: `AppLanEnv.hold: Mutex<Option<HeadHold>>`; `hold_head` = `debug_assert_eq!(self.mode, Mode::Internet)`, then replace the slot with `transport.hold(head.clone(), self.loom_id.clone())` (a transport error is a `log::warn!`, nothing else); `release_head` = take the slot.

- [ ] **Step 1: Write the failing engine test**

```rust
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_split_worker_holds_its_head_and_both_keep_serving() {
    // relay, a (worker), b (head); each syncs split_loom(&b, vec![other.internet_peer()]) only (no lan loom),
    // in the order engine_lan_rule_holds_beside_a_split_internet_loom uses (a first, online_with_relay, then b, then a again)
    let head = b.serving(NET_LOOM).await;   assert!(head.is_head);
    let worker = a.serving(NET_LOOM).await; assert!(!worker.is_head);
    let held = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Some(c) = a.transport().connection_to(b.node_id, ALPN_HTTP, Mode::Internet) && c.side().is_client() { break c; }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }).await.expect("A holds a client connection to its head");
    assert!(!held.paths().is_empty());
    let answer = a.chat(NET_LOOM, "Once upon a time", false).send().await.expect("chat");
    assert!(answer.status().is_success());
    assert_eq!(a.transport().connection_to(b.node_id, ALPN_HTTP, Mode::Internet).unwrap().stable_id(), held.stable_id(), "the chat rode the held connection");
    assert!(b.loom(NET_LOOM).state == LoomState::Serving);
}
```

- [ ] **Step 2: Run it to see it fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --test security -- --ignored engine_split_worker_holds`
Expected: FAIL at "A holds a client connection to its head" (no hold yet; `AppLanEnv` doesn't implement the new methods → compile error first).

- [ ] **Step 3: Implement `AppLanEnv`**

Field, construction, the two methods, `use super::transport::HeadHold`.

- [ ] **Step 4: Run the engine tests that touch split looms**

Run: `cargo test --manifest-path src-tauri/Cargo.toml --test security -- --ignored engine_split_worker_holds engine_lan_rule_holds_beside_a_split_internet_loom engine_non_member_node_is_refused_end_to_end` and `cargo test --manifest-path src-tauri/Cargo.toml --test split_engine -- --ignored`
Expected: PASS. `engine_lan_rule_holds_beside_a_split_internet_loom` keeps its outcome: the lan connection either stays on LAN paths or closes with 451 (the hold is one more `Mode::Internet` dial to the same remote; the head's RPC dial already made that remote carry a relay path, so the open item is unchanged in kind).

- [ ] **Step 5: Full check**

Run: `cargo test --manifest-path src-tauri/Cargo.toml` and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets` and `npm run typecheck && npm test`
Expected: PASS; no TS change was needed (no contract extension).

- [ ] **Step 6: Commit**

```bash
git add src-tauri/src/runtime/supervisor.rs src-tauri/tests/security.rs
git commit -m "Wire the worker's head hold into the runtime"
```

---

### Task 6: Owner step and AGENTS.md

Automated tests run on one host: they prove the hold exists, is client-side, grants nothing and follows the role; they cannot prove punching across a real CGNAT. That is the owner step.

**Files:**
- Modify: `docs/testing/two-machine-internet-split.md` (new step 11 after step 10 at lines 74-78, before the data-dir note at 79; new Runs row "Split (direct, worker hold) | path | RTT | ms/token" after the "Split (relay)" row at 93, and the step 11 run beside the "_Not run on real machines yet._" line at 95; keep the existing numbering, AGENTS.md cites "step 9")
- Modify: `AGENTS.md:96` (Peer transport), `:99` (Internet split looms), `:164` (open item), `:12-14` (Status: add the step 11 run to the pending owner steps)

- [ ] **Step 1: Add step 11 to the testing doc**

Content to add, in the doc's step style:

> 11. **Direct path from the worker's hold.** B stays on the phone hotspot. On A's router, delete stale UPnP/NAT-PMP entries for A (Deco app → Advanced → UPnP; the table holds 64 entries) and keep UPnP on. Start the loom with A as head and watch both app logs (`~/Library/Logs/app.shareloom.desktop/Shareloom.log`).
>    - Expected on A within ~30 s of binding: `iroh address: +Ip <public ip>:<port>` (a public address: the port-mapped or QAD one) and a `portmapper::current_mapping` `new port mapping` line; `iroh net report: udp_v4 true, global_v4 Some(…)`. On B: `loom <id>: holding a connection to head <short>`.
>    - Expected within ~60 s of both serving, on A: `iroh rpc to <B>: selected direct <B's public ip>:<port> rtt <15–40> ms` (the RPC connection, not only the hold), and on B: `iroh http to <A>: selected direct …`. Record path type, RTT and ms/token (a 200-token answer from B's Use tab) in the Runs rows "Split (direct, worker hold)"; compare with the "Split (relay)" row.
>    - If A never logs a public `+Ip` or a `new port mapping`: the router (full table, UPnP off, double NAT), not this feature; fix the router and rerun. If A has the public address but both sides stay `selected relay`: B's carrier NAT drops inbound even to a mapped port, or A's router filters by port; file it with both logs' `iroh net report` and `selected` lines. If `selected direct` appears on B's hold but A's RPC connection stays on the relay, iroh didn't propagate the path: file it with both logs (iroh's `apply_selected_path` in `remote_state.rs` is expected to open the selected path on the head's RPC connection).

- [ ] **Step 2: Update AGENTS.md**

- Line 96 ("Peer transport"), after "…(else "Update the app to match the loom")": add "A split internet loom's worker (standbys included) also holds one stream-less `shareloom/http/1` client connection to its head (`Transport::hold`, `LanEnv::hold_head`), because iroh hole-punches only on a connection where the local side is the QUIC client and applies the path it opens to every connection with that peer; without it a worker behind a NAT whose port varies per destination stays on the relay. The hold follows the role (moves on a head change; dropped when the machine becomes head, pauses, leaves or the loom stops), redials with a 2 s → 60 s backoff, grants no capability (no stream, membership checked at the handshake as for every connection), and never exists for lan looms."
- Line 99 ("Internet split looms"), after the sentence ending "…apply to lan looms only.": add "Log: iroh, noq and netwatch records below `warn` and tracing span records are filtered out (`logging.rs`; iroh's per-packet `poll_send` span rotated the log away), portmapper at `debug`; the transport logs each connection's selected path (`direct`/`relay`, address, RTT) as it changes, the endpoint's address changes (a port-mapped address appears as a public `Ip` entry) and each net report (`udp_v4`, `global_v4`, `mapping_varies_by_dest`, relay latency). The log file keeps 4 MiB."
- Line 164 (open item): append "The worker's hold is one more `Mode::Internet` dial to that peer; it changes nothing in kind."
- Status (lines 12-14): add "the worker-hold run (step 11 of `docs/testing/two-machine-internet-split.md`)" to the pending owner steps.

- [ ] **Step 3: Check the docs render and nothing else drifted**

Run: `npm run lint && npm run typecheck` and `git diff --stat`
Expected: no output from lint; the diff touches only the two docs.

- [ ] **Step 4: Commit**

```bash
git add docs/testing/two-machine-internet-split.md AGENTS.md
git commit -m "Document the worker hold and its real-pair check"
```

---

## Self-review

- **Coverage of the brief:** (1) hold with no streams, ALPN decision, standbys, backoff, non-blocking → Tasks 3-4; path propagation is iroh's (cited), checked by the owner step. (2) role following, never lan, open item statement → Tasks 4-6. (3) 403 at handshake, no capability, RPC head-only, removed member closed → Task 3's four tests plus the existing `rpc_stream_only_from_current_head`. (4) visibility: per-target levels, not a subscriber; noise filtered; selected path and port-mapped address logged; no `RuntimeStatus` change → Tasks 1-2. (5) owner step with expected result and failure reading → Task 6. (6) AGENTS.md → Task 6.
- **Open decisions left to the implementer:** none beyond idiom; the one algorithm (hold loop) is spelled out.
- **Types:** `HeadHold`/`HoldState`/`hold(PeerAddr, String)`/`connection_to(EndpointId, &'static [u8], Mode)` are used identically in Tasks 3, 4 (via `LanEnv`), 5.
- **Proportion:** six tasks, test code as assertions, two short algorithms (the level table, the hold loop).

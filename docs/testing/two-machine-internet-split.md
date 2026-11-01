# Two-machine test: split internet loom

A manual script for split internet looms (the internet split plan, Task 13). Run it on real machines
on different networks before a release that touches `src-tauri/src/runtime/`, the relay, presence or
head election, on the same two machines and model as `two-machine-internet.md`, so copies and split
can be compared. Every step lists its expected result; file a bug for any mismatch and fix it in the
owning task's code before the release.

## Setup

- **Machine A** (the loom's owner) at home, behind the home router.
- **Machine B** on a phone hotspot, so A and B are on different networks and NATs.
- **Machine C** (the standby) anywhere with internet. It joins in step 6.
- All three run the same build of this branch and are signed in with different accounts.
- **The relay:** every machine needs one relay it can reach from the internet, set up as in
  `two-machine-internet.md` (the deployed `shareloom-relay`, or another one set with
  `SHARELOOM_RELAY_URL` and `SHARELOOM_IROH_RELAY_URL`). A relay on `127.0.0.1` can't serve two
  networks.
- **The model:** `qwen3-8b-q4km` (a 5 GB file, 7.3 GB of memory, 36 layers). Each machine has the
  memory and disk for a whole copy, so the same A and B also run `two-machine-internet.md`; the
  split still uses both of them (fewest machines, at least two).
- **Disk:** a split loom's Disk check asks for `sizeGB + min(sizeGB, usableModelMemoryGB)` free,
  less what's already here of the model: the whole file plus the worker's tensor cache.
- **Memory to give** (This machine): A gives more than B (for example A 10 GB, B 8 GB), so A is the
  first head and B the worker.

## Steps

1. **Create, join, approve and download.** On A, create an internet loom on `qwen3-8b-q4km` and pick
   **Split**. On B, join it (Discover, or the loom ID); on A, approve B. Both machines download the
   whole file.
   - Expected: Create shows Copies / Split under Internet only, and the loom header and the
     Discover card read "Internet · Split". B is a member on both machines. Each machine's
     Downloaded models list shows "x of y GB" while it downloads, then the full size.
2. **Head and split.** Wait until both machines serve, then open the loom's Overview.
   - Expected: the machine giving more memory (A) holds `head/{loomId}` in RTDB and runs
     `shareloom-llama-server`; B runs `shareloom-rpc-server`. The Overview shows the layer bar over
     A and B ("36 layers · 2 machines"), although each could hold the model alone.
3. **Pre-seed.** Before the first load, watch B's `<app data dir>/rpc-cache/rpc/`; during the load,
   watch A's network traffic (Activity Monitor → Network, or `nettop -p <pid>` on the head's
   `shareloom-llama-server`). Record the first-load time, from both machines downloaded to the loom
   serving.
   - Expected: B's `rpc-cache/rpc/` gains files (16 hex digits each) before the load starts. During
     the load, A's bytes sent stay near the size of B's tensors below the 10 MiB threshold, not B's
     whole share of the model.
4. **Chat and curl, direct.** Send a message from B's Use tab and from A's. On each machine, run the
   Use tab's curl snippet with `-w '%{time_starttransfer}'`.
   - Expected: both replies stream; the head answers both. Record the time to the response headers,
     tokens/s and the path (direct or relay, from the app log) in the Runs table, row Split (direct).
5. **Relay only.** Block outgoing UDP on A as in `two-machine-internet.md` step 4, but don't pause
   A as that step does: a paused machine leaves the split set. Repeat step 4, then remove the rule.
   - Expected: chat still works, through the relay, slower. Record step 4's numbers in the row
     Split (relay). A reload over the relay is bounded by the relay's 2 MiB/s per-client cap
     (`IROH_CLIENT_RX_BPS`).
6. **Standby.** C joins the loom (A approves), downloads the model and comes online.
   - Expected: C shows "Standing by" in the members table on A, B and C, and C's presence carries
     `standby: true`. A's and B's `shareloom-llama-server` and `shareloom-rpc-server` don't restart,
     and chat from B keeps working.
7. **Worker lost mid-answer.** Send a long prompt from A, and while A streams the answer, force-quit
   B's app (Activity Monitor, Task Manager or `kill -9 <pid>`).
   - Expected: the stream ends with the `upstream_failed` error event ("Something went wrong. Try
     again.") instead of hanging. C joins the set (Overview: the layer bar over A and C), the loom
     reloads and the next message is answered.
8. **Head lost.** Relaunch B and wait until it shows "Standing by" (else only C is left beside the
   head), then quit the head's app on A (tray → Quit).
   - Expected: within about 10 s a new head is elected (the online member giving the most memory),
     the loom reloads over the two remaining machines and answers a message from B or C.
9. **Lan and split together** (only if two of the machines share a LAN). Create a lan loom between
   those two machines while the split loom serves, and chat in it; capture with tcpdump as in
   `two-machine-lan.md` step 6.
   - Expected: the lan loom's traffic stays on the LAN, or its lan connection closes with 451
     `lan only` (the open item "Lan peer with an internet path"). Lan traffic never goes through the
     relay or a public address.
10. **Listening ports.** On each machine, run `lsof -nP -iTCP -sTCP:LISTEN | grep -i shareloom`
    (Windows: `netstat -ano`, for the PIDs of the Shareloom processes).
    - Expected: every listening socket is on `127.0.0.1`: the app's endpoint (4141) and the engine's
      ports. Nothing on `*`, `0.0.0.0` or a LAN or public address.
11. **Direct path from the worker's hold.** B stays on the phone hotspot. On A's router, delete stale
    UPnP/NAT-PMP entries for A (Deco app → Advanced → UPnP; the table holds 64 entries) and keep UPnP
    on. Start the loom with A as head and watch both app logs
    (`~/Library/Logs/app.shareloom.desktop/Shareloom.log`).
    - Expected on A within ~30 s of binding: `iroh address: +Ip <public ip>:<port>` (a public address:
      the port-mapped or QAD one; QAD alone gives one with no mapping at all) and a
      `portmapper::current_mapping` `new port mapping Some(…)` line (`new port mapping None` is a
      mapping going away); `iroh net report: udp_v4 true, global_v4 Some(…)` (both come from QAD:
      `false` and `None` mean the relay's QAD is off, `relay/DEPLOY.md`, not the NAT). On B:
      `loom <id>: holding a connection to head <short>`.
    - Expected within ~60 s of both serving, on A:
      `iroh rpc to <B>: selected direct <B's public ip>:<port> rtt <15–40> ms` (the RPC connection,
      not only the hold), and on B: `iroh http to <A>: selected direct …`. Each connection logs a
      `selected` line when it opens and one per change, so A's line comes at its dial if the hold went
      direct first. Record the path type and RTT from those lines and ms/token (a 200-token answer
      from B's Use tab) under the Runs table, with that run's time to headers and tokens/s in its row
      "Split (direct, worker hold)"; compare with the "Split (relay)" row.
    - If A never logs `new port mapping Some(…)` (a public `+Ip` alone is the QAD address;
      `failed to get a port mapping` says why): the router (full table, UPnP off, double NAT), not
      this feature; fix the router and rerun. A's mapping is what makes a direct path possible when
      B's carrier NAT varies its port per destination: iroh's NAT matrix (`tests/patchbay/nat.rs`)
      expects direct with an open head and has that pair against a typical home router ignored, with
      the hold or without it. If A has that mapping but both sides stay `selected relay`: B's carrier
      NAT drops inbound even to a mapped port, or A's router filters by port; file it with both logs'
      `iroh net report` and `selected` lines. `mapping varies by dest` compares answers from several
      relays, so with the one relay it reads `None` or `false` and says nothing about B's NAT. If
      `selected direct` appears on B's hold but A's RPC connection stays on the relay, iroh didn't
      propagate the path: file it with both logs (iroh's `apply_selected_path` in `remote_state.rs` is
      expected to open the selected path on the head's RPC connection).

The app data dir is `~/Library/Application Support/app.shareloom.desktop` (macOS),
`%APPDATA%\app.shareloom.desktop` (Windows) or `~/.local/share/app.shareloom.desktop` (Linux).

## Runs

Record each run: the date, the three machines (model, OS, memory given), the networks, the build,
each step's result (match, or the bug filed), and one table with the copies numbers from
`two-machine-internet.md` beside the split numbers from steps 3–5 and 11:

| Mode | Time to headers | Tokens/s | First-load time |
|---|---|---|---|
| Copies (direct) | | | |
| Copies (relay) | | | |
| Split (direct) | | | |
| Split (relay) | | | |
| Split (direct, worker hold) | | | |

- Step 11: the path type, the RTT and ms/token.
- _Not run on real machines yet._ (owner step: the internet split plan, Task 13; step 11: the worker hold plan, Task 6).

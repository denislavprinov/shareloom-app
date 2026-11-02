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
     Split (relay). A reload over the relay is bounded by the relay's per-client cap
     (`IROH_CLIENT_RX_BPS`, 10 MiB/s on the deployed relay).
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
    on. Run only the app on A: it has the memory for this and no more. Before starting it, check the
    router from A, outside the app: `upnpc -l` (`brew install miniupnpc`) should name a valid IGD and
    an `ExternalIPAddress`; `upnpc -a <A's LAN IP> 40000 40000 UDP 600`, then `upnpc -d 40000 UDP`,
    should both succeed. Record the output. The app's own line, `UPnP mapping failed`, doesn't say
    why. Start the loom with A as head and watch both app logs
    (`~/Library/Logs/app.shareloom.desktop/Shareloom.log`).
    - Expected on A within ~30 s of binding: `iroh address: +Ip <public ip>:<port>` (a public address:
      the port-mapped or QAD one; QAD alone gives one with no mapping at all) and a
      `portmapper::current_mapping` `new port mapping Some(…)` line (`new port mapping None` is a
      mapping going away); `iroh net report: udp_v4 true, global_v4 Some(…)` (both come from QAD:
      `false` and `None` mean the relay's QAD is off, `relay/DEPLOY.md`, not the NAT). On B:
      `loom <id>: holding a connection to head <short>`.
    - Expected within ~60 s of both serving, on A:
      `iroh rpc to <B>: selected direct <B's public ip>:<port> rtt <n> ms` (the RPC connection,
      not only the hold), and on B: `iroh http to <A>: selected direct …`. Each connection logs a
      `selected` line when it opens and one per change, so A's line comes at its dial if the hold went
      direct first. Record the path type and RTT from those lines and ms/token (below) under the Runs
      table, with that run's time to headers and tokens/s in its row "Split (direct, worker hold)";
      compare with the "Split (relay)" row.
    - ms/token: from B, set `URL` and `KEY` from the Use tab's Endpoint and API key fields (the URL
      already ends in `/v1`; the snippet shows only a `$SHARELOOM_API_KEY` placeholder), run this
      three times and record the median of `predicted_per_token_ms`. If `timings` is null, read it
      from the last `data:` line before `data: [DONE]` of the same request with `"stream":true`.
      ```sh
      curl -s "$URL/chat/completions" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
        -d '{"model":"<loomId>","messages":[{"role":"user","content":"Count from 1 to 200."}],"max_tokens":200,"temperature":0,"stream":false}' \
        | jq '.timings | {predicted_n, predicted_per_token_ms}'
      ```
    - Wait 3 minutes after both serve, then read the outcome under **Reading step 11**.
      `grep -c 'iroh::_events' Shareloom.log` should be above 0 on both machines. If it's 0, the event
      records don't reach the log: file it, and read the table from the `selected` lines alone.
12. **Round trip to candidate relays, before renting anything.** Only if step 11 ended on the relay.
    On A at home and on B on the hotspot, run this three times, some minutes apart. Each line is the
    host, its median over the connects that worked, and how many of the 11 worked: curl reports
    `time_connect` as 0 when the connection fails, so those are left out. `none 0/11` means no
    connection, and a low count means a flaky host, whatever its median.
    ```sh
    for host in relay.loomshare.app hel1-speed.hetzner.com nbg1-speed.hetzner.com fsn1-speed.hetzner.com 194.68.225.10 lgbg.alphavps.com 193.9.47.3; do
      for i in 1 2 3 4 5 6 7 8 9 10 11; do
        curl -sI -o /dev/null --connect-timeout 5 -m 8 -w '%{time_namelookup} %{time_connect}\n' "http://$host/"
      done | awk '$2>0 {printf "%.1f\n", ($2-$1)*1000}' | sort -n \
        | awk -v host="$host" '{v[NR]=$0} END {print host, (NR ? (v[int((NR+1)/2)]+v[int(NR/2)+1])/2 : "none"), NR "/11"}'
    done
    ```
    - Record each host's median per machine. A relay path is two legs, so each host's estimate is
      A's value + B's value. The gap is the step 11 `selected relay` rtt minus the
      `relay.loomshare.app` sum: that's what the relay itself may add, and it's unknown whether it
      moves with the relay. An estimate is a host's sum plus the gap.
    - Decision: if `relay.loomshare.app`'s sum minus the best host's sum is at least 10% of step
      11's relayed ms/token, go to step 13 with that host's provider. Otherwise stop: record the
      numbers and keep the relay where it is.
    - Expected from A's side, as of 2026-11-01: about 5 ms to Sofia, 35–45 ms to Germany, about 60 ms
      to Helsinki. B's side has never been measured.
13. **A trial relay, before and after.** Deploy the trial host (`relay/DEPLOY.md`, Moving the relay,
    "Trial name"). Take the "before" on the current relay the same day, with the same model, build
    and prompt, if step 11's numbers are older. Then quit the app on A and on B and restart both with
    `SHARELOOM_RELAY_URL=https://relay-next.loomshare.app SHARELOOM_IROH_RELAY_URL=https://relay-next.loomshare.app npm run tauri dev`.
    Both machines must use it, or the numbers mix two relays.
    - Expected on each machine: `iroh address: +Relay https://relay-next.loomshare.app/`, and
      `iroh net report: udp_v4 true, global_v4 Some(…), … relay Some(https://relay-next.loomshare.app/) <n> ms`.
      `udp_v4 false` means UDP 7842 is closed on the new host: fix the firewall and rerun. Run This
      machine's speed test on both: it must finish and clear the loom's minimums (defaults 50 Mbps
      down, 10 up, 150 ms).
    - Expected once both serve: `iroh rpc to <B>: selected relay https://relay-next.loomshare.app/ rtt <n> ms`.
      If a line says `selected direct`, step 11's conclusion was wrong: rerun step 11. Record that
      rtt, each side's net report ms, and ms/token as in step 11. Compare with the "before", in the
      Runs rows.
    - If a lan loom exists between two machines, rerun step 9: its traffic stays off the relay.
    - Decision: if ms/token improved by at least 10%, cut over (`relay/DEPLOY.md`, "Cutover").
      Otherwise restart both apps without the two overrides, delete the trial server and the
      `relay-next` record, and keep the relay where it is. In both cases record the rtt: it says whether
      the gap in step 12 moved with the relay.
14. **Output layer on the head, before and after.** A gives more memory than B, on one path (direct
    or relay, from the `selected` lines), with nothing else loaded on either machine. Quit both apps
    first, and start A first each time, so A holds the head. Read
    `<app log dir>/engine/llama-server-<loomId>.log` on A (macOS:
    `~/Library/Logs/app.shareloom.desktop/engine/`).
    - **Before:** start A from a terminal with `SHARELOOM_SPLIT_OUTPUT_ON_WORKER=1 npm run tauri dev`,
      then B. Once both serve, run step 11's ms/token `curl` from B three times: it asks for 200
      generated tokens, and each generated token is one logits read. Record the median
      `predicted_per_token_ms` (A's engine log shows the same figure as `eval time = … ms per token`)
      and, for one answer, the bytes into A's `shareloom-llama-server` (`nettop`, as in step 3).
    - **After:** quit both, start A without the variable, then B, and repeat.
    - Expected after: A's `Shareloom.log` says `lan loom <id>: the head keeps output.weight (510 MB)`;
      B's `pre-seeded N tensors` line shows one tensor fewer than before, as long as the split kept
      its layers (A 10 GB and B 8 GB do: 0–19 on A, 20–35 on B, both times); chat works from both
      machines.
    - Expected gain on `qwen3-8b-q4km`: bytes in fall from about 122 MB of logits (200 × 607,744 B) to
      about 3.3 MB of hidden state (200 × 16,384 B), plus any state reads. ms per token falls by about
      591,360 B divided by the link's speed (56 ms at the relay's 10 MiB/s cap; arithmetic, to compare
      with what you measure).
    - Record the path, RTT, median ms per token and bytes in under the Runs table, with tokens/s
      (1000 ÷ ms per token) in the rows "Split (output on worker, same path)" and "Split (output on
      head, same path)". If the pair can hold it, repeat on `gpt-oss-20b-mxfp4`.
    - Bytes in unchanged: the flag isn't taking effect on this model; file it with A's engine log.
      Bytes gone but ms per token not lower: A's GPU is slower at the output multiplication than the
      link was; file it with both machines' models.
15. **No state saves, before and after.** Run on a recurrent model (`qwen3.8-27b-q4km`), best with
    one worker on the relay. Only the head needs the new build for this step; a worker uses the head's
    flags and its own Use tab.
    - Keep the head on the same machine: pause the loom on every worker first, because a worker claims
      an empty head at once and the old head doesn't take it back. Then quit the app on the head,
      start the new build, wait until it holds the head, and resume the workers.
    - Check the flags on the head: `ps ax | grep -- --ctx-checkpoints` shows `--ctx-checkpoints 0
      --cache-ram 0`. A lan loom's head and a head serving alone don't have them.
    - From a worker, run this once per prompt, in this order: the same short prompt twice, then a
      different one. Record first-token time (the time of the first `data:` line with `content` or
      `reasoning_content`), `prompt_ms` and `predicted_per_token_ms`.
      ```sh
      curl -sN "$URL/chat/completions" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
        -d '{"model":"<loomId>","messages":[{"role":"user","content":"What is the capital of France? One word."}],"max_tokens":20,"stream":true}' \
        | while IFS= read -r line; do printf '%s %s\n' "$(date +%T)" "$line"; done
      ```
    - Before the flags (2026-11-01, three machines, one relayed): 127–207 s to the first token, and a
      direct worker's app process moved about 48 MB per save (`nettop -P -x -m udp -L 1 -J
      bytes_in,bytes_out -p <pid>`, once a second).
    - Expected after: no 48 MB bursts on a direct worker; first token about 6–15 s (modelled);
      `predicted_per_token_ms` unchanged.
    - Then measure the cost: with the Thinking switch on, send 4 follow-ups in one chat from the Use
      tab and record each first-token time and the chat's tokens (`usage.prompt_tokens` from the same
      curl with the history). Expect it to grow with the chat, about 40–70 ms per token on that loom
      (modelled), so it passes the old 127–207 s near 3,000 tokens.
    - In the Use tab, with the switch on, the reply's bubble says "Reading the chat, N%", then
      "Thinking", until the first word.
    - Bursts still there: the head isn't running the flags, or another member holds the head. Record
      the path, the machines and each first-token time under the Runs table, in the row "Split (no
      state saves, same path)".
20. **Thinking switch, follow-ups and quality.** On `qwen3.8-27b-q4km`, two machines on the direct
    path, the head on the build with the switch and **giving under 22.2 GB**, so the loom is a split
    with a worker (after the placement plan a covering head serves alone and this step would test the
    wrong thing). `ps ax | grep -- --ctx-checkpoints` on the head shows `--ctx-checkpoints 0`.
    - **First word.** From a worker's Use tab, switch on: ask "What is the longest river in Europe?
      Answer in a few words." Record the time from Send to the first visible word. Measured 2026-11-02 on
      this pair with thinking on: 9.15 s (28 tokens, 24 reasoning chunks; about 6.4 s after taking out
      that probe's first-request paging), 11.7 s (51 tokens, 45 reasoning chunks), none within 14 s on
      three turns still thinking at 60. Switch off, new chat, same question: expected within about 2 s
      (measured 0.66–1.19 s on 18–22-token prompts with `enable_thinking: false`).
    - **Follow-ups.** Switch off. With curl as the Use tab sends it (`stream: true`,
      `return_progress: true`, `chat_template_kwargs: {"enable_thinking": false}`), run one chat of
      six turns, each turn carrying every visible reply so far: (1) the river question, (2) "Which sea
      does it flow into?", (3) "Write 300 words on the history of that sea." with `max_tokens: 600`,
      (4) "Which city on it is the largest?", (5) a question you Stop (Ctrl-C the curl) after about 20
      tokens, then (6) "Which country is that city in?" carrying what you saw of (5). From each final
      chunk record `prompt_n`, `cache_n` and the first-token time.
    - Scoring: turn 1 can't hit. Turns 2, 3, 4 and 6 are hits when `cache_n` ≈ the previous
      `prompt_tokens` + `completion_tokens` (if the stream has no `usage`, use `timings`:
      `prompt_n + cache_n` and `predicted_n`) and the first token comes within about 1.5 s plus 8 ms
      per new token; turn 4, after the 300-word reply, is the decider (a long reply is where
      retokenising fails). Turn 6 is expected to miss (the Stop left the client a token short): record
      it, it isn't a bug. Write "N of 4 hits, turn 4 hit/miss".
    - Decision: turn 4 hits and at least 3 of 4 → the recurrent-model prefix question is closed;
      otherwise checkpoints on the worker come back on the table.
    - **Qwen3 8B, once.** On any loom running `qwen3-8b-q4km`, one prompt with the switch off: the
      stream carries no `reasoning_content`.
    - **Quality**, driving the switch's default. The same five prompts at off, at `reasoning_effort:
      "low"` (switch on, `"reasoning_effort": "low"` in the body) and at the default (switch on,
      nothing added), `max_tokens: 1500`, recording whether the answer is right and the time to the
      first visible word: (a) "What is 17 × 23 − 19 × 12?" (235); (b) "A train leaves at 9:40 and
      arrives at 13:05. How long is the journey in minutes?" (205); (c) "Write a Python function that
      returns the second-largest distinct value in a list, or None if there isn't one." (test it on
      [3, 1, 3, 2] → 2 and [5] → None); (d) "If all bloops are razzies and no razzies are lazzies, can
      a bloop be a lazzie? Answer yes or no, then one sentence." (no); (e) "Sort these by length,
      shortest first: kiwi, fig, banana, apple." (fig, kiwi, apple, banana). Record 15 rows. If off
      gets 4 or 5 right, the default stands; if off drops 2 or more against the default, the owner picks
      on, or `low` as a third state with its numbers.
    - Record each first-word time, the hits, the Qwen3 check and the quality rows under the Runs
      table, in the rows "Split (thinking off, same path)".
21. **`--swa-full`, before and after.** On `gpt-oss-20b-mxfp4` with one worker (the head giving less
    than 13.6 GB), two runs: **before** with nothing set, **after** with `SHARELOOM_SPLIT_SWA_FULL=1`
    in the head app's environment, restarting the head's app between them (keep the head on the same
    machine: pause the workers first, as step 15 says). After: `ps ax | grep -- --swa-full` on the head
    shows the flag and the head's engine log has no "swa_full is not supported" line.
    - Each run, with curl as the Use tab sends it: (1) the river question, switch on (gpt-oss's
      default, medium); (2) "Explain in detail how tides work, with the physics." with `max_tokens:
      1000` (expect a reply, thinking included, past 640 tokens: check `completion_tokens`); (3)
      "Summarise that in one sentence."; then the same three with `reasoning_effort: "low"` in a new
      chat. Record `prompt_n`, `cache_n` and the first-token time of every turn (if the stream has no
      `usage`, use `timings` for this step's token counts: `prompt_n + cache_n` and `predicted_n`).
    - Then one chat built up to about 4,000 `prompt_tokens` (paste step 16's long prompt twice as two
      user turns), and a 200-token count run on it: record `predicted_per_token_ms` before and after.
    - Memory, after each load: on both machines `footprint -p <pid> | tail -2` for the
      `shareloom-llama-server` (head) and `shareloom-rpc-server` (worker); the flag's KV sits on each
      layer's device, so both grow.
    - Reading: before, turn 3 after the long reply has `cache_n` 0 (the ring moved past the
      divergence); after, `cache_n` ≈ the chat so far and its first token comes within about 1.5 s. The
      flag's cost is the per-token difference at 4,000 tokens.
    - Decision: the flag becomes the default (drop the override in `swa_full_args`) only if the
      long-reply follow-up saves more than the per-token loss costs over a 200-token answer at 4,000
      tokens, in the default-effort run; otherwise it stays behind the override and AGENTS.md says so.
      A head that fails to load after the change gives too much for its share: lower the head's slider
      (more layers move to the worker), never raise it, and record both memory readings.

The app data dir is `~/Library/Application Support/app.shareloom.desktop` (macOS),
`%APPDATA%\app.shareloom.desktop` (Windows) or `~/.local/share/app.shareloom.desktop` (Linux).

## Reading step 11

`external_ip` is in A's `new port mapping Some(…)` line (`Upnp(Mapping { … external_ip: … })`; a PCP
mapping names it `external_address`, a NAT-PMP one `external_addr`). `global_v4` is in A's
`iroh net report` line. A mapping is matching when `external_ip` equals `global_v4`'s IP. A's mapped
address is the `typ: Portmapped` entry in A's newest `iroh::_events::direct_addrs` line.
`remote_candidates` is in B's newest `qnt::init` line for A:
`grep 'iroh::_events::qnt::init' Shareloom.log | grep 'remote=<A>' | tail -1`, with `<A>` as in
`iroh http to <A>`. A connection's first such line can read `remote_candidates={}`, which says
nothing: never read the table from it. `qnt::init` lines are B's unless the row says otherwise.
`mapping varies by dest` compares answers from several relays, so with the one relay it reads `None`
or `false` and says nothing about B's NAT; no row needs it. Read the `selected` lines first: both
sides direct is the first row and B's hold direct alone is the last, whatever the mapping shows. A
pair can punch through with no mapping at all. Only a pair still on the relay needs the other rows.

| What the logs show | Outcome | Next |
|---|---|---|
| A logs `iroh rpc to <B>: selected direct …`, B logs `iroh http to <A>: selected direct …`, with or without a mapping | **Direct path opened** | Record the path, rtt, ms/token and whether A had a mapping. Stop: the relay no longer carries this pair's tokens. Skip steps 12 and 13; rent nothing. |
| Mapping present and matching; both still `selected relay` after 3 minutes; `remote_candidates` includes A's mapped address | **Stayed relayed with mapping on: the network refused** | B's carrier or A's router drops it. Record it and go to step 12. |
| Mapping present and matching; both still `selected relay`; `remote_candidates` lacks A's mapped address, or A logs `failed adding local addr` | **Stayed relayed: the address never arrived** | A bug, free to fix, and it may give a direct path. File it with both logs. No step 12 yet. |
| No `new port mapping Some(…)`; `failed to get a port mapping …` repeats (`UPnP mapping failed`, or `PCP …` or `NAT-PMP …` if the probe found that service); `upnpc -l` finds no IGD, or `upnpc -a` fails | **Router has UPnP off, or refuses** | Turn UPnP on in the Deco app, clear stale entries (the table holds 64), rerun. If it can't be done, do the one-run forward below. |
| No mapping in the app, but `upnpc -l` and `upnpc -a` both work | **The router's fine; the app can't reach it** | On a Mac, allow Local Network for Shareloom (or the terminal that ran `tauri dev`) in System Settings → Privacy & Security, restart, rerun. If it still fails, the app's 1 s search may be too short: do the one-run forward and file it. |
| Mapping present, but `external_ip` differs from `global_v4`'s IP | **A second NAT above the router** (an ISP box or carrier NAT) | The mapping can't be reached from the internet. Put the ISP box in bridge mode if it can, and rerun. Otherwise go to step 12. |
| B's hold logs `selected direct`; A's RPC connection stays on the relay | **iroh didn't carry the path over** | File it with both logs (`apply_selected_path` in `remote_state.rs` is expected to open it). Tokens still use the relay, so step 12 applies meanwhile. |

**The one-run forward.** Read A's local port from the `typ: Local` entry for A's LAN IP in A's newest
`iroh::_events::direct_addrs` line: `grep 'iroh::_events::direct_addrs' Shareloom.log | tail -1`
(`DirectAddr { addr: <LAN IP>:<port>, typ: Local }`). `iroh address:` lists only changes, so a bind's
own addresses never appear there. In the Deco app, forward external UDP `<port>` to `<LAN IP>:<port>`,
and keep the app running: the port is random per bind, so the forward lasts until the app restarts or
a first lan loom rebinds the endpoint.
`global_v4`'s port must read the same `<port>`, or the forwarded address isn't the one A publishes. If
it goes direct: a mapping is proven to work here, so fix UPnP, or ask for a fixed-port setting (needs
code, its own plan). If it stays relayed: go to step 12.

## Runs

Record each run: the date, the three machines (model, OS, memory given), the networks, the build,
each step's result (match, or the bug filed), and one table with the copies numbers from
`two-machine-internet.md` beside the split numbers from steps 3–5, 11, 13, 14, 15, 20 and 21:

| Mode | Time to headers | Tokens/s | First-load time |
|---|---|---|---|
| Copies (direct) | | | |
| Copies (relay) | | | |
| Split (direct) | | | |
| Split (relay) | | | |
| Split (direct, worker hold) | | | |
| Split (relay, current relay, step 13 before) | | | |
| Split (relay, trial relay, step 13 after) | | | |
| Split (output on worker, same path) | | | |
| Split (output on head, same path) | | | |
| Split (no state saves, same path) | | | |
| Split (thinking off, same path) | | | |
| Split (swa-full, same path) | | | |

- Step 11: the path type, the RTT and ms/token.
- Step 11: also the `upnpc` result and the outcome's name from Reading step 11.
- Step 12: each host's median on A and on B, each sum and the gap.
- Step 13: the place and provider, `selected relay` rtt, each side's net report ms, ms/token before
  and after, and the decision.
- Step 14: the path, the RTT, median ms/token and the bytes into A's `shareloom-llama-server`, before
  and after.
- Step 15: the path, each first-token time before and after, and each follow-up's first-token time
  with the chat's tokens.
- Step 20: each first-word time on and off, the follow-up hits with turn 4's result, the Qwen3 check,
  and the 15 quality rows.
- Step 21: the flag line, each turn's `prompt_n`, `cache_n` and first-token time at default and low
  effort, ms/token at 4,000 tokens, both machines' memory, before and after, and the decision.
- _Not run on real machines yet._ (owner step: the internet split plan, Task 13; step 11: the worker hold plan, Task 6; step 14: the output-on-head plan, Task 4; steps 20 and 21: the speed-beyond-placement plan, Task 6).

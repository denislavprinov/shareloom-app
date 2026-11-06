# Two-machine test: lan loom

A manual script for the lan runtime (Plan 3 Task 17). Run it on two real machines before a release
that touches `src-tauri/src/runtime/`, presence or head election. Every step lists its expected
result; file a bug for any mismatch and fix it in the owning task's code before the release.

## Setup

- **Machine A** (the loom's owner) and **machine B**, on one LAN behind one router, with private
  addresses (`10/8`, `172.16/12`, `192.168/16`). Run it once on a dual-stack LAN too, where the
  router also hands out global IPv6 (SLAAC): `ifconfig | grep inet6 | grep -v 'fe80\|::1 '` on
  macOS (`ip -6 addr show scope global` on Linux) lists them, and the `prefixlen 64` part is the
  LAN's `/64`. Lan looms work there too: A and B may talk over those addresses, which stay on the
  link.
- Both run the same build of this branch and are signed in with different accounts. On macOS,
  allow the Local Network prompt on both.
- **What each machine gives:** chosen at Create (A) and at the join check (B). It can't change on
  This machine afterwards, so choose it in Step 1. Each machine gives at least the 7.3 GB
  `qwen3-8b-q4km` needs, so either can carry all 36 layers alone (Steps 8, 9 and 11), and B gives
  more than A (for example A 8 GB, B 10 GB). Then B is the first head, and after Step 8 A is the
  head and B a worker, which Steps 9–11 need: B pauses, and is capped, as a worker. A gives 100 %
  of its compute and B 30 %, for Step 10.
- **A third device for capture** that sees A's and B's traffic leaving the LAN: the gateway they
  use (for example a laptop sharing its connection), or a switch mirror port. Without one, run
  Step 6's capture on A and on B themselves.

## Steps

1. **Create, join, approve.** On A, create a lan loom on `qwen3-8b-q4km`. On B, join it
   (Discover's "On this network", or the loom ID); on A, approve B.
   - Expected: B is a member on both machines, and the loom shows in both machines' My looms.
2. **Both download.**
   - Expected: each machine's Downloaded models list (This machine) shows "x of y GB" while it
     downloads, then the full size; the file is `<app data dir>/models/qwen3-8b-q4km.gguf`
     (`.gguf.part` while downloading). Then the loom shows `idle` on both until a head is elected.
3. **A head is elected.**
   - Expected: the machine with more given memory (B) claims `head/{loomId}` in RTDB (the other
     waits 3 s first) and runs `shareloom-llama-server`; the other runs `shareloom-rpc-server`.
     Both reach `serving`. Before it answers the head, the worker's log shows
     `split loom <loomId>: pre-seeded N tensors (…)`: it writes its layers' tensor cache from its own
     file, so the head uploads only the small tensors (watch the head's upload rate: a few MB, not
     the worker's share of the model).
4. **The split.** Open the loom's Overview.
   - Expected: the Model split draws 36 ticks with one avatar per machine, and the two ranges (hover
     an avatar, or read "Your layers" on each machine) cover layers 0–35 with no gap or overlap, in
     proportion to each machine's given memory.
5. **Chat from B, and curl on B.** Send a message from B's Use tab. Then, on B, set
   `SHARELOOM_API_KEY` to B's API key (the Use tab's eye button shows it) and run the Use tab's
   curl snippet.
   - Expected: the reply streams in the Use tab, and curl prints a chat completion.
6. **Capture.** On the capture device, start
   `tcpdump -n -i <if> 'not (net 10.0.0.0/8 or net 172.16.0.0/12 or net 192.168.0.0/16 or net 169.254.0.0/16)'`,
   then have B ask for a 500-token answer (for example "Write 400 words about weaving."). While it
   answers, note B's GPU use for Step 10: B is the head here. On a dual-stack LAN, add
   `or net <the LAN's /64>` (for example `or net 2001:db8:1:2::/64`) and `or net fe80::/10` inside
   the brackets: traffic between A and B on that prefix stays on the link.
   - Expected: no packets except DNS, Firebase (Google addresses) and NTP, and nothing to the relay
     host (resolve `relay.loomshare.app`, or the host in `SHARELOOM_RELAY_URL`, and check that none
     of its addresses shows up).
7. **No internet.** Unplug the router's WAN cable, then chat from B again.
   - Expected: chat still works: the split and its tunnels need only the LAN. Plug the cable back
     in before the next step, because presence and head election need RTDB.
8. **The head quits.** Quit the head's app on B (tray → Quit; closing the window only hides it),
   then chat from A.
   - Expected: within about 10 s A claims head, reloads with all 36 layers and answers. Relaunch
     B: it joins the split as a worker, and A stays the head.
9. **Pause B.** On B, switch on "Pause in this loom" (This machine).
   - Expected: B shows Paused and frees its memory; after a 5 s quiet period the head re-splits
     without B (Overview: all 36 layers on A), and chat from B is still answered, by the head.
     Switch the pause off again and wait until both serve.
10. **Compute cap.** What a machine gives can't change once it's in, so this step reads the 30 % B
    gave at its join check. Watch B's GPU use while the loom answers a long prompt, with B as the
    worker, and compare it with Step 6, when B was the head at the same 30 %.
    - Expected: both times B's GPU use stays held down (Activity Monitor → Window → GPU History, or
      `nvidia-smi`) and the answer keeps streaming. Between answers in Step 6 the head's GPU use
      isn't held down: the cap applies to the head only while a request is in flight.
11. **Run when idle.** On B, set "When to run" to "Only when idle" and leave B untouched for 5
    minutes, until it serves again. Then touch B's mouse.
    - Expected: B pauses with "In use" within 15 s, and the head re-splits without B.
12. **Listening ports.** On B, run `lsof -nP -iTCP -sTCP:LISTEN | grep -i shareloom` (Windows:
    `netstat -ano`, for the PIDs of the Shareloom processes). `-i` because the bundled app's
    process can show as `Shareloom`; with the CUDA pack the engine runs as `llama-server` and
    `ggml-rpc-server`, so check those too.
    - Expected: every listening socket is on `127.0.0.1`: the app's endpoint (4141) and the
      engine's ports. Nothing on `*`, `0.0.0.0` or a LAN address. (iroh's UDP socket is not a TCP
      listener.)
13. **Leave on B.** On B, open the loom, press Leave loom and confirm.
    - Expected: `<app data dir>/models/qwen3-8b-q4km.gguf` stays. In This machine → Downloaded
      models its row says `No loom`, and Delete is enabled.
14. **Reuse, then delete, on B.** Join the loom again; on A, approve.
    - Expected: B reaches `serving` without a download. While it serves, Delete is disabled with
      `In use by <loom>`. Leave again, press Delete, then Delete model: the file is gone, the row
      goes, and free disk grows by about 5 GB.

The app data dir is `~/Library/Application Support/app.shareloom.desktop` (macOS),
`%APPDATA%\app.shareloom.desktop` (Windows) or `~/.local/share/app.shareloom.desktop` (Linux).

## Runs

Record each run: the date, both machines (model, OS, memory given), the network, the build, and
each step's result (match, or the bug filed).

- _Not run on real machines yet_ (owner step: Plan 3 Task 17 Step 4).

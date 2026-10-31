# Two-machine test: internet loom

A manual script for the internet runtime (Plan 3 Task 17). Run it on two real machines on two
different networks before a release that touches `src-tauri/src/runtime/`, the relay or the Use tab.
Every step lists its expected result; file a bug for any mismatch and fix it in the owning task's
code before the release.

## Setup

- **Machine A** (the loom's owner) at home, behind the home router.
- **Machine B** on a phone hotspot, so A and B are on different networks and NATs.
- Both run the same build of this branch and are signed in with different accounts.
- **The relay:** both machines need one relay they can reach from the internet: the deployed
  `shareloom-relay` (`relay/DEPLOY.md`; the app's default is `https://relay.shareloom.app`, a
  placeholder until the owner confirms the domain), or another one set with `SHARELOOM_RELAY_URL`
  (and `SHARELOOM_IROH_RELAY_URL` when the iroh relay runs on another port than the speed server).
  A relay on `127.0.0.1` can't serve two networks.
- Each machine has at least the memory and disk `qwen3-8b-q4km` asks for: an internet loom runs a
  whole copy on every serving machine.

## Steps

1. **Create, join, approve and download.** On A, create an internet loom on `qwen3-8b-q4km`. On B,
   join it (Discover, or the loom ID); on A, approve B. Both machines download the model.
   - Expected: B is a member on both machines. Each machine's disk table (This machine → Model
     files on disk) shows "x of y GB" while the model downloads, then the full size. Both machines
     reach `serving`, and both presence entries in RTDB (`presence/{loomId}`) carry a `nodeAddr`
     whose JSON includes the relay URL.
2. **Chat from A.** On A, open the loom's Use tab and send a message.
   - Expected: the reply streams. A answers it (its own copy comes first), and the Overview's
     Request share moves towards A.
3. **Pause A, then chat from A.** On A, switch on "Pause in this loom" (This machine), then send a
   message from A's Use tab.
   - Expected: the chat stays enabled (B serves) and B answers. Note the time to first token
     (TTFT). Qwen3 thinks first, so the first visible text can come several seconds after the
     request; for the network part, also note curl's `-w '%{time_starttransfer}'` against A's
     endpoint.
4. **Block UDP on A to force the relay.** With A still paused, block outgoing UDP on A except DNS
   (macOS: a `pf` rule such as `block drop out quick proto udp from any to any port != 53`;
   Windows: an outbound Windows Defender Firewall rule for UDP; Linux:
   `sudo iptables -A OUTPUT -p udp ! --dport 53 -j DROP`). Send a message from A. Remove the rule
   afterwards.
   - Expected: chat still works, through the relay (HTTPS on TCP 443), maybe slower.
5. **Kill B's app mid-answer.** Unblock UDP. Send a long prompt from A (still paused), and while B
   streams the answer, force-quit B's app (Activity Monitor, Task Manager or `kill -9 <pid>`).
   - Expected: A's reply ends with "Something went wrong. Try again." instead of hanging. After A
     resumes (switch "Pause in this loom" off) and reaches `serving`, the next message works.
6. **Usage after the hour mark.** Relaunch B. After the first hour of use, open Firestore
   (`looms/{loomId}/usage/{day}_{uid}`, one doc per member and UTC day).
   - Expected: each doc holds counts only: `uid`, `day`, `requestsServed`, `tokensServed`,
     `requestsMade` and `updatedAt`. No prompt or answer text anywhere in the doc, the loom or
     the member docs.
7. **Port 4141 taken.** Quit A's app (tray → Quit). Start
   `python3 -m http.server 4141 --bind 127.0.0.1`, then launch the app on A.
   - Expected: the Use tab's endpoint shows `http://127.0.0.1:4142/v1`, and the curl snippet works
     against it. Stop the Python server afterwards.
8. **Update while serving.** With both machines serving, install an app update on A (Plan 4's
   updater).
   - Expected: the update installs (the runtime stops every sidecar first and deletes no model
     file), the app relaunches, A is `serving` again without a new download, and today's usage
     counters carry on from before the update. Until Plan 4 ships the updater, mark this step
     "not run".

## Runs

Record each run: the date, both machines (model, OS, memory), the networks, the build, and each
step's result (match, or the bug filed).

- _Not run on real machines yet_ (owner step: Plan 3 Task 17 Step 4).

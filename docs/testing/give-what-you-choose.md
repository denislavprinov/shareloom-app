# Owner's script: redesign and give-what-you-choose

A manual script for the woven-light redesign and give-what-you-choose looms
(`docs/superpowers/specs/2026-11-03-give-what-you-choose-design.md`). Run it on real machines before
the release that ships them. Steps 1, 7 and 8 need only one machine. Every step lists its expected
result; file a bug for any mismatch and fix it in the owning code before the release.

## Setup

- **Machine A** (the owner), **machine B** and **machine C**, signed in with different accounts, on
  this branch's build unless a step says otherwise. Step 4 needs all three; a 16 GB Mac as A also
  covers steps 7 and 8.
- **An old build** of the app from the commit before this work (`b47eb8e`), for step 9, and a loom
  made with it, with at least one other member, for step 3. Make that loom before step 1: a public
  split internet loom, so it shows on Discover with its total.
- **The model:** `qwen3-8b-q4km` (a 5 GB file, 7.3 GB of memory, 36 layers), unless a step names
  another. On a split loom, lan or internet, each machine's Disk row asks for the file plus the layer
  cache for the amount it gives.
- **Log and data:** the app log is `~/Library/Logs/app.shareloom.desktop/Shareloom.log` on macOS. To
  read a member doc or the loom's `givenTotalTenths`, use the Firebase console's Firestore page.

## Steps

1. **Deploy the rules, first.** Before any new build reaches anyone, from this branch:
   ```sh
   npx firebase-tools deploy --only firestore --config firebase/firebase.json --project shareloom-d0d23
   ```
   - Expected: it ends with `Deploy complete!`. The old build keeps working: create a loom and open
     its Settings on it. RTDB rules and indexes don't change, so nothing else needs deploying.
2. **Walk every screen.** In `npm run tauri dev`, visit each screen at the default window (1180x820),
   then again at the minimum (720x560): sign-in, Discover, the join check through its stages, My
   looms, a loom's Overview, Use, Requests and Settings, Create and its created panel, and This
   machine.
   - Expected: nothing is cut off or overlaps, and the top bar stays reachable as the page scrolls.
     Text on dark is white and text on white is black. Large dotted numerals have Doto's `ROND` at
     1: near-square dots, not the round ones it draws at 100.
3. **An old loom keeps running after the update.** Take the loom from Setup. Update each member to
   the new build, one at a time, and open Discover on a machine outside the loom, on the new build.
   - Expected: the loom keeps serving throughout. As each machine launches, its member doc gains
     `givenMemoryGB` and `computePct`, once, and the loom's `givenTotalTenths` climbs by that amount.
     The Discover card's "N of 7.3 GB given" climbs with it (a split loom; a Copies card doesn't
     show it). Restarting a stamped machine doesn't change either.
4. **An offer, from declined to serving.** On A, create a split internet loom with a cap of 2,
   giving 1 GB.
   - Expected: Create's note reads "It starts when members bring 6.3 GB more."
   - On B, open the join check and offer 2 GB. On A, open Requests.
   - Expected: the request shows "Offers", 2 GB and "N% of the GPU". On B, the amount can't be edited,
     and the note says "To change it, withdraw and ask again. It can't change once you're in."
   - On A, decline. On B, the join check reads "Request declined" and when B can ask again. Wait out
     the 24 hours (or do the next part with a third account's offer on B's machine), then B offers 2
     GB again and A approves.
   - Expected: the loom reads "Waiting for 4.3 GB" on A and B, with Memory and Seats rings in the
     hero and no Gauge or Stack. A reads "Every seat is taken and it's still 4.3 GB short. Raise the cap, decline
     small offers or remove a small giver." B keeps "It starts as soon as the memory is there."
     Discover on C shows "Full, 4.3 GB short" and no Join.
   - On A, raise the cap to 3. On C, offer 5 GB; on A, approve.
   - Expected: the Waiting line clears on every machine, the loom loads and answers a chat from each
     machine. While A holds the head, this is also the split with a head giving 1 GB (spec section
     13): if the load fails on A and the status ends in "Engine keeps stopping", record A's real
     memory and A's engine log.
   - Also on C's join check before the request: "Given so far 3 GB" beside C's amount.
5. **Remove a member.** On A, in Overview's members table, press Remove on C.
   - Expected: the confirm reads "Remove <name>? Their machine stops serving this loom. That leaves
     it 4.3 GB short." with Keep and Remove. Keep changes nothing. After Remove, the loom's total and
     seats drop, A re-plans, and the loom goes back to waiting. C's `shareloom-rpc-server` is gone
     within 6 s of the removal reaching C's app (the sidecar stop bound). If C's app can't hear it (offline), its engine stops when the
     app next syncs; until then a worker whose pipes stay closed reports "Needs 4.3 GB more online"
     after 5 s on a short loom, or "Waiting for a head" after 7 min 35 s on a lan loom and 9 min 5 s on a
     split internet loom.
6. **Two looms past the limit.** Use a machine with a known limit (This machine shows it, say 11.8
   GB) and a model that isn't on its disk yet for the second loom. Join loom X, giving most of the
   limit, and wait until it serves. Join loom Y on that other model, giving more than what's left.
   - Expected: the join check warns "Other looms take N of 11.8 GB. Past M GB this loom waits until
     you pause one." and doesn't block. Once approved, loom Y reads "This loom waits until you pause
     one": no head claim, no tunnel, and no download (Downloaded models has no row for its model).
     Loom X keeps serving.
   - Pause loom X.
   - Expected: loom Y starts, and only now does its model download. Resume X: it stays out, and reads
     the same line, because Y now holds the room.
7. **Read MTL0.** On the 16 GB M5, open This machine in the app, and in the Firebase console read
   `users/{uid}/machines/{machineId}`. Don't use `--example probe`: it runs no engine, so it shows the
   rule for a failed list.
   - Expected: `usableModelMemoryGB` and `vramGB` both read 11.8 (MTL0's 12124 MiB ÷ 1024, floored to
     0.1 GB), and This machine says "16 GB installed: 80% would be 12.8 GB, this Mac's GPU can use
     11.8 GB". A limit of 12 is the rule for a failed list: look for `engine devices:` in the app log.
     Record the same reading on any 18–36 GB Mac you can reach (spec section 13).
8. **80%: memory pressure.** On a 16 GB machine, be the head of a split loom, giving close to the
   limit (11.8 GB on the M5), with a long chat. Check the flags while it serves:
   ```sh
   ps ax | grep -- --cache-ram
   ```
   - Expected: `--cache-ram 0`, and `--ctx-checkpoints 4` (`0` on a split internet head with workers).
     Activity Monitor → Memory → Memory Pressure stays green or yellow, and Swap Used doesn't keep
     growing. Record the peak of Memory Used, the engine's memory and Swap Used, for the head and,
     if you can, for a worker giving near its limit. A machine that swaps is the risk the spec
     accepts (section 11), but record it: it decides whether the limit stays at 80%.
9. **An old app beside a new one.** Run the old build on one machine and this build on another, under
   the new rules.
   - Expected, old build: creating a loom, sending an offerless request, approving an offerless
     request, settings, transfer and close all work. An offerless request reads "No offer (older
     app)" in the new build's Requests tab.
   - Expected, denied with "Couldn't…" in the old build, with nothing corrupted: approving a request
     that carries an offer, and leaving or removing a member who has a stamped amount. The same
     actions work once that person updates.

## Runs

Record each run: the date, the machines (model, OS, RAM, limit), the build, and each step's result
(match, or the bug filed).

- Step 7: `usableModelMemoryGB` and `vramGB`, for each Mac.
- Step 8: the head's and worker's peak memory, Swap Used and the pressure colour.
- Not covered by a step: Vulkan device order with an iGPU and a dGPU (spec section 13). It needs a PC
  with both.
- _Not run on real machines yet._ (owner step: the woven-light and give-what-you-choose plan, Task 35.)

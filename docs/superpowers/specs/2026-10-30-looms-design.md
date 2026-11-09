# Looms: design

Date: 2026-10-30. Status: approved for planning.

- Design source for the app: `docs/design/woven-light/`, a snapshot of the canvas. Design changes go
  on the canvas first, then get re-snapshotted there and ported. The old standalone mock,
  `docs/design/shareloom-app-looms.html`, is superseded.
- Owner-set minimums are gone: `docs/superpowers/specs/2026-11-03-give-what-you-choose-design.md`
  (2026-11-03) replaced them with what each person chooses to give, and this document follows it.
  Where the two disagree, that spec wins.
- App repo: https://github.com/denislavprinov/shareloom-app (private).
- Marked **[call]**: decisions made during design that the owner did not state. Everything else
  was stated by the owner.
- Where the design and this document disagree, this document wins. Model names, sizes and machine
  counts in the design are illustrative.

## Intent

People pool their computers into **looms**. A loom is a group of people whose machines together run
one open-weight AI model. Members then use that model from their own machine. A loom is the product
name for what the website calls a "pool".

## Terms

- **Loom**: a group running one model. Has an owner, members and a participant cap. Its members' given memory adds up to `givenTotalTenths`.
- **Owner**: the person who created the loom. Also a member.
- **Member**: a person whose machine is in the loom. One machine per member per loom **[call]**.
- **Machine**: one install of the desktop app on one computer, with a stable `machineId`.
- **Join request**: a person's request to join a loom. Only the owner can approve it.
- **Loom ID**: `LM-XXXX-XXXX`, 8 random Crockford base32 characters (`0-9A-Z` without `I L O U`). Shared to join private looms.
- **Network mode**: `lan` (local network only) or `internet`. Chosen at creation and fixed afterwards **[call]**.
- **Offer**: what a person chooses to give before they join: memory (1 GB up to their machine's limit on a split loom; the model's `memoryGB` on copies) and compute (10–100%, the duty-cycle GPU cap). Approval copies it to the member doc, and it doesn't change while they're in.
- **Model configuration**: per machine, per loom: when to run, paused, and a mirror of the memory given and GPU cap kept only so a rollback works.

## Goals

1. A desktop app (`shareloom-app`) people download from the website, for macOS (Apple Silicon), Windows x64 and Linux x64.
2. **Discover**: see public looms, and local-network looms nearby. Join a private loom by loom ID.
3. **Create a loom**: name, model, network mode, visibility, participant cap, and what the creator gives.
4. **Join check**: before requesting, the app tests the machine and shows the owner what it found (CPU, GPU, RAM, OS, download, upload, latency). Only the mode-specific check and Disk can stop a request. The person then chooses what they give and sends it as an offer.
5. **Owner approval**: every join is a request the owner approves or declines. Never automatic.
6. **My looms**: the looms a person belongs to, owns, or is waiting on.
7. **This machine**: detected hardware, last speed test, and per loom what was given (read-only), when to run and pause.
8. **Use**: a member uses the loom's model from their own machine: a chat in the app, and a local OpenAI-compatible endpoint for their own tools.
9. **Two network modes**:
   - **Local network**: only machines on the same local network can join. The model is split across members' machines by layers, so a loom can run a model bigger than any one machine. Loom traffic never leaves the local network.
   - **Internet**: machines join from anywhere. The owner picks the layout at creation, fixed afterwards:
     - **Internet copies**: each machine holds the whole model, and the loom shares requests between machines.
     - **Internet split**: the model is split across machines by layers, as in a lan loom, over iroh's internet paths (direct, or through the relay), so a loom can run a model bigger than any one machine. It uses the fewest machines that fit the model, at least two whenever two can serve; the other online members stand by **[call]**.
10. All durable data is persisted per user and per loom in the database; a per-machine UI preference, such as the Use tab's Thinking switch, may live in the webview's storage.

## Non-goals (this release)

- Payments, credits, quotas or fairness between members.
- Lan clusters inside an internet loom (machines on one network acting as one copy). Members who only use a loom and serve nothing.
- New, bigger models in the catalogue for split internet looms **[call]**. A speed readout in the app (tokens/s per answer) **[call]**: copies and split are compared by the two-machine test script, not in the UI.
- A dashboard on the website. The website stays the sign-in page plus a download page.
- Live loom data in the website's world loom (it stays illustrative).
- Mobile apps. Training. Fine-tuning. Changing a loom's model, network mode or layout after creation, or converting copies to split.

## Anti-goals (a failure even if it works)

- Anyone joins a loom without the owner's approval.
- A local-network loom sends model traffic outside the local network or through a relay.
- An unauthenticated inference port is reachable by anyone who isn't an approved member's machine (llama.cpp RPC has no auth: it must never listen on a public interface or accept non-members).
- Prompts or answers are stored in the database or on a Shareloom server.
- The app implies prompts are private from other members. Whichever machine serves a request can read it, and the app says so (a hint in Use).
- Long explanatory text in the UI. The design is light and minimal; explanations are hints.

## Product behaviour

### Discover
- **On this network**: local-network looms announced nearby (see LAN beacon). Public ones show name and model. Private ones are not listed; they are found by ID.
- **Public looms**: internet-mode looms with `visibility == 'public'` and `status == 'open'`, newest first, from Firestore.
- Each card: name, model, network chip, owner, members / cap, on a split loom how much of the model's memory is given so far, and this machine's state: `You own this`, `You're a member`, `Request sent`, `A full copy won't fit`, `Not enough disk`, `Full` (`Full, N GB short` on a split loom), `Checking this machine`, `A full copy fits`, `You have N GB free`, `Less than 1 GB free`. A full loom shows no Join: seats are the owner's control.
- Filter "Only looms that still need memory": split looms with a free seat whose given total doesn't cover the model yet.
- **Join with ID**: validates the format, then reads the loom by ID and opens the join check.

### Join check and request
- Rows that can block: **Same network** (lan), **Holds whole model** (internet copies: `usableModelMemoryGB >= model memoryGB`) and **Disk** (free disk plus what's already here of the model ≥ the need, automatic) **[call]**. A limit under 1 GB also blocks ("This machine can't give 1 GB"). Rows that never block, shown for the owner: CPU cores, GPU, RAM, OS family, and on internet looms download Mbps, upload Mbps, latency ms.
- Split internet looms have no **Holds whole model** and no **Same network**. **Disk** for a split internet loom: free disk plus what's already here of the model ≥ `sizeGB + min(sizeGB, giveGB)` (the whole file plus the tensor cache for the amount this person gives) **[call]**. Lan split looms need the same, since their workers pre-seed too (2026-11-06); Copies keep `sizeGB`. Disk short at 1 GB blocks. Disk short only at the chosen amount keeps the person choosing, with Request disabled, and names the amount that fits.
- Cards and the join check show "Internet · Split" for a split loom and "Internet" for copies **[call: copies keeps today's label]**. Discover's list query is unchanged: public open internet looms of both layouts.
- Speed test runs against the Shareloom relay server (download, upload, round-trip) **[call]**, on internet looms only. A failed test doesn't block: the rows read "Couldn't test" and the request goes with `speed: null`. Lan looms have no speed rows **[call]**: their check is Same network.
- Same network passes when the LAN beacon of an online member machine of that loom is seen. No online member on the network: fail with "No machine from this loom is online on this network."
- The local network is identified by a hash of the default gateway's MAC address and the subnet, not the Wi-Fi name (macOS hides the SSID without Location Services). The network name is shown only where the OS gives it freely **[call]**.
- All blocking rows pass: the person chooses what they give, then **Request to join**. The request stores a snapshot of the machine, those rows as `checks`, and the `offer`, so the owner sees them. To change an offer, withdraw and ask again.
- A person has at most one open request per loom. They can withdraw it. After a decline they can request again after 24 hours **[call]**. Leaving or being removed deletes their request doc, so they can request again.
- The machine check is self-reported by the app; the owner's approval is the trust gate **[call]**.

### Approval
- The owner sees requests in the loom's **Requests** tab (count badge there, on the loom's row in My looms, and on My looms in the sidebar).
- Each request shows its offer ("No offer (older app)" when it has none). Approve adds the member with that offer, increments the member count and adds the amount to the loom's total, atomically. If the request was re-sent since the owner looked, it refuses: "This request changed. Look again." Disabled when the loom is full: "Loom is full. Raise the cap or remove a member."
- Nothing checks that the seats add up to the model. A loom may have every seat taken and still be short: the owner raises the cap, declines small offers or removes a small giver.
- Decline marks the request declined.
- The owner can remove a member. A member can leave. The owner can't leave; they transfer ownership to a member (immediate, no acceptance step; the old owner stays a member) **[call]** or close the loom.
- Lowering the cap never removes current members. Remove asks first: "Remove {name}? Their machine stops serving this loom.", plus "That leaves it {n} GB short." when true.
- What a person gave doesn't change while they're in: to change it they leave and ask again. An owner, who can't leave, can only transfer and then leave and rejoin, or close.

### Create
- Fields: name (3–40 chars), short description (≤ 80 chars, optional), model (from the catalogue), network mode, layout (internet only), visibility (public / private), participant cap (2–64), what the creator gives.
- **Layout**: under **Internet**, a two-way choice **Copies** / **Split**, default **Split**; fixed after creation, like the network mode. Lan shows no choice (lan always splits).
- Internet copies: "A full copy always takes X GB." When this machine's limit is under the model's `memoryGB`, Create warns, shows no Create link and refuses on submit.
- Lan mode and internet split: the creator's amount starts at an equal share (`fairShareGB`), from 1 GB up to this machine's limit. There is no memory floor and no check that the seats add up: a note says what members must still bring ("It starts when members bring N GB more."). Over this machine's free memory warns and doesn't block. Disk short: "Not enough disk: N GB short."
- Compute starts at 80%, on every layout.
- The creator becomes the first member **[call]**. Create runs no speed test.
- On create: the loom ID is shown with Copy.

### Loom detail
- Header: name, model, network ("Internet · Split" for split internet looms), visibility, loom ID + Copy, members / cap.
- **Overview**: members and their machines (name, city if given, device, status). Lan and internet split: a bar of which machine holds which layers. Internet copies: each machine as "Full copy" with its share of today's requests. In a split internet loom, online members outside the split show "Standing by" in the members table **[call: the label, and the table only]**, known from presence `standby`.
- **Use**: chat, with a Thinking switch for models whose catalogue entry says how to turn thinking off (off by default on split internet looms, on elsewhere; remembered per loom on this machine; gpt-oss's off is low effort); local endpoint URL, model name, API key (masked, reveal, copy), a curl snippet; hint that the serving machine can read prompts (in a split loom the head serves).
- **Requests** (owner only), **Settings** (owner only: cap, visibility, transfer, close).

### This machine
- Hardware: CPU model and cores, GPU model and VRAM (Apple: unified memory), RAM, the limit (`usableModelMemoryGB`, shared by the looms running here), OS and version, free disk, local network name (when available), last speed test with Run again.
- Per loom: "Memory given" and "GPU given" or "CPU given", read-only ("Set when you joined. To change it, leave the loom and ask to join again."; owner: "Set when you created this loom. It can't change."); when to run (`always` / `plugged-in` / `idle`), pause. The loom's status shows the core's reason while idle or paused ("Standing by", "Waiting for a head", "Needs 1.2 GB more online", "This loom waits until you pause one").
- **Downloaded models** **[call]**: one row per model on this machine: name, size on disk, which of this person's looms use it, with total used and free disk. Model files stay until the person deletes them here: leaving, being removed or a loom closing deletes nothing, and a loom whose model is already here starts without a download. Delete asks first and is disabled ("In use by …") while a loom synced on this machine uses the model, paused or not. A `.part` no synced loom uses and a file outside the catalogue can be deleted the same way; a `.part` a synced loom uses can't.

### Use and serving
- One local endpoint for all the person's looms: `http://127.0.0.1:4141/v1`, OpenAI-compatible (`/v1/models`, `/v1/chat/completions` with streaming). The `model` field is the loom ID; `/v1/models` lists the person's loom IDs. Requires a bearer API key generated per machine **[call]**.
- **Internet copies**: a request goes to this machine if it holds the model and isn't paused or busy; otherwise to the online member machine with the lowest load. Streams back over the peer connection.
- **Lan**: every member machine downloads the whole GGUF file, so any member can be head **[call]**. The loom has one **head** machine that runs `llama-server` with the other online members' `rpc-server`s as layer workers. Layers are assigned in proportion to the memory each machine gives (`givenMemoryGB`, from the member doc; presence only for a member not stamped yet). Every member's request goes to the head over the LAN. The head is elected with a Realtime Database transaction on `/head/{loomId}`: a machine claims it only if it is empty or its holder is offline; among candidates, the online member with the most given memory claims first (others wait 3 s). If the head goes offline, the claim is released by `onDisconnect`, a new head is elected and the model reloads **[call]**.
- **Internet split**: runs like a lan loom (every member downloads the whole GGUF, head election on `/head/{loomId}` with the lan rule, layers in proportion to given memory, a reload when the head or a chosen worker is lost), with these differences:
  - Peers are reached through presence `nodeAddr` instead of mDNS, and RPC and requests run over iroh's internet paths, direct or through the relay **[call]**. The lan-only path rules apply to lan looms only; the relay is on while an internet loom of either layout is synced. Over a relay path, the relay's 2 MiB/s per-client cap bounds first loads and long prompts.
  - **Who can be chosen** **[call]**: online members whose presence state is neither `downloading` nor `paused` (`RuntimeLoom.peers[].ready`).
  - **The chosen set** **[call: the exact rule]**: the head counts itself first, then adds ready members by given memory (largest first, ties by `machineId`) until the set's given memory reaches the model's `memoryGB` **and** the set has at least two machines (when a second ready member exists). Layers are split in proportion to given memory inside the set. If every ready member together can't reach `memoryGB`, the loom waits the way a lan loom does; the memory check has the lan rule's coarseness **[call]**.
  - **Sticky** **[call]**: once the set is loaded, it changes only when a chosen machine goes offline or pauses, or the head changes. A member that comes online later stands by. Only the chosen set feeds the head's reload fingerprint, so a standby's config change doesn't reload the head. A chosen worker that refuses (paused, no `rpc-server` yet) is replaced by the next ready standby by given memory **[call]**.
  - **Standing by is told by the head** **[call]**: the head sends each ready member outside the set a `Hello` with `standby: true` and no layers. That member reports `idle` with the reason "Standing by" and publishes presence `standby: true`. Until a member hears from a head it shows the reasons it shows today.
  - **Worker cache pre-seed**: before a worker answers the head's `Hello` for a layer range, the app writes the worker's llama.cpp RPC tensor cache from its own GGUF (each tensor of that range above llama.cpp's 10 MiB hash threshold, plus the output tensors with the last range, only when the head leaves them there: a head now keeps them, see AGENTS.md), so the head doesn't upload the worker's layers over a home connection; smaller tensors still come from the head. Cache files of a range the worker no longer holds, or of a loom it left, are deleted **[call]**. Lan looms pre-seed the same way (2026-11-06): on a phone hotspot a lan head's upload of a worker's layers took over an hour **[call]**.
  - **Requests**: every member's request goes to the head over `shareloom/http/1`, on whatever path iroh has **[call]**. A busy head queues a request in `llama-server`, as a lan head does, instead of refusing it as internet copies do **[call]**. The local endpoint's retry rule is unchanged; for a split loom the only server is the head.
  - GPU cap, run-when, pause and usage counters: as for lan workers and lan heads.
  - **Known limit**: two machines that share both a lan loom and a split internet loom: iroh keeps one path set per remote, so the lan connection is likely to gain a non-LAN path and close with 451 `lan only`. The lan rule fails safe (no lan traffic leaves the network; the lan loom loses that peer). Not fixed by this work **[call]**.
- Machines only accept peer connections from machines of approved members of that loom.

## Architecture

### Components
- **Desktop app** (`shareloom-app`): Tauri 2. UI in React 19 + TypeScript + Vite, the woven-light design's fonts and tokens (Geist, Doto numerals, Outfit wordmark, self-hosted via Fontsource). Rust core for hardware probing, LAN beacon, networking, model files, sidecar supervision and the local endpoint. Lives in the tray; closing the window hides it and serving continues.
- **Inference engine** **[call]**: llama.cpp binaries as Tauri sidecars: `llama-server` (whole copy, and the lan and split internet head) and `rpc-server` (lan and split internet layer workers). GGUF model files.
- **Peer transport** **[call]**: iroh (QUIC, ed25519 node identities, hole punching). Each machine has one iroh node key, stored in the app data dir. llama.cpp RPC and HTTP requests are tunnelled over iroh streams; no llama.cpp port listens on anything but `127.0.0.1`.
  - Lan mode: iroh with relays disabled and local discovery only; connections only to private addresses. A connection's later paths may also use a global IPv6 address inside the on-link prefix of one of this machine's own (non-VPN) interfaces, as on a dual-stack LAN with SLAAC: that traffic never leaves the local network. `rpc-server` workers use their local tensor cache (`-c`), pre-seeded from their own GGUF as in internet mode, so neither a first load nor a reload after a head change uploads their layers.
  - Internet mode: iroh with the Shareloom relay, addresses published in presence. Split internet looms tunnel llama.cpp RPC over these connections too, direct or relayed; the lan-only rules don't apply to them, and a split worker's tensor cache is pre-seeded from its own GGUF (see Use and serving), as on a lan.
- **Shareloom relay server** **[call]**: a self-hosted `iroh-relay` on a small VPS, plus `/speed/down`, `/speed/up` and `/speed/ping` endpoints for the speed test. The only server outside Firebase.
- **Firebase** (project `shareloom-d0d23`), Spark plan, no Cloud Functions **[call]**:
  - Authentication: email/password and Google.
  - Cloud Firestore: all durable data. Security rules enforce every invariant below.
  - Realtime Database: live presence and head election only, with `onDisconnect`.
  - Quotas (Spark): presence is written on change only (state change, or load moving by ≥ 0.1, at most once per 60 s per machine); usage docs are written at most hourly. RTDB on Spark allows 100 simultaneous connections, so about 100 machines online product-wide; moving to Blaze lifts that.
- **Website** (this repo): renames "pools" to "looms", adds a download page, links the app from the signed-in placeholder.
- Mockup research and alternatives considered: mesh-llm (closest existing project: iroh + llama.cpp, whole-copy-first), exo (LAN, Apple-only), Petals (dormant). mesh-llm is kept as a reference and fallback; it is not used directly because its public discovery and invite model would duplicate Firestore membership and owner approval.

### Authentication in the desktop app
- Firebase JS SDK in the webview. Email/password works directly.
- Google: `signInWithPopup` does not work in a Tauri webview. The Rust core runs Google OAuth for installed apps (system browser, loopback redirect, PKCE) and passes the Google ID token to the webview, which calls `signInWithCredential(GoogleAuthProvider.credential(idToken))`. Needs a Google OAuth client of type Desktop app (the owner creates it in the console).

### Data model (Firestore)

Timestamps are Firestore `Timestamp`. `uid` is the Firebase Auth uid.

```ts
type OsFamily = 'macos' | 'windows' | 'linux';
type NetworkMode = 'lan' | 'internet';

// Legacy. Old looms keep it, and new looms write a stub that passes `validMinimums`, because an old app
// reading a loom without it throws. The new app never reads it.
interface Minimums {
  cpuCores: number;                         // physical cores
  gpu: 'none' | 'any' | 'vram';
  vramGB: number | null;                    // set when gpu == 'vram'
  ramGB: number;
  os: OsFamily[];                           // non-empty
  downMbps: number | null;                  // null for lan
  upMbps: number | null;                    // null for lan
  latencyMs: number | null;                 // max round-trip to the relay; null for lan
}

interface MachineSnapshot {                 // what the probe found; also stored on requests
  machineId: string;
  name: string;                             // "Mira's MacBook Pro"
  os: OsFamily; osVersion: string;
  cpuModel: string; cpuCores: number;
  gpuModel: string | null; vramGB: number | null; unifiedMemory: boolean;
  ramGB: number;
  usableModelMemoryGB: number;              // the limit. apple: min(0.8 * ram, device total); accelerator: its total; none: 0.8 * ram;
                                            // device list failed: apple 0.75 * ram, nvidia vram, else 0.6 * ram
  freeDiskGB: number;                       // in the app's model directory
  networkId: string | null;                 // hex(sha256(gateway MAC + subnet))[0..16]; null when offline
  networkName: string | null;               // only where the OS gives it without extra permissions
  speed: { downMbps: number; upMbps: number; latencyMs: number; at: Timestamp } | null;
  appVersion: string;
}

// users/{uid}                              read/write: that user
interface UserDoc { displayName: string; createdAt: Timestamp; }

// users/{uid}/machines/{machineId}         read/write: that user
type MachineDoc = MachineSnapshot & { nodeId: string; createdAt: Timestamp; updatedAt: Timestamp };

// users/{uid}/machines/{machineId}/configs/{loomId}   read/write: that user
interface ModelConfig {
  memoryGB: number; gpuCapPct: number;      // 10..100; a mirror of the member doc's amounts, written only to keep rollback possible
  runWhen: 'always' | 'plugged-in' | 'idle';
  paused: boolean; updatedAt: Timestamp;
}

// looms/{loomId}                           loomId matches /^LM-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/
interface LoomDoc {
  name: string; description: string;
  modelId: string;                          // catalogue id; immutable
  network: NetworkMode;                     // immutable
  layout: 'copies' | 'split'; // immutable; lan ⇒ split
                                            // missing on docs from before it: reads as 'copies' (internet) or 'split' (lan)
  visibility: 'public' | 'private';
  cap: number;                              // 2..64, >= memberCount
  memberCount: number;                      // changed only in membership batches
  minimums?: Minimums;                      // legacy, never read by the new app
  givenTotalTenths?: number;                // int, tenths of a GB, sum of members' givenMemoryGB; missing reads as 0
  ownerUid: string; ownerName: string;
  status: 'open' | 'closed';
  createdAt: Timestamp; updatedAt: Timestamp;
}

// looms/{loomId}/members/{uid}
interface MemberDoc {
  uid: string;                              // == doc id; lets collection-group queries find "my looms"
  role: 'owner' | 'member';
  displayName: string; machineId: string; nodeId: string;
  machine: Pick<MachineSnapshot, 'name' | 'os' | 'cpuModel' | 'gpuModel' | 'ramGB' | 'usableModelMemoryGB'>;
  city: string | null;
  joinedAt: Timestamp;
  givenMemoryGB?: number;                   // both or neither; written once
  computePct?: number;                      // int 10..100; the existing duty-cycle cap
}

// looms/{loomId}/requests/{uid}            one doc per person per loom
interface JoinRequestDoc {
  uid: string;                              // == doc id; lets collection-group queries find "my requests"
  ownerUid: string;                         // copied from the loom; lets the owner query pending requests across looms
  status: 'pending' | 'approved' | 'declined' | 'withdrawn';
  displayName: string; nodeId: string;
  machine: MachineSnapshot;
  checks: Partial<Record<CheckId, { value: string; minimum: string; pass: boolean }>>;  // a map, so rules can test each key; the blocking rows only
  allPass: true;
  createdAt: Timestamp; decidedAt: Timestamp | null;
  offer?: { memoryGB: number; computePct: number };   // an old app sends none
}
type CheckId = 'cpu' | 'gpu' | 'ram' | 'os' | 'down' | 'up' | 'latency' | 'same-network' | 'whole-model' | 'disk';

// looms/{loomId}/usage/{yyyy-mm-dd}_{uid}  written by that member's app, at most hourly
interface UsageDoc { uid: string; day: string; requestsServed: number; tokensServed: number; requestsMade: number; updatedAt: Timestamp; }
```

Realtime Database (presence and head election, not durable):

```
/acl/{loomId}/owner = uid                   // written once by the creator (first writer wins)
/acl/{loomId}/members/{uid} = true          // written by the owner after approval; removed on leave/remove
/presence/{loomId}/{machineId} = {
  uid, state: 'serving' | 'loading' | 'downloading' | 'paused' | 'idle',
  load: number,                             // 0..1, rounded to 0.1
  givenMemoryGB: number, layers: [first, last] | null, nodeAddr: string | null, lastSeen,
  standby?: boolean                         // true while a split internet loom's head keeps this machine outside the split
}                                           // removed by onDisconnect
/head/{loomId} = { machineId, uid, since }  // claimed by transaction; removed by onDisconnect
```

RTDB rules can't read Firestore, so `/acl` mirrors membership. Presence and head are readable and
writable only by uids in `/acl/{loomId}/members` (or the owner), each machine writing only its own
presence. The mirror is not atomic with Firestore: the owner's app retries the write, every app
reconciles `/acl` for looms it owns on launch, and the owner's running app watches `/acl` of its open
looms against their members and repairs drift. This is best-effort access control for live status, not
a security invariant; peer connections are still checked against Firestore membership. While a member
can't read a loom's presence, the members table says "Unknown", not "Offline".

### Security invariants (Firestore rules, each covered by an emulator test)
1. `users/**`: only that user.
2. `looms/{id}` **get**: any signed-in user (knowing the ID is what grants access to a private loom). **list**: signed-in, and the query is constrained to `visibility == 'public' && status == 'open' && network == 'internet'`.
3. Loom **create**: batched with `members/{ownerUid}` (role owner); `ownerUid == auth.uid`, `memberCount == 1`, valid ID format, cap 2..64, field types and bounds as above; `layout` is required and is `'copies'` or `'split'`, and `network == 'lan'` requires `split`. `minimums` is optional, and valid when present. `givenTotalTenths` is an int when present, with no lower bound (it must never block a leave), and equals the owner's `givenMemoryGB` in tenths (0 with no amount). No memory floor: an owner's amount passes the same range as an offer (5).
4. Loom **update** by owner only. `modelId`, `network`, `layout`, `createdAt` never change, and a doc without `layout` may not gain one; such a doc reads as `copies` (internet) or `split` (lan) for every check and stays updatable (leave, close, settings) **[call]**. `ownerUid` changes only to an existing member (transfer), batched with both member role changes. `cap >= memberCount`. `status` can go `open → closed` only. Owner settings can't change `memberCount`, `ownerName` or `givenTotalTenths`.
5. Request **create**: `auth.uid == {uid}`, status `pending`, loom open, user not a member, `allPass == true`, and each key present in `checks` has `pass == true`. `offer` is optional (an old app sends none). When present it holds exactly `memoryGB` and `computePct`: `computePct` an int 10..100, and `memoryGB` from 1 to `machine.usableModelMemoryGB` on a split loom, or equal to the model's `memoryGB` on copies. Re-open (`declined → pending`) only when `decidedAt` is over 24 hours ago; `withdrawn → pending` any time, under the same checks. The checks and the machine's figures are self-reported; the rule keeps honest apps honest and the owner's approval is the gate.
6. Request **update** by requester: `pending → withdrawn` only. By owner: `pending → declined`, or `pending → approved` only when the same batch creates `members/{uid}` holding exactly the request's offer (no amount when it has none) and sets `memberCount = memberCount + 1 <= cap` and `givenTotalTenths` up by that amount (checked with `getAfter`).
7. Members **read**: members of the loom. **Create**: only via 3 or 6. `givenMemoryGB` and `computePct` are both present or both absent. **Delete**: owner removing a non-owner, or a member leaving, batched with `memberCount - 1` and that member's amount off `givenTotalTenths` on the loom and deleting `requests/{uid}`. A non-owner may update the loom doc only to set `memberCount - 1` and that exact total in that leave batch, or for the stamp below. An owner can drift their own loom's `memberCount` and total (a known gap); the member rules still stop any member create or delete without the matching change. **Update**: a member may change only their own `machineId`, `nodeId`, `machine`, `city`; role changes happen only in the transfer batch of 4. One more branch is the one-time stamp of a doc from before amounts: its own user may add `givenMemoryGB` and `computePct`, in the range of 5, batched with the loom's total up by exactly that amount and nothing else changed on the loom. So the amounts are write-once.
8. Requests **read**: the requester (own doc) and the owner.
9. Usage **write**: only `{uid}` own doc, only while a member. **Read**: members of the loom.
9a. Collection-group reads of `members` and `requests` are allowed only for queries constrained to `uid == auth.uid` (and `requests` also to `ownerUid == auth.uid` for the owner's badge). `uid` must equal the doc id and `ownerUid` must equal the loom's owner on create; transfer updates `ownerUid` on open requests in the same batch.
10. Nothing else is readable or writable.

### UI ↔ Rust contract (Tauri commands and events)

UI-owned data (Firestore, RTDB) stays in the webview. The UI pushes what the core needs.

```ts
// Machine
invoke('machine_identity'): Promise<{ machineId: string; nodeId: string }>
invoke('machine_probe'): Promise<Omit<MachineSnapshot, 'speed' | 'appVersion'>>
invoke('speed_test'): Promise<{ downMbps: number; upMbps: number; latencyMs: number }>
// LAN beacon (mDNS service _shareloom._udp.local)
invoke('lan_announce', { looms: { loomId: string; public: boolean; name: string; modelId: string }[] }): Promise<void>
invoke('lan_scan', { timeoutMs: number }): Promise<{ loomKey: string; loomId: string | null; name: string | null; modelId: string | null; machineId: string; networkId: string }[]>
  // public looms announce loomId; private looms announce only loomKey = hex(sha256(loomId))[0..16]
// Runtime
invoke('runtime_sync', { looms: RuntimeLoom[] }): Promise<void>      // full desired state, idempotent
invoke('runtime_status'): Promise<RuntimeStatus>
event 'runtime://status' -> RuntimeStatus
event 'model://progress' -> { modelId: string; bytes: number; total: number }
invoke('endpoint_info'): Promise<{ url: string; apiKey: string }>
// Auth
invoke('google_sign_in'): Promise<{ idToken: string }>

interface RuntimeLoom {
  loomId: string; network: NetworkMode; modelId: string;
  config: ModelConfig;
  layout: 'copies' | 'split';               // lan ⇒ split
  peers: { uid: string; machineId: string; nodeId: string; nodeAddr: string | null; givenMemoryGB: number | null; online: boolean;
           ready: boolean }[];              // from members + presence; ready: online, presence state not downloading/paused
  head: { machineId: string } | null;       // lan and split internet: current /head/{loomId}
}
interface RuntimeStatus {
  nodeAddr: string | null;                  // this machine's internet iroh address, published in presence
  looms: { loomId: string; state: 'serving' | 'loading' | 'downloading' | 'paused' | 'idle' | 'error';
           load: number; layers: [number, number] | null; isHead: boolean;
           error: string | null;            // also short reasons while idle/paused ("Waiting for a head", "Standing by", "On battery")
           usage: { day: string; requestsServed: number; tokensServed: number; requestsMade: number } }[];  // UTC day, persisted
}
```

Additional commands: `invoke('model_disk_usage'): Promise<{ modelId: string; bytes: number; complete: boolean }[]>` (Plan 2) and `invoke('model_delete', { modelId }): Promise<void>`, refused while a synced loom uses the model (Plan 3). Only Downloaded models calls it. model_disk_usage lists the names that pass the model ID rule. `model://progress` may carry `modelId: 'engine:cuda'` for the on-demand CUDA runtime pack. `runtime_sync({ looms: [] })` stops every sidecar within 6 s (used before app updates). The log plugin's `invoke('plugin:log|log', { level, message })` (level 4 warn, 5 error) writes the webview's `console.warn` and `console.error` to the app log file. Sidecars are named `shareloom-llama-server` and `shareloom-rpc-server` (llama.cpp `llama-server` and `ggml-rpc-server`, build b11669, macOS ≥ 13.3). Model files live at `<app_data_dir>/models/<modelId>.gguf` (`.gguf.part` while downloading). The relay base URL comes from `src-tauri/src/config.rs` `relay_base_url()`.

### Model catalogue
A static `models.json` shipped with the app (updated by app releases): `{ id, name, family, ggufUrl, sha256, sizeGB, layers, memoryGB, license }`. `memoryGB` covers weights plus the KV cache at the default 8192-token context. Downloads are verified against `sha256` before loading. The first catalogue holds 4 to 6 real models with verified URLs and hashes, at least one that fits a 16 GB machine. Only ungated downloads (no Hugging Face token needed); gated families such as Gemma and Llama are included only from ungated GGUF mirrors whose license allows redistribution, or left out.

### Testing
- Firestore and RTDB rules: emulator tests with `@firebase/rules-unit-testing`, one or more per invariant.
- TypeScript: Vitest. UI: Vitest + Testing Library with mocked Tauri IPC (`@tauri-apps/api/mocks`).
- Rust: `cargo test`.
- Two-machine manual test script per network mode before each release.

## Delivery

Four plans, in this order (3's spike can start alongside 1):
1. **Foundation**: app repo scaffold, design source, shared types, Firestore and RTDB rules with tests, data layer, sign-in in the app.
2. **Looms in the app**: machine probe, speed test client, LAN beacon, join check, requests and approval, all views ported from the mockup. Use tab without serving.
3. **Runtime**: spike, iroh transport, llama.cpp sidecars, model downloads, lan split, internet routing, local endpoint, presence, model configuration, relay server.
4. **Distribution and website**: CI builds and signing, auto-update, website rename and download page, docs.

## Open items for the owner

- **Release hosting**: the app repo is private, so GitHub Releases aren't downloadable by the public. Make the repo public, or use a separate public releases repo, or another host.
- **Code signing**: an Apple Developer account (notarization) and a Windows code-signing certificate.
- **Relay server**: a Hetzner Cloud VPS and the domain `loomshare.app`; the relay is `relay.loomshare.app`.
- **Google sign-in in the app**: a Google OAuth client of type Desktop app in the `shareloom-d0d23` Google Cloud project.
- **Realtime Database**: needs to be created in the console.

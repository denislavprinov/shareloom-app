# Internet split looms: design

Date: 2026-10-31. Status: approved for planning (the owner reviews the **[call]** items while the
plan is written). Amended 2026-11-02: Goal 5, the chosen set, sticky and head election (whole model
first, link-aware).

- Extends `docs/superpowers/specs/2026-10-30-looms-design.md` (the looms spec). Where this document
  and the looms spec disagree, this document wins, and the looms spec is updated to match as part of
  the work.
- Marked **[call]**: decisions made while writing this document that the owner did not state.
  Everything else was stated or approved by the owner.

## Intent

Today an internet loom only works with whole copies: every machine must hold the whole model in
memory, so a machine below the model's memory can't join, and no internet loom can run a model
bigger than its biggest machine. Lan looms already split a model across machines by layers, but only
on one local network.

The owner wants internet looms to offer the lan behaviour too, as a product option chosen at
creation: **Copies** (today's internet behaviour) or **Split** (the lan behaviour, over the
internet). Both stay in the product, so owners can pick, and the team can test both on real machines
and networks and see which works better.

## Goals

1. **Create**: an internet loom gets a second choice, **Copies** or **Split**. Fixed after creation,
   like the network mode.
2. **Split runs like a lan loom**: one head machine runs `llama-server` with other members'
   `rpc-server`s as layer workers; the head is elected on `/head/{loomId}` with the lan rule; layers
   are assigned in proportion to the memory each chosen machine gives; the model reloads when the
   head or a chosen worker is lost. The difference from lan: the traffic runs over iroh's internet
   paths (direct when hole punching works, through the Shareloom relay otherwise), and peers are
   reached through presence `nodeAddr` instead of mDNS.
3. **Every member downloads the whole GGUF**, as in lan looms, so any member can become head, and
   **a worker gets its layers from its own copy**, not from the head: before a load, the app
   pre-seeds the worker's llama.cpp tensor cache from its local file (see Serving), so the head
   doesn't upload a worker's layers over a home connection.
4. **Memory**: a split loom can run a model bigger than any one of its machines. No "Holds whole
   model" check and no memory floor at Create; Create shows the lan hint instead (`cap × minimum
   memory ≥ model memoryGB`, and the member count where the loom can start serving).
5. **Fewest machines, the head alone when it can**: a split internet loom uses only as few online
   machines as it needs to fit the model (unlike lan, which uses every online member), because every
   extra machine adds network round trips to every token. When the head's given memory covers the
   model's `memoryGB`, it serves alone. Copies and split are still compared on the same machines: the
   two-machine script gives each machine less than the model. The other online members **stand by**:
   they take over when a chosen machine goes offline.
6. **Speed minimums stay** (download, upload, latency), as for copies.
7. **UI**: Discover cards and the loom header show "Internet · Split"; the Overview shows the lan
   layer bar instead of "Full copy" rows, and "Standing by" for members outside the split; Create
   has a short hint that answers are slower when the model is split, because every token then crosses
   the internet.
8. **Design source first**: `docs/design/shareloom-app-looms.html` gets the change before the app
   does (AGENTS.md).

## Non-goals

- Changing lan looms. They keep using every online member, mDNS discovery, the lan-only rules, and
  head-uploaded worker layers (no cache pre-seed) **[call]**.
- Changing a loom's layout after creation, or converting copies to split.
- Members who only use a loom and serve nothing.
- Lan clusters inside an internet loom (machines on one network acting as one copy).
- New, bigger models in the catalogue **[call]**: the catalogue is unchanged by this work.
- A speed readout in the app (tokens/s per answer) **[call]**: the comparison between copies and
  split is measured by the two-machine test script, not shown in the UI.
- Compatibility with app builds from before this change **[call]**: no build has been released yet
  (the releases repo doesn't exist), so no installed app reads a split loom. (Loom docs from before
  the change are still handled: see Data.)
- Changing the relay **[call]**: its per-client receive cap (2 MiB/s, `IROH_CLIENT_RX_BPS`) stays.

## Anti-goals (a failure even if it works)

- Split weakens the lan-only rules for lan looms: a lan loom's model traffic leaves the local network
  or goes through a relay because some other loom on the machine is a split internet loom.
- An `rpc-server` is reachable by anyone but the current head of a loom the worker is a member of,
  with the same engine build. Over the internet this matters more than on a LAN: llama.cpp RPC has
  no authentication of its own.
- A split loom reshuffles its machines while it serves just because another member came online
  (every reshuffle is a model reload for everyone).
- Long explanatory text in the UI.

## Product behaviour

### Data
- `LoomDoc` gets `layout: 'copies' | 'split'` **[call: the field name]**. Set at creation, never
  changed. A lan loom is always `split`.
- A loom doc without the field (made before this change, e.g. test looms on production Firebase
  since commit `44b06a9`) reads as `copies` for internet and `split` for lan, in the data layer and
  in the rules, and stays updatable (leave, close, settings) without gaining the field **[call]**.

### Create
- Under **Internet**, a two-way choice **Copies** / **Split**, default **Copies** **[call]**. Lan
  shows no choice (lan always splits).
- **Copies**: unchanged (the internet memory floor and "Set minimum to N GB"). Its hint "Needs more
  than one machine" can point at Split.
- **Split**: no memory floor; the lan hint (`cap × minimum memory ≥ model memoryGB`, with the member
  count where the loom can start serving); plus one short hint that answers are slower when the model
  is split, because every token then crosses the internet. The speed minimums stay as for copies.
- The owner's machine still passes the loom's own check and becomes the first member.

### Discover, join check, request
- Cards and the join check show "Internet · Split" for a split loom, "Internet" for copies
  **[call: copies keeps today's label]**.
- Split join checks: CPU, GPU, RAM, OS, download, upload, latency, Disk. No **Holds whole model**,
  no **Same network**.
- **Disk** for a split loom: free disk plus what's already here of the model ≥
  `sizeGB + min(sizeGB, usableModelMemoryGB)` (the whole file plus the largest cache share this
  machine can be given) **[call]**. Copies and lan keep `sizeGB`.
- Discover's list query is unchanged: public open internet looms of both layouts.

### Loom detail
- Header: "Internet · Split" for split looms.
- **Overview** for split: the lan layer bar over the machines that hold layers; online members that
  stand by show "Standing by" in the members table **[call: the label, and the table only]**, with
  why under it, from presence `layers`: "One machine holds the model" or "Enough machines hold the
  model". They know it from a new presence field (below).
- **Use**: unchanged. The hint that the serving machine can read prompts stays; in a split loom the
  head serves.

### This machine
- Memory to give for a split internet loom follows the lan rule (not "at least the model's memory").
- The loom's status shows the core's reason while idle ("Standing by", "Waiting for a head"); today
  `status.ts` `myStatus` drops `error` while idle, which is fixed for every loom.
- Given memory is what a member promises: what this loom may use on this machine while it serves. A
  standby holds none of it, only its GGUF on disk and an idle `rpc-server`. The default, for a new
  member on a split internet loom: the whole model when this machine has 10% to spare, else the least
  the loom needs; `Give N GB` offers it whenever it fits.

### Serving (split internet looms)
- **Head election**: the lan rule on `/head/{loomId}` (claim only if empty or the holder is offline;
  the online member with the most given memory claims first, others wait 3 s; released by
  `onDisconnect`). Election already skips `downloading` and `paused` members. A split internet head
  that doesn't cover the model hands over once per term when it isn't serving and a candidate member
  gives more, or when idle if a member raises its given past the model, or when idle once the head it
  took over from has been back 2 minutes and covers the model alone. A term ends only when another
  machine holding the head has published `serving` after its claim. A machine whose term never
  published it isn't handed to, until it's seen serving or its given changes. After a release the old
  head waits 15 s before it claims back. A covering member that merely comes online doesn't move a
  serving head.
- **Who can be chosen** **[call]**: online members whose presence state is neither `downloading` nor
  `paused`. `RuntimeLoom.peers[]` gains `ready: boolean` for this (contract extension 8).
- **The chosen set** **[call: the exact rule]**: the head alone when its given memory reaches the
  model's `memoryGB`, every other ready member standing by. Otherwise, at each reload, the head reads
  its path to each ready member and adds them direct first, then relayed, then unknown; by RTT in
  25 ms bands; by given memory (largest first); by exact RTT; by `machineId`, until the set's given
  memory reaches `memoryGB`, dropping any worker it turns out not to need. When only relayed machines
  can cover the model, it serves on them. Layers are split in proportion to given memory inside the
  set. If every ready member together can't reach `memoryGB`, the loom waits the way a lan loom does.
  The memory check has the lan rule's coarseness (KV cache and compute buffers don't divide exactly by
  given memory); accepted as for lan **[call]**. A head alone that fails to load before it was ever
  ready takes at least one worker at its next pick, and on every load after that, until its given
  memory changes. With nobody ready it loads alone again, and a member that turns ready re-arms it. A
  head alone whose supervision gave up does the same when a member is ready, and stays head. With
  nobody ready it reports the error and releases, and a member that turns ready takes the split.
- **Sticky** **[call]**: once the set is loaded (a head alone is a loaded set), it changes when a
  chosen machine pauses or its RPC connection closes, the head changes, or the head's given memory
  crosses the model's. Presence going away alone doesn't end a worker whose RPC connection is open. A
  worker whose RPC connection closed is skipped for one pick while the rest can serve, and goes to the
  end of the standby list, so it can come back; when the rest can't serve, the pick keeps it and the
  reload dials it again. A member that comes online later stands by. Any reload re-chooses. One exception: while idle (the
  head's process ready for 2 minutes, no request in flight), at most once per load and once per 20
  minutes, a relayed worker is swapped for a member with a direct path, when that leaves fewer relayed
  workers, if that member was ready when the set loaded or dropped out of it; a member that newly
  comes online never triggers this. Only the chosen set feeds the head's reload fingerprint, so a
  standby's config change doesn't reload the head.
- **A chosen worker that refuses** (paused, no `rpc-server` yet) is replaced by the next ready
  standby in the pick's order, instead of the set going short **[call]**.
- **Standing by is told by the head** **[call]**: a worker can't compute the sticky set itself. The
  head tells each ready member outside the set that it stands by (for example a `Hello` with no
  layers). That member reports `idle` with the reason "Standing by" and publishes presence
  `standby: true` (a new optional boolean; the RTDB rules and their tests change to admit it).
  Until a member hears from a head it shows the reasons it shows today.
- **Worker cache pre-seed** (owner's choice): today no worker reads its own GGUF. On the first load
  of a layer assignment the head's `llama-server` sends every worker tensor over the tunnel, and the
  worker's `rpc-server -c` caches it under `LLAMA_CACHE=<data_dir>/rpc-cache` (`sidecar.rs:120`,
  `:188-201`). Upstream ggml RPC (to verify against the pinned commit `620d2225c`): for a tensor
  above a size threshold (10 MiB upstream) the head sends `SET_TENSOR_HASH` with a 64-bit FNV-1a
  hash of the raw bytes; on a hit the worker loads `<cache dir>/<%016llx>` from disk, on a miss the
  head sends the bytes. So before a split internet worker serves a layer range, the app writes those
  cache files from its own GGUF for every tensor of that range above the threshold (and the other
  tensors the range carries, e.g. the output tensors with the last layer, only when the head leaves
  them there: a head now keeps them, see AGENTS.md); tensors below the threshold still come from the
  head. The hash, threshold, cache path and which tensors a range carries are read from the pinned
  source, and a test proves the first load over the tunnel hits the cache. Cache files of a range
  the worker no longer holds, or of a loom it left, are deleted **[call]**. If the pinned engine
  can't support this as described, the builder stops and reports before building the rest of the
  runtime part.
- **Requests**: every member's request goes to the head over iroh's `shareloom/http/1`, on whatever
  path iroh has (direct or relay) **[call]**. A busy head queues a request in `llama-server`, as a
  lan head does, instead of refusing it as internet copies do **[call]**. The local endpoint's retry
  rule is unchanged (move to the next machine only before the first byte; for a split loom the only
  server is the head).
- **RPC traffic may use relay paths** **[call]**: the lan-only path rules apply to lan looms only.
  The internet relay is on while an internet loom of either layout is synced (today's rule). Over a
  relay path, the relay's 2 MiB/s per-client cap bounds first loads and long prompts; the test
  script records which path each run used.
- **Security**: unchanged from lan. RPC streams are accepted only from the loom's current head, a
  member, with the same engine build. Membership is checked at the handshake. No llama.cpp port
  listens on anything but `127.0.0.1`.
- GPU cap, run-when, pause and usage counters: as for lan workers and lan heads.

### Known limit
- Two machines that share both a lan loom and a split internet loom: iroh keeps one path set per
  remote, and the split loom drives relay or public paths to that remote, so the lan connection is
  likely to gain a non-LAN path and close with 451 `lan only`. The lan rule fails safe (no lan
  traffic leaves the network; the lan loom loses that peer). This is the existing open item "Lan
  peer with an internet path", made more likely; not fixed by this work **[call]**, and covered by a
  test that the lan rule still holds.

## Contract changes (UI ↔ Rust)

- **Contract extension 8**: `RuntimeLoom.layout: 'copies' | 'split'`; `RuntimeLoom.peers[].ready:
  boolean`; `RuntimeLoom.head` is set for lan looms and split internet looms.
  `RuntimeStatus.looms[].layers` and `isHead` are reported for both.
- `RuntimeStatus.looms[].error` may carry "Standing by" while `idle`.
- Presence (`/presence/{loomId}/{machineId}`) gains optional `standby: boolean`.

## Firestore and RTDB rules

- Loom **create**: `layout` is required and is `'copies'` or `'split'`; `network == 'lan'` requires
  `split`; the internet memory floor applies only to `copies`.
- Loom **update**: `layout` never changes, and a doc without the field may not gain one; a doc
  without the field reads as `copies` (internet) or `split` (lan) for every check.
- Request **create**: a split loom's checks carry no `whole-model` key; nothing else changes.
- Presence: `standby` is an optional boolean.
- Each change gets an emulator test, as for every invariant.

## Testing

- Rust: the chosen-set rule (fewest machines, head alone when it fits, links, ready only, ties,
  sticky, healing, refusal replacement), the cache pre-seed (hash and file names against the pinned engine; first load hits
  the cache), the lan-only rules still applying to lan looms while a split internet loom is synced,
  and a loopback test of a split internet loom through a local relay (head and worker on one
  machine, as the existing loopback lan tests do).
- Rules: the create, update and presence rules above.
- UI: Create (the choice, the floor only for copies, the hints), the Disk check, Discover and header
  labels, the Overview layer bar and "Standing by", the idle reason in status.
- **Two-machine test script**: `docs/testing/` gets a split internet run on real machines and
  networks next to the copies run, on the same two machines and model, recording for both: tokens/s,
  time to the first token, the first-load time, and whether the path was direct or relay; plus a
  third machine standing by and taking over. The split run gives each machine less than the model, so
  the head can't serve alone. The script also runs the same pair with the head covering the model, and
  a loom with one relayed member, for the gains.

## Docs to update

- The looms spec: Goals 9, Non-goals (drop "Splitting a model across machines in internet mode" and
  "Models that no single admitted machine can hold, in internet mode"), Create, Join check, Loom
  detail, Use and serving, the data model, the presence shape, rules invariants 3 and 4, the
  contract.
- `AGENTS.md`: the decisions (contract extension 8, split internet looms, the cache pre-seed) and the
  status line.
- `docs/design/shareloom-app-looms.html`: first, before the app. The owner reviews the mock change
  before it is ported **[call]**.

## Left to the builder

- How the lan runner (`lan.rs`) is reused for internet peers (dialing by `nodeAddr` and relay with
  `Mode::Internet`; today `rpc_tunnel`/`serve_tunnel` hard-code `Mode::Lan` and `Handler::accept`
  fixes every RPC connection to lan mode before its `Hello`), and how the lan-only checks are scoped
  to lan looms (`LanGuard::applies`, `admits_stream`'s `RPC_LAN_ONLY`, the `hooked` dial guard).
- Where the chosen-set state lives (today `lan_role` and the reload fingerprint are stateless and
  hash every online member).
- Timeouts and keep-alives that assume LAN round trips (`HELLO_TIMEOUT`, `DIAL_TIMEOUT`,
  `TUNNEL_TIMEOUT`, `RPC_LIST_TIMEOUT`, `TRAFFIC_WINDOW`, no QUIC keep-alive on RPC connections, the
  sidecar give-up after 5 exits in 10 min counting relay hiccups).
- `poll_peers` (skip split looms or poll the head only) and `worker_serving` for split.
- The exact copy of the hints and the mock's placement of the Copies/Split control, within the
  design's "light and minimal" rule.

# Internet Split Looms Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Internet looms get an owner choice at creation, **Copies** (today) or **Split** (the lan layer split, over iroh's internet paths), so a loom can run a model bigger than any one member and the team can compare both on real machines.

**Architecture:** A new immutable `layout: 'copies' | 'split'` on the loom doc drives the UI, the join check and the rules. In the core, a split internet loom reuses the lan runner (`lan.rs`: head election, `llama-server` + `rpc-server` workers, RPC over iroh tunnels) with `Mode::Internet` transport (peers dialed by presence `nodeAddr`, relay allowed), a sticky "fewest machines, at least two" chosen set with standbys, and a pre-seed of each worker's llama.cpp tensor cache from its own GGUF so the head doesn't upload the worker's layers.

**Tech Stack:** React 19 + TypeScript + Vite 8 (Vitest, Testing Library, oxlint), Firebase (Firestore and RTDB rules, emulator tests), Rust 1.99.1 with Tauri 2, iroh 1.3.0, llama.cpp `b11669` sidecars.

**Spec:** `docs/superpowers/specs/2026-10-31-internet-split-design.md`, which extends `docs/superpowers/specs/2026-10-30-looms-design.md`. Read both before any task. `AGENTS.md` is the source of truth for the stack and commands.

## Global Constraints

- Work on a branch `looms/split` off `main`, never on `main`. Commit messages are one imperative sentence in the repo's style ("Point the app at production Firebase").
- Lan looms don't change: every online member takes layers, mDNS discovery, the lan-only rules (`is_lan_addr`, `is_lan_path_ip`, 451 `lan only`), head-uploaded worker layers (no pre-seed).
- `LoomDoc.layout: 'copies' | 'split'`, set at creation, never changed; `network == 'lan'` ⇒ `split`; a doc without the field reads as `copies` (internet) or `split` (lan) and stays updatable without gaining it.
- UI copy, exactly: segmented labels "Copies" / "Split"; chip and tag "Internet · Split" for split internet looms, "Internet" for copies, lan unchanged; member label and core reason "Standing by". Hints stay short ("light and minimal").
- Split join checks: CPU, GPU, RAM, OS, download, upload, latency, Disk; no `whole-model`, no `same-network`. Split Disk: `freeDiskGB >= sizeGB + min(sizeGB, usableModelMemoryGB)`.
- Chosen set (split internet only): ready members only (online, presence state not `downloading`/`paused`), head first, then largest `givenMemoryGB`, ties by `machineId`, until the set's given memory ≥ the model's `memoryGB` **and** the set has ≥ 2 machines when a second ready member exists. Sticky while serving.
- Engine pinned: llama.cpp `b11669`, commit `620d2225c`; no engine patch, no new sidecar. iroh 1.3.0, one endpoint per machine, ALPNs `shareloom/rpc/1` and `shareloom/http/1` unchanged.
- Security unchanged: no llama.cpp port listens on anything but `127.0.0.1`; RPC streams only from the loom's current head, a member, with the same engine build; membership checked at the handshake.
- The relay is unchanged; its per-client cap stays `IROH_CLIENT_RX_BPS = 2097152`.
- Design source first: Task 1 changes `docs/design/shareloom-app-looms.html` and ends at an owner checkpoint; Tasks 5–7 port it only after the owner approves the mock.
- Contract extension 8 (`RuntimeLoom.layout`, `peers[].ready`, `head` for split; "Standing by"; presence `standby`) is recorded in `AGENTS.md` (Task 13).
- Commands: `npm test` (Vitest unit), `npm run test:emulator` (rules and data on the emulators; needs Java 21+), `npm run lint`, `npm run typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml` (after `npm run sidecars -- --target $(rustc -vV | sed -n 's/host: //p')`), engine tests with `-- --ignored engine_`.

## Review Focus

1. **Relay-only path between head and worker** (hole punching fails): the split still loads and answers, slower; no LAN-tuned timeout aborts the load or kills `llama-server`. Pinned by Task 12's relay-only engine test.
2. **A pre-seed interrupted** (app quit, disk full) mid-write: the next load never reads a truncated cache file as a hit. Pinned by Task 2's atomic-write test.
3. **Loom docs from before this change** (no `layout`, on production since `44b06a9`): members can still leave, the owner can still close and edit settings, and an internet one still enforces the memory floor. Pinned by Task 3's rules tests.
4. **A chosen worker drops while the loom serves**: a ready standby replaces it and the loom serves again, and a standby coming online or changing its memory never triggers a reload (the member's open stream ends with the existing `upstream_failed` event; checked on real machines by the split script's step 7). Pinned by Task 10 Steps 4–5.
5. **The same two machines share a lan loom and a split internet loom**: lan RPC never runs over a relay or public path (it closes with 451 instead). Pinned by Task 9's guard test and Task 12's security engine test.

---

## Shared names

- `src/data/types.ts`: `export type Layout = 'copies' | 'split'`; `LoomDoc.layout: Layout` (always present after `toLoom`).
- `src/data/layout.ts`: `layoutOf(doc: { network: NetworkMode; layout?: Layout }): Layout` (lan → `'split'`, internet → `doc.layout ?? 'copies'`); `isSplit(loom: { network: NetworkMode; layout: Layout }): boolean` = `network === 'lan' || layout === 'split'`.
- Task 4 (Rust agent): TS `RuntimeLoom.layout: Layout`, `RuntimeLoom.peers[].ready: boolean`, Rust `reasons::STANDING_BY = "Standing by"` sent as `RuntimeStatus.looms[].error` while `idle`.
- `Presence.standby?: boolean` (Task 8), `true` iff idle with `error === 'Standing by'`, omitted otherwise.
- Copy: chip/tag `Internet · Split` (split internet), `Internet` (copies), `Local` / `Local network` (lan, unchanged); member label `Standing by`; segmented `Copies` / `Split`.

## File map

- **Design source:** `docs/design/shareloom-app-looms.html` (Task 1).
- **Data and rules:** create `src/data/layout.ts` (`layoutOf`, `isSplit`); modify `src/data/types.ts`, `src/data/looms.ts`, `src/data/presence.ts`, `firebase/firestore.rules`, `firebase/database.rules.json`; tests in `firebase/tests/` and `src/data/*.test.ts` (Tasks 3, 8).
- **Checks and views:** `src/checks/evaluate.ts`, `src/views/create/{Create,Capacity}.tsx`, `src/views/loom/{Settings,Overview,LoomView}.tsx`, `src/views/common/{parts.tsx,status.ts,runtimeLooms.ts,background.ts,fixtures.ts}`, `src/views/machine/ConfigCard.tsx`, `src/views/join-check/*`, `src/views/discover/Discover.tsx`, `src/views/my-looms/MyLooms.tsx`, `src/runtime/{headElection.ts,hooks.ts,presenceFromStatus.ts}` (Tasks 4–8).
- **Rust core:** create `src-tauri/src/runtime/rpc_cache.rs` (GGUF tensor table, FNV-1a, layer placement, seed, prune); modify `runtime/types.rs` (contract), `runtime/transport.rs` (RPC in internet mode, timeouts, keep-alive), `runtime/lan.rs` (chosen set, standby, pre-seed before the Hello reply), `runtime/supervisor.rs` (runner choice, routing, cache bookkeeping), `runtime/sidecar.rs` (`BackoffPolicy::internet`) (Tasks 2, 4, 9–11).
- **Rust tests:** `src-tauri/tests/{ipc_contract,transport,lan_engine,security}.rs`, create `src-tauri/tests/split_engine.rs`, `src-tauri/tests/common/mod.rs` (the F32 fixture) (Tasks 4, 9, 12).
- **Docs:** the looms spec, `AGENTS.md`, create `docs/testing/two-machine-internet-split.md`, `relay/DEPLOY.md` (Task 13).

**Order:** 1 → (owner checkpoint) → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10 → 11 → 12 → 13. Task 2 is the stop condition for the runtime part: if its Step 1 fails, stop and report before Task 9. Tasks 5–7 wait for the owner's approval of Task 1. Tasks 9–12 don't depend on 5–8.

## Engine facts (pinned from llama.cpp `620d2225c`, tag b11669)

- **Hash**: `fnv_hash` in `ggml/src/ggml-rpc/ggml-rpc.cpp` is 64-bit FNV-1a: basis `0xcbf29ce484222325`,
  prime `0x100000001b3`, per byte `hash ^= b; hash *= prime`, over the bytes of one `set_tensor` call.
  llama.cpp sets each weight tensor whole (from the mmap), so the hash covers the whole tensor.
- **Threshold**: `const size_t HASH_THRESHOLD = 10 * 1024 * 1024;`, no env override.
  `rpc_use_hash_cache(tensor, size)` = `size > HASH_THRESHOLD && buffer usage == WEIGHTS`. The client sends
  `SET_TENSOR_HASH`; on a miss it resends `SET_TENSOR` with `cache_flag = 1`, and only then does the server
  write the file (`if (cache_dir && cache_flag)`).
- **Path**: `tools/rpc/rpc-server.cpp`: `cache_dir = fs_get_cache_directory() / "rpc"`;
  `fs_get_cache_directory()` returns `LLAMA_CACHE` unchanged when set. With `sidecar.rs:195-199` the dir is
  **`<data_dir>/rpc-cache/rpc/`**. File name `snprintf("%016" PRIx64, hash)`: 16 lowercase hex digits.
- **Layer placement** (`src/llama-model.cpp`, `get_layer_buft_list`): `n_gpu = n_gpu_layers >= 0 ?
  n_gpu_layers : n_layer_all + 1` (`-ngl all` parses to `-2`; the app passes `--fit off`);
  `i_gpu_start = max(n_layer_all + 1 - n_gpu, 0)`; `act = min(n_gpu, n_layer_all + 1)`; layer `il` in
  `0..=n_layer_all` (the last index is the output layer) is CPU when `il < i_gpu_start`, else device =
  `upper_bound(splits, float(il - i_gpu_start) / act)` over the cumulative normalised `-ts` fractions (f32).
  The input (`token_embd`) is always CPU; the output layer is `get_layer_buft_list(n_layer_all)`.
  **This differs from `plan_split`'s ranges by the output layer**: 36 layers, `-ngl all -ts 18,18` puts
  layers 0–18 on device 0 and 19–35 plus the output on device 1.
- **Output tensors** (`src/models/llama.cpp`, `load_arch_tensors`): `output_norm.weight`, `output.weight`
  (NOT_REQUIRED); when absent, `token_embd.weight` is created again with `TENSOR_DUPLICATED` on the output
  device (tied embeddings). `rope_freqs` per layer are tiny.
- **Block sizes** (`ggml-common.h`), `(id: blck, bytes)`: F32 (0: 1, 4), F16 (1: 1, 2), Q4_0 (2: 32, 18),
  Q4_1 (3: 32, 20), Q5_0 (6: 32, 22), Q5_1 (7: 32, 24), Q8_0 (8: 32, 34), Q2_K (10: 256, 84),
  Q3_K (11: 256, 110), Q4_K (12: 256, 144), Q5_K (13: 256, 176), Q6_K (14: 256, 210), Q8_K (15: 256, 292),
  IQ4_NL (20: 32, 18), IQ4_XS (23: 256, 136), I8 (24: 1, 1), I16 (25: 1, 2), I32 (26: 1, 4), I64 (27: 1, 8),
  F64 (28: 1, 8), BF16 (30: 1, 2), MXFP4 (39: 32, 17).
- **Fixture for a cache hit**: no tensor of `stories15M-q4_0` (19 MB) or `stories15M-q8_0` (token_embd
  9.34 MiB) passes the threshold. `tinyllamas/stories15M.gguf` (F32, 98,357,920 bytes, sha256
  `61b50d457809a5194818fd22e6724b456cd7bb9a6264c52c8110684c53f3704a`, repo `ggml-org/models-moved`) has
  `token_embd.weight` = 32000 × 288 × 4 = 36,864,000 bytes and no `output.weight`, so the worker holding the
  last range receives exactly one hashed tensor (the duplicated output). Every other tensor is below 10 MiB.

---

### Task 1: Design mock

**Files:** Modify `docs/design/shareloom-app-looms.html`: data :812–1024 (loom comment :813, looms :864–1000, `createDraft` :1018–1022), helpers :1051–1107 (`isInternet` :1062, `netChip` :1106, `netTag` :1107), `statusOf` :1191–1200, `loomCard` :1240, join header :1454, My looms rows :1620/:1642, loom header :1672, `modelSplit` :1919–1938, `requestShare` :1941–1956, `memberRow` :1958–1975, Create :2098–2130 and :2142–2146, :2174–2181, `readDraft` :2198–2206, `internetCapacityHtml`/`capacityHtml` :2214–2250, `createLoom` :2269, `memHint`/`configCard` :2397–2419. No test file: the mock is static HTML.
**Interfaces:** Consumes: nothing. Produces: the reviewed design the port follows: a `#create-layout` segmented (`seg('create-layout', [['copies', 'Copies'], ['split', 'Split']], …)`) in a `.field` labelled `Layout` under the Network field, shown only while `d.network === 'internet'`; `LAYOUT_HINT = { copies: 'A full copy on every machine.', split: 'Split across machines. Slower: every token crosses the internet.' }`; `isSplit(loom)`; chip text `Internet · Split`; the standby row label `Standing by`.

- [ ] **Step 1: Data.** Add `layout` to every loom in `DATA.looms` (`'split'` where `network: 'local'`, `'copies'` where `'internet'`) and to `createDraft` (`layout: 'copies'`). Turn `Night Owls Inference` (`LM-W9HF-4MJR`, `gpt-oss-120b`, :901) into `layout: 'split'` with `you: { role: 'member', memGB: 24, gpuCap: 80, when: 'always', paused: false, servedToday: 0 }`, three members with contiguous `layers` covering `0..layers-1` (one of them `you`), two with `status: 'standby'` and no `layers`, one `offline`. Update the comment at :813 to name `layout`.
- [ ] **Step 2: Helpers.** Add `const isSplit = (loom) => loom.network === 'local' || loom.layout === 'split';` after :1062. `netChip` :1106: `Local` / `Internet` / `Internet · Split`; `netTag` :1107: `Local network` / `Internet` / `Internet · Split` (icon `cloud` for both internet kinds). `statusOf` :1196: `isSplit(loom)` picks `Full copy · n%` vs `layers a–b of N`; the existing `case 'standby'` :1201 keeps `kind: 'standby'` (its CSS) but reads `label: 'Standing by'` with `sub: r ? \`copy of ${rangeText(r)}\` : ''` (the split internet standbys have no `copyOf`, so their sub is empty). `memberRow` :1962–1964, `configCard` :2419 and `memHint` :2399: `isSplit` instead of `isInternet`. The Overview chooser :1709 `${internet ? requestShare(loom, m) : modelSplit(loom, m)}` → `isSplit(loom) ? modelSplit(loom, m) : requestShare(loom, m)`; the row order :1703 already puts `standby` after layer holders. `modelSplit`'s tip :1933 stays.
- [ ] **Step 3: Create.** Add `LAYOUT_HINT` beside `NET_HINT` :2142. Insert after the Network `.field` (:2179) a `.field` with `<span class="label" id="create-layout-label">Layout</span>` and an `.inline-row` holding the `#create-layout` seg and `<span class="hint" id="create-layout-hint">`; the field has `hidden` unless `d.network === 'internet'`. In the `bindSeg($('#create-net'))` handler (:2122–2126) toggle that `hidden`; add `bindSeg($('#create-layout'))` that sets the hint text and calls `refresh()`. `readDraft`: `d.layout = segValue($('#create-layout', form))`. `capacityHtml` :2233: `if (d.network === 'internet' && d.layout === 'copies') return internetCapacityHtml(d, m);` and in the lan branch `const startAt = Math.max(d.network === 'internet' ? 2 : 1, Math.ceil(m.needGB / per));`. `internetCapacityHtml` :2221: `Use Split.` instead of `Use Local network.`. `createLoom` :2269: the floor only when `d.network === 'internet' && d.layout === 'copies'`.
- [ ] **Step 4: Verify in a browser** (Playwright `browser_navigate` to `file://<repo>/docs/design/shareloom-app-looms.html#<route>`, then `browser_snapshot`): `#create`: the Layout group with Copies/Split appears under Network only with Internet picked; picking Split hides "Set minimum to N GB" and shows `Starts at n members` with n ≥ 2 and the Layout hint; picking Copies with `gpt-oss-120b` shows `Use Split.`. `#discover`: the Night Owls card chip reads `Internet · Split`. `#my-looms`: its row chip reads `Internet · Split`. `#loom` (after opening Night Owls from My looms): header tag `Internet · Split`, the Model split bar with `… layers · 3 machines`, two rows whose Status cell reads `Standing by` and Layers cell `none`. `#machine`: the Night Owls config card shows `layers a–b of N` and no `Full copy`. The lan loom (`LM-7K3Q-92XD`) and a copies loom (`LM-T4GN-8RVA`) look as before.
- [ ] **Step 5: Commit.** `git add docs/design/shareloom-app-looms.html && git commit -m "Add the Copies/Split choice for internet looms to the design mock"`
- [ ] **Step 6: Owner checkpoint.** Stop here. The owner opens the five routes above and approves or asks for changes; Tasks 5–7 port only the approved mock. Record the approval (date) in the plan's progress notes.

---

### Task 2: Worker cache pre-seed module

**Files:** Create `src-tauri/src/runtime/rpc_cache.rs`; Modify `src-tauri/src/runtime/mod.rs:4-16` (`pub mod rpc_cache;`); Test: `mod tests` inside `rpc_cache.rs`.
**Interfaces:** Consumes: `sidecar::Ngl`. Produces:
- `pub const HASH_THRESHOLD: u64 = 10 * 1024 * 1024;` and `pub const CACHE_SUBDIR: &str = "rpc";`
- `pub fn cache_dir(data_dir: &Path) -> PathBuf` → `<data_dir>/rpc-cache/rpc`.
- `pub struct Fnv1a64(u64)`: `new()`, `update(&mut self, &[u8])`, `finish(self) -> u64`; `pub fn hash_name(hash: u64) -> String` (`format!("{hash:016x}")`).
- `pub struct TensorInfo { pub name: String, pub type_id: u32, pub dims: Vec<u64>, pub nbytes: u64, pub offset: u64 }` (`offset` absolute in the file); `pub fn read_tensor_table(path: &Path) -> anyhow::Result<Vec<TensorInfo>>` (GGUF v2/v3; `general.alignment` default 32; an unknown type id gives `nbytes: 0` plus a `log::warn!`, never a guess).
- `pub struct LayerSet { pub layers: Vec<u32>, pub output: bool }`; `pub fn device_layers(n_layer: u32, ngl: Ngl, tensor_split: &[u32], device: usize) -> LayerSet`; `pub fn range_of(set: &LayerSet) -> Option<[u32; 2]>`.
- `pub fn select<'a>(tensors: &'a [TensorInfo], set: &LayerSet) -> Vec<&'a TensorInfo>`.
- `pub struct Seeded { pub hashes: Vec<String>, pub written: usize, pub bytes_written: u64 }`; `pub fn seed(model: &Path, dir: &Path, set: &LayerSet) -> anyhow::Result<Seeded>` (blocking IO).
- `pub fn prune(dir: &Path, keep: &HashSet<String>) -> io::Result<usize>`; the index `<dir>/seeded.json` (a JSON array of the hashes this app wrote) bounds what `prune` may delete; files the engine wrote (lan head uploads) are never touched.

- [ ] **Step 1: Verify the pinned engine** — run `strings src-tauri/binaries/lib/libggml-rpc.0.dylib | grep -c SET_TENSOR_HASH` (Linux `libggml-rpc.so.0`, Windows `ggml-rpc.dll`) and `strings src-tauri/binaries/shareloom-rpc-server-* | grep -c LLAMA_CACHE`: both ≥ 1. Open `https://github.com/ggml-org/llama.cpp/blob/620d2225c/ggml/src/ggml-rpc/ggml-rpc.cpp` and `tools/rpc/rpc-server.cpp` and re-read `fnv_hash`, `HASH_THRESHOLD`, `rpc_use_hash_cache`, `get_cached_file`, `/ "rpc"` against the Facts above. **STOP and report** if the hash isn't FNV-1a 64 over the whole tensor, the threshold or the path suffix differ, the server loads a cached file without a client hash, or `SET_TENSOR_HASH` is absent from the dylib.
- [ ] **Step 2: Write the failing test `fnv1a64_vectors`** with a test helper `write_gguf(path, &[(name, dims, type_id, fill_byte)])` that writes a v3 GGUF (magic `GGUF`, u32 version 3, u64 counts, one KV `general.alignment` = u32 32, tensor infos, data at the next multiple of 32):
  ```rust
  assert_eq!(hash_name(Fnv1a64::new().finish()), "cbf29ce484222325");
  assert_eq!(hash_name(fnv(b"a")), "af63dc4c8601ec8c");
  assert_eq!(hash_name(fnv(b"foobar")), "85944171f73967e8");
  assert_eq!(fnv_chunks(b"foobar", 2), fnv(b"foobar"));   // 3 updates equal one
  ```
- [ ] **Step 3: Write the failing test `tensor_table_sizes_and_offsets`**:
  ```rust
  // (name, dims, type) → nbytes
  ("token_embd.weight", [288, 32000], 0 /*F32*/)  → 36_864_000
  ("blk.0.attn_q.weight", [288, 32000], 2 /*Q4_0*/) → 5_184_000
  ("blk.1.attn_q.weight", [4096, 4096], 12 /*Q4_K*/) → 9_437_184
  ("blk.2.ffn_up_exps.weight", [2880, 32, 2880], 39 /*MXFP4*/) → 2880*32*2880/32*17
  ("odd", [8], 99) → 0
  assert!(infos.iter().all(|t| t.offset % 32 == 0)); // and offsets strictly increase in file order
  ```
- [ ] **Step 4: Write the failing test `device_layers_matches_llama_cpp`**:
  ```rust
  (6, Ngl::All, &[3, 3], 1)        → LayerSet { layers: vec![4, 5], output: true }
  (6, Ngl::All, &[3, 3], 0)        → layers 0..=3, output false
  (36, Ngl::All, &[18, 18], 0)     → layers 0..=18, output false
  (36, Ngl::Layers(18), &[18], 0)  → layers 19..=35, output true   // CPU-only head keeps 0–18
  (36, Ngl::All, &[12, 12, 12], 1) → layers 13..=24, output false
  (36, Ngl::All, &[12, 12, 12], 2) → layers 25..=35, output true
  assert_eq!(range_of(&LayerSet { layers: vec![4, 5], output: true }), Some([4, 5]));
  assert_eq!(range_of(&LayerSet { layers: vec![], output: false }), None);
  ```
- [ ] **Step 5: Write the failing test `select_takes_layer_tensors_above_threshold_and_the_output`** on a table with `blk.3.attn_q.weight` (F32 `[2048, 2048]` = 16 MiB), `blk.3.attn_norm.weight` (F32 `[2048]`), `blk.4.attn_q.weight` (16 MiB), `token_embd.weight` (F32 `[2048, 8192]` = 64 MiB), `output.weight` (64 MiB):
  ```rust
  names(select(&t, &set(&[3], false))) == ["blk.3.attn_q.weight"]
  names(select(&t, &set(&[4], true)))  == ["blk.4.attn_q.weight", "output.weight"]
  names(select(&without_output, &set(&[4], true))) == ["blk.4.attn_q.weight", "token_embd.weight"]
  names(select(&without_output, &set(&[4], false))) == ["blk.4.attn_q.weight"]
  ```
- [ ] **Step 6: Write the failing test `seed_writes_hash_named_files_atomically`**: `seed(&gguf, &dir, &set(&[3], true))` → `written == 2`; each file in `dir` is named `hash_name(Fnv1a64 of that tensor's bytes read at its offset)` and has that tensor's length and bytes; no `*.part` remains; `seeded.json` parses to the same two hashes; a second `seed` → `written == 0`, `hashes` equal; then truncate the first `<hash>` file to half its length (an interrupted copy from an older build) and leave a `.x.part` beside it: a third `seed` → `written == 1`, that file has the full length and the tensor's bytes again, and no name other than the two hashes, `seeded.json` and the stale `.x.part` exists (the engine opens only `<hash>` names; `prune` removes the `.part`).
- [ ] **Step 7: Write the failing test `prune_deletes_only_indexed_files_not_kept`**: after Step 6's seed, write a foreign file `dir/0123456789abcdef` and `dir/.stale.part`; `prune(&dir, &HashSet::from([hashes[0].clone()]))` returns `2`; `dir` holds `hashes[0]` and `0123456789abcdef` only; `seeded.json` lists `hashes[0]` only.
- [ ] **Step 8: Run** — `cargo test --manifest-path src-tauri/Cargo.toml rpc_cache::`: FAIL to compile (no module).
- [ ] **Step 9: Implement `read_tensor_table`, `device_layers`, `select`, `seed`, `prune` in `src-tauri/src/runtime/rpc_cache.rs`** — `device_layers` mirrors the placement rule with `f32`; `select` keeps a tensor when `nbytes > HASH_THRESHOLD` and either its name starts with `blk.<il>.` for an `il` in `set.layers`, or `set.output` and it is `output.weight`, or `set.output`, no `output.weight` exists and it is `token_embd.weight`; `seed` streams each selected tensor once in 4 MiB chunks, hashing while copying to `<dir>/.<random>.part`, then either drops the part (a file `<hash>` of the right length exists) or renames it to `<hash>`, and rewrites `seeded.json` the same way.
- [ ] **Step 10: Run** — `cargo test --manifest-path src-tauri/Cargo.toml rpc_cache::`: PASS, 6 tests.
- [ ] **Step 11: Commit** — `git add src-tauri/src/runtime/rpc_cache.rs src-tauri/src/runtime/mod.rs && git commit -m "Add the rpc tensor cache pre-seed module"`

---

### Task 3: Loom layout in the data layer and Firestore rules

**Files:** Modify `src/data/types.ts` :6, :48–59; Create `src/data/layout.ts`, `src/data/layout.test.ts`; Modify `src/data/looms.ts` :12, :18, :36–41; `src/views/common/fixtures.ts` :57–81 (every `loom({…})` gets `layout`; add `splitPublic`); `src/views/create/Create.tsx` :32, :141 (typecheck only; Task 6 wires the control); `firebase/firestore.rules` :15–53, :119–128; `firebase/tests/helpers.ts` :89–91; `firebase/tests/firestore.looms.test.ts` :24–34, :176–182, new tests; `src/data/looms.emu.test.ts` :48–58.
**Interfaces:** Consumes: nothing. Produces: `Layout`, `LoomDoc.layout`, `Presence.standby?: boolean`, `layoutOf`, `isSplit`, `NewLoom` (now includes `'layout'`), `createLoom` storing `layout`, `toLoom` defaulting it, fixture `splitPublic: Loom` (`{ ...internetPublic, id: 'LM-S9PL-1TQ2', name: 'Night Owls Inference', modelId: 'gpt-oss-20b-mxfp4', layout: 'split' }`), rules helper `fx.legacyLoom(o)` (= `fx.loom(o)` without `layout`) and test helper `createDoc(actor, loom, id)`.

- [ ] **Step 1: Unit test** `src/data/layout.test.ts`:
  ```ts
  it('layoutOf defaults by network', () => {
    expect(layoutOf({ network: 'internet' })).toBe('copies')
    expect(layoutOf({ network: 'lan' })).toBe('split')
    expect(layoutOf({ network: 'internet', layout: 'split' })).toBe('split')
    expect(layoutOf({ network: 'lan', layout: 'copies' })).toBe('split')   // lan always splits
  })
  it('isSplit is lan or split', () => {
    expect(isSplit({ network: 'lan', layout: 'split' })).toBe(true)
    expect(isSplit({ network: 'internet', layout: 'split' })).toBe(true)
    expect(isSplit({ network: 'internet', layout: 'copies' })).toBe(false)
  })
  ```
- [ ] **Step 2: Run** `npm test -- src/data/layout.test.ts` → FAIL: module `./layout` not found.
- [ ] **Step 3: Implement.** `types.ts`: `export type Layout = 'copies' | 'split'` after :6; `layout: Layout;  // immutable; lan is always 'split'` after :51; `standby?: boolean;  // set by the core's "Standing by"` in `Presence` :109–112 (Task 7 reads it, Task 8 writes it). `layout.ts` as the shared names say. `looms.ts`: `NewLoom` adds `'layout'`; `toLoom = (snap) => { const data = snap.data(…) as Omit<LoomDoc, 'layout'> & { layout?: Layout }; return { ...data, layout: layoutOf(data), id: snap.id } }`; `createLoom` writes `layout: input.network === 'lan' ? 'split' : input.layout`. `fixtures.ts`: `layout: 'copies'` on the three internet looms, `'split'` on `lanPublic`, add `splitPublic`. `Create.tsx`: `newDraft` gets `layout: 'copies'`; the `createLoom` call :141 passes `layout: draft.layout`.
- [ ] **Step 4: Run** `npm test -- src/data/layout.test.ts` → PASS; `npm run typecheck` → clean (the fixtures and Create compile); `npm test` → PASS.
- [ ] **Step 5: Rules tests** in `firebase/tests/firestore.looms.test.ts`. First refactor :24–32: `createDoc(actor: string, loom: Over, id = NEW): Promise<void>` holds the batch body (`batch.set(looms/${id}, loom)` plus the owner member as today), and `createBatch` becomes `createDoc(actor, fx.loom({ memberCount: 1, createdAt: serverTimestamp(), updatedAt: serverTimestamp(), ...loomOverrides }), id)`; `const stamps = { memberCount: 1, createdAt: serverTimestamp(), updatedAt: serverTimestamp() }` is shared. In `helpers.ts` add `layout: 'copies'` to `fx.loom` and `legacyLoom: (o: Over = {}) => { const { layout: _l, ...rest } = loom(o); return rest }`, where `loom` is the local function `fx.loom` is built from (no self-reference, as the :87 comment asks). Add `layout: 'split'` to the two lan creates at :176–182. New tests:
  ```ts
  it('layout: create requires copies or split; lan requires split', async () => {
    await assertFails(createDoc('alice', fx.legacyLoom(stamps)))
    await assertFails(createBatch('alice', { layout: 'mesh' }))
    await assertFails(createBatch('alice', { network: 'lan', layout: 'copies', minimums: fx.minimums(lanSpeeds) }))
    await assertSucceeds(createBatch('alice', { network: 'lan', layout: 'split', minimums: fx.minimums(lanSpeeds) }, {}, 'LM-LAN1-SPLT'))
  })
  it('split internet skips the memory floor but keeps the speed minimums', async () => {
    await assertSucceeds(createBatch('alice', { layout: 'split', modelId: 'qwen3-32b-q8', minimums: fx.minimums({ ramGB: 4 }) }, {}, 'LM-SPLT-0004'))
    await assertFails(createBatch('alice', { layout: 'split', minimums: fx.minimums({ downMbps: -1 }) }))
  })
  describe('layout on update', () => {   // inside the existing settings describe's seed (LOOM owned by alice)
    it('never changes, and a legacy doc may not gain one', async () => {
      await assertFails(settings('alice', { layout: 'split' }))
      await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom() })
      await assertFails(settings('alice', { layout: 'copies' }))
    })
    it('a legacy internet doc reads as copies: settings, floor and close still work', async () => {
      await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom() })
      await assertSucceeds(settings('alice', { cap: 5 }))
      await assertFails(settings('alice', { minimums: fx.minimums({ ramGB: 10 }) }))
      await assertSucceeds(settings('alice', { status: 'closed' }))
    })
    it('a legacy lan doc reads as split', async () => {
      await seed(env, { [`looms/${LOOM}`]: fx.legacyLoom({ network: 'lan', minimums: fx.minimums(lanSpeeds) }) })
      await assertSucceeds(settings('alice', { minimums: fx.minimums({ ...lanSpeeds, ramGB: 4 }) }))
    })
    it('split internet settings skip the floor', async () => {
      await seed(env, { [`looms/${LOOM}`]: fx.loom({ layout: 'split' }) })
      await assertSucceeds(settings('alice', { minimums: fx.minimums({ ramGB: 4 }) }))
    })
  })
  ```
- [ ] **Step 6: Run** the emulator command on `firebase/tests/firestore.looms.test.ts` → FAIL: `exactKeys` rejects the `layout` key (every create with `fx.loom` fails), and the new tests fail.
- [ ] **Step 7: Implement the rules** in `firebase/firestore.rules`:
  ```
  function layoutOf(l) { return l.network == 'lan' ? 'split' : l.get('layout', 'copies'); }
  function holdsModel(l) {
    return layoutOf(l) == 'split' || (l.minimums.gpu == 'vram' ? … : …);   // the two floor branches as today
  }
  // validLoom: the 13 keys of today are required, `layout` is allowed:
  && l.keys().hasAll([…13 keys…]) && l.keys().hasOnly([…13 keys…, 'layout'])
  && (!('layout' in l) || l.layout in ['copies', 'split'])
  && (l.network != 'lan' || l.get('layout', 'split') == 'split')   // not layoutOf(l): that always says split for lan
  // create (after `validLoom(request.resource.data)`): && 'layout' in request.resource.data
  // update: && !changed().hasAny(['modelId', 'network', 'layout', 'createdAt'])
  ```
  (`changed()` is `diff().affectedKeys()`, so adding `layout` to a doc without it counts as a change and is refused.) Update the rule comments at :114 and the `holdsModel` comment.
- [ ] **Step 8: Run** the emulator command on `firestore.looms.test.ts` → PASS; `npm run test:emulator` → PASS (members/requests/usage tests still seed `fx.loom`, now with `layout`).
- [ ] **Step 9: Emulator test for the data layer.** In `src/data/looms.emu.test.ts` :48 (`createLoom writes the loom, the owner member and /acl`) add `expect(loom.layout).toBe('copies')` on the read-back doc, and a lan create asserting `'split'` even when the input says `'copies'`. Run the emulator command on that file → PASS.
- [ ] **Step 10: Commit.** `npm run lint && npm run typecheck && git add src/data firebase src/views/common/fixtures.ts src/views/create/Create.tsx && git commit -m "Add a loom layout to the data layer and the Firestore rules"`

---

### Task 4: Contract extension 8

**Files:** Modify `src-tauri/src/runtime/types.rs:6-60, 102-117, 119-230`; `src-tauri/src/runtime/transport.rs:297-332` (`LoomAllow`), `:1434-1466` (test fixture `runtime_loom`); `src-tauri/tests/ipc_contract.rs:85-113`; struct literals: `src-tauri/src/runtime/lan.rs:1321-1349`, `internet.rs:581-595`, `supervisor.rs:2070-2095`, `src-tauri/tests/transport.rs:134-182`, `security.rs:119-139, 217-239`, `lan_engine.rs:179-196, 224-238`; TS `src/data/types.ts:87-91`, `src/views/common/runtimeLooms.ts:30-54`, `runtimeLooms.test.ts`.
**Interfaces:** Consumes: TS `Layout`, `isSplit` (Task 3, `src/data/layout.ts`). Produces (Rust, `types.rs`): `#[serde(rename_all = "lowercase")] pub enum Layout { Copies, Split }`, `impl Default for Layout` = `Copies`; `RuntimeLoom.layout: Layout` with `#[serde(default)]`; `impl RuntimeLoom { pub fn is_split(&self) -> bool }` = `network == Lan || layout == Split`; `Peer.ready: bool` with `#[serde(default = "default_true")]`; `reasons::STANDING_BY: &str = "Standing by"`. `transport.rs`: `LoomAllow.split: bool` = `loom.is_split()` (behaviour unchanged until Task 9). TS: `RuntimeLoom.layout: Layout`; `RuntimeLoom.peers[].ready: boolean`.

- [ ] **Step 1: Write the failing Rust tests** in `types.rs`: add `"layout": "split"` and `"ready": false` to `LOOM_JSON` (:124); extend `runtime_loom_deserialises_from_the_ts_shape` with
  ```rust
  assert_eq!(loom.layout, Layout::Split);  assert!(loom.is_split());  assert!(!loom.peers[0].ready);
  ```
  add `layout_defaults_to_copies_and_ready_to_true` (the JSON without both fields → `Layout::Copies`, `!is_split()`; the same JSON with `"network": "lan"` → `is_split()`; `peers[0].ready`); add `(STANDING_BY, "Standing by")` to `reasons_are_exact_copy`.
- [ ] **Step 2: Write the failing contract test** in `tests/ipc_contract.rs`: `paused_loom()` gains `"layout": "split"`; new `split_loom()` = internet, `"layout": "split"`, one peer with `"ready": false`, `"head": null`; test `split_loom_status_is_idle_waiting_for_head`:
  ```rust
  assert_eq!(first["state"], "idle");  assert_eq!(first["error"], "Waiting for a head");
  assert_eq!(first["isHead"], false);  assert!(first["layers"].is_null());
  ```
- [ ] **Step 3: Write the failing TS test** in `src/views/common/runtimeLooms.test.ts`: in :66–85 the expected peers gain `ready: true` (online, serving) and `ready: false` (offline); add a presence with `state: 'downloading'` → `online: true, ready: false`; :87–96 becomes `'head for lan and split internet looms; null for copies'` with `mine: [lanPublic, internetPublic, splitPublic]` all given a head → `[{ machineId }, null, { machineId }]`; every expected loom gains `layout`.
- [ ] **Step 4: Run** — `cargo test --manifest-path src-tauri/Cargo.toml types::` and `npm test -- runtimeLooms`: FAIL (unknown field; missing property).
- [ ] **Step 5: Implement the types in `types.rs`, `LoomAllow.split` in `Allowlist::from_looms`, the TS types, and `buildRuntimeLooms`** (`layout: loom.layout`, `ready: p !== undefined && p.state !== 'downloading' && p.state !== 'paused'`, `head` when `isSplit(loom)`); add `layout: Layout::Split`/`Copies` and `ready: true` to every struct literal listed in Files.
- [ ] **Step 6: Run** — `cargo test --manifest-path src-tauri/Cargo.toml`, `npm run typecheck`, `npm test`: PASS.
- [ ] **Step 7: Commit** — `git add src-tauri src/data/types.ts src/views/common/runtimeLooms.ts src/views/common/runtimeLooms.test.ts && git commit -m "Carry layout and peer readiness in the runtime contract"`

---

### Task 5: Checks

**Files:** Modify `src/checks/evaluate.ts` :10–19, :62–131; `src/checks/evaluate.test.ts` :35–40 and new tests; `src/views/join-check/useCheckRun.ts` :137–143; `src/views/join-check/join-check.test.tsx` :28 and a new test; `src/views/discover/Discover.tsx` :76–78; `src/views/create/Create.tsx` :134; `src/views/common/fixtures.ts` :114.
**Interfaces:** Consumes: `Layout`, `isSplit` (Task 3). Produces: `CheckInput.layout: Layout`; row ids for a split internet loom `['cpu', 'gpu', 'ram', 'os', 'disk', 'down', 'up', 'latency']`; the split disk rule `diskNeedGB = model.sizeGB + Math.min(model.sizeGB, machine.usableModelMemoryGB)`.

- [ ] **Step 1: Unit tests** in `src/checks/evaluate.test.ts`: give the `internet` helper `layout: 'copies'`, `lan` `layout: 'split'`, add `const split = (machine, over = {}) => evaluateChecks({ network: 'internet', layout: 'split', minimums: internetMin, model, machine, modelOnDiskGB: 0, sameNetwork: null, ...over })`. Then:
  ```ts
  it('orders split internet rows: no whole-model, no same-network', () =>
    expect(ids(split(nvidia))).toEqual(['cpu', 'gpu', 'ram', 'os', 'disk', 'down', 'up', 'latency']))
  it('split disk needs sizeGB + min(sizeGB, usable)', () => {
    expect(row(split(cpu16), 'disk')).toMatchObject({ minimum: '29.6 GB', status: 'pass' })      // 20 + min(20, 9.6)
    expect(row(split(apple36), 'disk')).toMatchObject({ minimum: '40 GB', status: 'pass' })       // 20 + min(20, 27)
    expect(row(split({ ...apple36, freeDiskGB: 35 }), 'disk')).toMatchObject({ status: 'fail', gap: '5 GB short' })
    expect(row(internet({ ...apple36, freeDiskGB: 35 }), 'disk').status).toBe('pass')             // copies keep sizeGB
  })
  it('a machine below the model memory qualifies for split, not for copies', () => {
    expect(qualifies(internet(nvidia))).toBe(false)   // usable 24 < 27: whole-model fails
    expect(qualifies(split(nvidia))).toBe(true)
  })
  ```
  (`row(e, id)` = `e.rows.find((r) => r.id === id)!`; add it if the file has no such helper.)
- [ ] **Step 2: Run** `npm test -- src/checks/evaluate.test.ts` → FAIL: `layout` is not a `CheckInput` key (tsc) and the split rows still include `whole-model`.
- [ ] **Step 3: Implement** in `evaluate.ts`: `CheckInput.layout: Layout`; in `evaluateChecks` `const internet = input.network === 'internet'; const splitInternet = internet && input.layout === 'split'`; whole-model row only when `internet && !splitInternet`; the disk row's need is `splitInternet ? model.sizeGB + Math.min(model.sizeGB, m.usableModelMemoryGB) : model.sizeGB` (minimum text, pass and gap all use it). Pass `layout: loom.layout` in `useCheckRun.ts` :138, `Discover.tsx` :77, `Create.tsx` :134 (`layout: network === 'lan' ? 'split' : draft.layout`), and `layout: 'copies'` in `fixtures.ts` :114.
- [ ] **Step 4: Run** `npm test -- src/checks/evaluate.test.ts` → PASS; `npm run typecheck` → clean.
- [ ] **Step 5: Join-check test** in `join-check.test.tsx`: `const SPLIT_ROWS = ['CPU', 'GPU', 'RAM', 'Operating system', 'Disk', 'Download', 'Upload', 'Latency']` and
  ```ts
  it('split internet: no Holds whole model row, the speed test runs, no LAN scan', async () => {
    setup({ loom: splitPublic, probe: probeOf(nvidia), speed: speedOf(nvidia) })   // as the file's internet setup does
    expect(rowLabels()).toEqual(SPLIT_ROWS)
    expect(invoked('speed_test')).toHaveLength(1)
    expect(invoked('lan_scan')).toHaveLength(0)
  })
  ```
  Run `npm test -- src/views/join-check/join-check.test.tsx` → PASS.
- [ ] **Step 6: Commit.** `npm run lint && git add src/checks src/views && git commit -m "Evaluate split internet looms without the whole-model check"`

---

### Task 6: Create, Capacity, Settings

**Files:** Modify `src/views/create/Create.tsx` :25–50, :74–79, :104–120, :141, :158–161, :214–224, :266–280; `src/views/create/Capacity.tsx` :14–53, :56–79; `src/views/loom/Settings.tsx` :51–57; `src/views/create/create.test.tsx` :29, :69–76, new tests; `src/views/loom/settings.test.tsx` new test. Read-only: the approved mock (Task 1).
**Interfaces:** Consumes: `Layout`, `NewLoom.layout`, `isSplit` (Task 3); `CheckInput.layout` (Task 5); the mock's control (Task 1). Produces: `LAYOUT_OPTIONS: SegmentedOption<Layout>[]` (`Copies`, `Split`), `LAYOUT_HINT: Record<Layout, string>` (the mock's text), `capacity(draft: Pick<NewLoom, 'network' | 'layout' | 'cap' | 'minimums'>, model)` with the split branch; `Created.layout`.

- [ ] **Step 1: Capacity tests** in `create.test.tsx`: the `draft()` helper :29 gains a 4th param `layout: Layout = 'copies'`. Change :69–76 to expect `'Needs more than one machine. Use Split.'`. Add:
  ```ts
  it('capacity split: the lan rule, starting at 2 members at least', () => {
    expect(capacity(draft('internet', {}, 10, 'split'), model(27))).toEqual({
      ok: true, per: 9.6, title: 'Holds Test model', legend: ['Needs ~27 GB', '10 × 9.6 = 96 GB'], fix: null, hint: 'Starts at 3 members',
    })
    expect(capacity(draft('internet', {}, 10, 'split'), model(7.3)).hint).toBe('Starts at 2 members')
    expect(capacity(draft('lan', {}, 10, 'split'), model(7.3)).hint).toBe('Starts at 1 member')   // lan unchanged
  })
  ```
- [ ] **Step 2: Run** `npm test -- src/views/create/create.test.tsx` → FAIL: the split draft takes the internet (floor) branch; the hint still says `Use Local network.`
- [ ] **Step 3: Implement `capacity`** in `Capacity.tsx`: `CapacityDraft` adds `'layout'`; the copies branch is `if (draft.network === 'internet' && draft.layout === 'copies')` with the hint `'Needs more than one machine. Use Split.'`; in the shared branch
  ```ts
  const floorMembers = draft.network === 'internet' ? 2 : 1
  const n = Math.max(floorMembers, Math.ceil(Math.round(model.memoryGB * 10) / Math.round(per * 10)))
  ```
  The component's `internet` flag :59 becomes `copies` (same condition) for the Meter and the "how this is counted" hint; add the mock's split sentence as a second `<p className="hint">` only when `network === 'internet' && layout === 'split'` if the approved mock puts it in the capacity block (else it lives with the Segmented, Step 5).
- [ ] **Step 4: Run** `npm test -- src/views/create/create.test.tsx` → PASS.
- [ ] **Step 5: Form test** in `create.test.tsx`:
  ```ts
  it('Split is offered under Internet only, skips the floor and is sent', async () => {
    const { user } = renderView(<Create />, { machine: { runSpeedTest: vi.fn(async () => sampleSpeed) } })
    expect(screen.getByRole('group', { name: 'Layout' })).toBeInTheDocument()
    await user.type(nameInput(), 'Night Owls')
    await user.click(pick('Layout', 'Split'))
    expect(screen.getByText(LAYOUT_HINT.split)).toBeInTheDocument()          // import from './Create' or inline the mock's text
    await user.click(screen.getByRole('radio', { name: /Qwen3 32B/ }))        // 38 GB: above any 16 GB RAM floor
    await user.click(createButton())
    expect(message()).not.toHaveTextContent('Set the minimum memory')
    await waitFor(() => expect(createLoom).toHaveBeenCalledOnce())
    expect(vi.mocked(createLoom).mock.calls[0][0]).toMatchObject({ network: 'internet', layout: 'split' })
    await user.click(screen.getByRole('button', { name: 'Create another' }))
    await user.click(pick('Network', 'Local network'))
    expect(screen.queryByRole('group', { name: 'Layout' })).toBeNull()
  })
  ```
  Run → FAIL: no `Layout` group.
- [ ] **Step 6: Implement the form** in `Create.tsx`: `LAYOUT_OPTIONS`, `LAYOUT_HINT` beside `NET_OPTIONS` :36–42; after the Network `.field` (:217–224) render, only when `draft.network === 'internet'`, a `.field` with `<span className="label">Layout</span>` and an `.inline-row` holding `<Segmented label="Layout" value={draft.layout} options={LAYOUT_OPTIONS} className="seg--inset" onChange={(layout) => patch({ layout })} />` and `<span className="hint">{LAYOUT_HINT[draft.layout]}</span>`, laid out as the approved mock. In `submit`: `const copies = internet && draft.layout === 'copies'`; the floor check :117 runs only when `copies`; `createLoom` and `setCreated` carry `layout`. The preview `card` :158–161 and `Created` get `layout`; `CreatedPanel` :279 shows the "Each member needs" line only for copies, else the lan line; `previewLabel` unchanged. The Model hint :196 becomes `Memory the model needs. Copies: on each member. Split and Local: across the loom.`
- [ ] **Step 7: Run** `npm test -- src/views/create/create.test.tsx` → PASS (the :133 floor test still passes: Copies is the default).
- [ ] **Step 8: Settings.** Test in `settings.test.tsx` next to :74: `it('split internet settings keep the speed fields and skip the floor')`: render with `{ ...internetPublic, layout: 'split' }`, set RAM to `4`, save → `updateLoom` called with `minimums.ramGB === 4`, the Download field is present. Run → FAIL (floor message). Implement `problemOf` :53: `if (!isSplit(loom) && !meetsMemoryFloor(m, model.memoryGB))`. Run → PASS.
- [ ] **Step 9: Commit.** `npm run lint && npm run typecheck && git add src/views && git commit -m "Offer Copies or Split when creating an internet loom"`

---

### Task 7: Labels, Overview, status, This machine

**Files:** Modify `src/views/common/parts.tsx` :19–26 and callers `LoomCard.tsx` :36, `my-looms/MyLooms.tsx` :78/:114, `machine/ConfigCard.tsx` :107, `join-check/JoinCheck.tsx` :177, `loom/LoomView.tsx` :154; `src/views/common/status.ts` :10–46 and callers `MyLooms.tsx` :66–70, `ConfigCard.tsx` :87–96, `LoomView.tsx` :168–172, `Overview.tsx` :100–103; `src/views/loom/Overview.tsx` :38–45, :64–72, :76–81, :92, :100–103, :153; `src/views/common/runtimeLooms.ts` :10–25 and callers `ConfigCard.tsx` :51/:53, `background.ts` :255; tests `parts.test.tsx`, `status.test.ts`, `loom.test.tsx`, `machine.test.tsx`, `runtimeLooms.test.ts`, `discover.test.tsx`.
**Interfaces:** Consumes: `isSplit`, `splitPublic`, `Presence.standby` (Task 3). Produces: `NetChip({ loom })` / `NetTag({ loom })` with `loom: Pick<LoomDoc, 'network' | 'layout'>`; `netLabel(loom, long: boolean): string`; `myStatus(a: { loom: Pick<LoomDoc, 'network' | 'layout'>; … })` and `memberStatus(a: { loom; presence; … })` replacing their `network` field; `memoryBounds(loom, minimums, model, usableGB)` and `defaultConfig(loom, …)` with the same first argument.

- [ ] **Step 1: Label test** in `parts.test.tsx`:
  ```ts
  it('NetChip and NetTag say Internet · Split only for split internet looms', () => {
    expect(netLabel({ network: 'internet', layout: 'copies' }, false)).toBe('Internet')
    expect(netLabel({ network: 'internet', layout: 'split' }, false)).toBe('Internet · Split')
    expect(netLabel({ network: 'lan', layout: 'split' }, false)).toBe('Local')
    expect(netLabel({ network: 'lan', layout: 'split' }, true)).toBe('Local network')
    expect(netLabel({ network: 'internet', layout: 'split' }, true)).toBe('Internet · Split')
  })
  ```
- [ ] **Step 2: Run** `npm test -- src/views/common/parts.test.tsx` → FAIL: `netLabel` is not exported.
- [ ] **Step 3: Implement `netLabel(loom, long)` in `parts.tsx`** and make `NetChip`/`NetTag` take `loom` and call it; update the five callers (the Create preview `card` already carries `layout` from Task 6).
- [ ] **Step 4: Run** `npm test -- src/views/common/parts.test.tsx` → PASS; `npm run typecheck` → clean.
- [ ] **Step 5: Status tests** in `status.test.ts`: the `mine()` helper passes `loom: { network: 'internet', layout: 'copies' }` instead of `network`; `member()` likewise. Add:
  ```ts
  it('idle shows the core reason for every loom, else the lan join count', () => {
    expect(mine({ runtime: runtime({ state: 'idle', error: 'Standing by' }) })).toMatchObject({ kind: 'waiting', label: 'Idle', sub: 'Standing by' })
    expect(mine({ loom: { network: 'lan', layout: 'split' }, runtime: runtime({ state: 'idle', error: 'Waiting for a head' }) }).sub).toBe('Waiting for a head')
    expect(mine({ loom: { network: 'lan', layout: 'split' }, runtime: runtime({ state: 'idle' }) }).sub).toBe('3 of 10 joined')
  })
  it('split internet serving shows layers and head, not Full copy', () => {
    expect(mine({ loom: { network: 'internet', layout: 'split' }, runtime: runtime({ state: 'serving', layers: [0, 7], isHead: true }) }).sub).toBe('layers 0–7 of 62 · head')
  })
  it('a standby member reads Standing by', () => {
    expect(member(presence({ state: 'idle', standby: true }))).toEqual({ kind: 'waiting', label: 'Standing by', sub: '', progress: null })
    expect(member(presence({ state: 'idle' })).label).toBe('Idle')
  })
  ```
- [ ] **Step 6: Run** `npm test -- src/views/common/status.test.ts` → FAIL: `myStatus` has no `loom` field (tsc), the idle sub is `''`, the standby member reads `Idle`.
- [ ] **Step 7: Implement in `status.ts`:** `serving(split: boolean, layers, layerCount, sharePct, isHead)`; `myStatus`'s default branch becomes `view('waiting', 'Idle', r?.error ?? (a.loom.network === 'lan' ? \`${a.memberCount} of ${a.cap} joined\` : ''))`; `memberStatus`'s `case 'idle'` returns `p.standby ? view('waiting', 'Standing by') : view('waiting', 'Idle')`. Update the three callers (`MyLooms.tsx` :66–70, `ConfigCard.tsx` :87–90, `LoomView.tsx` :168–172) to pass `loom` and `sharePct: isSplit(loom) ? null : …`.
- [ ] **Step 8: Run** `npm test -- src/views/common/status.test.ts` → PASS; `npm run typecheck` → clean.
- [ ] **Step 9: Memory rule test** in `runtimeLooms.test.ts` after :28: `it('memoryBounds split internet: min from minimums', () => expect(memoryBounds(splitPublic, splitPublic.minimums, models[0], 27)).toMatchObject({ min: minimumUsableGB(splitPublic.minimums) }))`; the existing cases at :18–28 pass `internetPublic` / `lanPublic` as the first argument.
- [ ] **Step 10: Run** `npm test -- src/views/common/runtimeLooms.test.ts` → FAIL: the first argument is still a `NetworkMode` (tsc).
- [ ] **Step 11: Implement `memoryBounds(loom, minimums, model, usableGB)` and `defaultConfig(loom, …)` in `runtimeLooms.ts`:** `need = isSplit(loom) ? Math.max(1, minimumUsableGB(minimums)) : model.memoryGB`; update `ConfigCard.tsx` :51/:53 and `background.ts` :255 to pass `loom`. In `ConfigCard.tsx` :91–96 use `isSplit(loom)` for the share line and the hint.
- [ ] **Step 12: Run** `npm test -- src/views/common/runtimeLooms.test.ts` → PASS.
- [ ] **Step 13: Machine test** in `machine.test.tsx` next to :205: `it('a split internet loom's memory slider follows the lan rule')` rendering `my(splitPublic)`, asserting the `Memory to give` slider's `min` equals `String(minimumUsableGB(splitPublic.minimums))`, the card's meta shows `Internet · Split` and no `Full copy`. Run `npm test -- src/views/machine/machine.test.tsx` → PASS.
- [ ] **Step 14: Overview test** in `loom.test.tsx` next to :246:
  ```ts
  it('split internet overview draws the layer bar and Standing by rows', async () => {
    const standby: Member = { ...members[0], uid: 'u-jonas', role: 'member', displayName: 'Jonas Berg', machineId: 'm-jonas', city: 'Hamburg' }
    setup({
      loom: splitPublic, members: [members[0], members[1], standby],
      presence: { 'm-nvidia': presence(OWNER, 'serving', [0, 11]), [MY_MACHINE]: presence(ME, 'serving', [12, 23]),
        'm-jonas': { ...presence('u-jonas', 'idle'), standby: true } },
    })
    expect(screen.getByText('Internet · Split')).toBeInTheDocument()                    // header tag
    expect(screen.getByRole('columnheader', { name: 'Layers' })).toBeInTheDocument()
    expect(screen.getByText(`${models[0].layers} layers · 2 machines`)).toBeInTheDocument()
    expect(rowOf(/^Jonas Berg/).cells[4]).toHaveTextContent('Standing by')
    expect(within(rowOf(/^Jonas Berg/).cells[3]).getByText('none')).toHaveClass('muted')
    expect(screen.queryByText('Request share')).not.toBeInTheDocument()
  })
  ```
- [ ] **Step 15: Run** `npm test -- src/views/loom/loom.test.tsx` → FAIL: `Request share` is rendered and Jonas reads `Idle`.
- [ ] **Step 16: Implement in `Overview.tsx`:** `const split = isSplit(loom)` replaces `internet` at :38, :43, :65, :76, :81, :92, :102 (`!split` where `internet` was); `memberStatus` gets `loom`. The ModelSplit hint :153 takes the approved mock's text (Task 1).
- [ ] **Step 17: Run** `npm test -- src/views/loom/loom.test.tsx` → PASS.
- [ ] **Step 18: Discover chip test** in `discover.test.tsx` next to :67: `it('shows Internet · Split on split cards')` with `splitPublic` in the public list → `within(card('Night Owls Inference')).getByText('Internet · Split')`. In `join-check.test.tsx` add `it('the join header tags a split loom Internet · Split')` with `splitPublic`. Run `npm test -- src/views/discover/discover.test.tsx src/views/join-check/join-check.test.tsx` → PASS (green since Step 3; they pin the label).
- [ ] **Step 19: Commit.** `npm run lint && npm run typecheck && npm test && git add src/views && git commit -m "Show split internet looms as Internet · Split with the layer bar and Standing by"`

---

### Task 8: Webview runtime feed and standby presence

**Files:** Modify `src/data/types.ts` :109–112; `src/data/presence.ts` :10, :24–30 (`presenceChanged`), :171–175, :194–199; `src/runtime/presenceFromStatus.ts` :7–17 and its test; `src/runtime/headElection.ts` :11–29 and test :12–17, :75–79; `src/runtime/hooks.ts` :56, :78–83; `src/views/common/background.ts` :77, :92, :104–111; `src/views/common/background.test.tsx`; `firebase/database.rules.json` :25–36; `firebase/tests/database.test.ts` :137–148.
**Interfaces:** Consumes: `isSplit`, `splitPublic`, `Presence.standby` (Task 3); TS `RuntimeLoom.layout`, `peers[].ready` (Task 4). Produces: `PresenceInput.standby?: boolean`; `presenceFromStatus(s, loom: Pick<LoomDoc, 'network' | 'layout'>, config, nodeAddr)`; `decideHead(i: { loom: Pick<LoomDoc, 'network' | 'layout'>; … })` replacing `network`; (`buildRuntimeLooms` already carries `layout`, `peers[].ready` and `head` for every `isSplit` loom since Task 4.)

- [ ] **Step 1: RTDB rules test** in `database.test.ts` after :148:
  ```ts
  it('standby is an optional boolean', async () => {
    await assertSucceeds(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob', { standby: true })))
    await assertSucceeds(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob')))
    await assertFails(set(ref(as('bob').rtdb, presencePath('m-bob')), presence('bob', { standby: 'yes' })))
  })
  ```
- [ ] **Step 2: Run** the emulator command on `firebase/tests/database.test.ts` → FAIL: the `$other: { ".validate": false }` rule at :36 rejects `standby`.
- [ ] **Step 3: Implement in `database.rules.json`:** under `presence/$loomId/$machineId` (before `$other`) add `"standby": { ".validate": "newData.isBoolean()" }`.
- [ ] **Step 4: Run** the same command → PASS.
- [ ] **Step 5: Presence mapping test** in `presenceFromStatus.test.ts`:
  ```ts
  it('standby only while idle with the reason Standing by', () => {
    const split = { network: 'internet', layout: 'split' } as const
    expect(presenceFromStatus(status({ state: 'idle', error: 'Standing by' }), split, config, null).standby).toBe(true)
    expect(presenceFromStatus(status({ state: 'idle', error: 'Waiting for a head' }), split, config, null)).not.toHaveProperty('standby')
    expect(presenceFromStatus(status({ state: 'serving', error: 'Standing by' }), split, config, null)).not.toHaveProperty('standby')
  })
  ```
  The existing calls pass `{ network: 'internet', layout: 'copies' }` / `{ network: 'lan', layout: 'split' }` in place of the string. In `src/data/presence.test.ts` add `it('presenceChanged sees a standby flip')`: two inputs equal but for `standby: true` → `true`.
- [ ] **Step 6: Run** `npm test -- src/runtime/presenceFromStatus.test.ts src/data/presence.test.ts` → FAIL: `presenceFromStatus` still takes a network string (tsc), sets no `standby`, and `presenceChanged` returns `false`.
- [ ] **Step 7: Implement:** (`Presence.standby` exists since Task 3) `presenceFromStatus(s, loom, config, nodeAddr)` spreads `...(s.state === 'idle' && s.error === 'Standing by' ? { standby: true } : {})` and uses `loom.network` for `nodeAddr`; in `presence.ts` the writer :171–175 writes `standby: p.standby === true ? true : null` (RTDB drops null), `toPresence` :194–199 adds `...(v.standby === true ? { standby: true } : {})`, `presenceChanged` :24–30 adds `|| prev.standby !== next.standby`; `hooks.ts` :56 passes `loom`.
- [ ] **Step 8: Run** the same two files → PASS.
- [ ] **Step 9: Election test** in `headElection.test.ts`: the `input()` helper :13–17 gets `loom: { network: 'lan', layout: 'split' }` instead of `network`; :75–79 becomes
  ```ts
  it('copies internet looms never elect; split internet looms do', () => {
    const copies = { network: 'internet', layout: 'copies' } as const
    expect(decideHead(input({ loom: copies }))).toEqual({ kind: 'none' })
    expect(decideHead(input({ loom: copies, head: headOf('m-gone') }))).toEqual({ kind: 'none' })
    expect(decideHead(input({ loom: { network: 'internet', layout: 'split' } }))).toEqual({ kind: 'claim' })
  })
  ```
- [ ] **Step 10: Run** `npm test -- src/runtime/headElection.test.ts` → FAIL: `decideHead` has no `loom` field (tsc); the split internet input returns `none`.
- [ ] **Step 11: Implement:** `decideHead` takes `loom: Pick<LoomDoc, 'network' | 'layout'>` and starts with `if (!isSplit(i.loom)) return { kind: 'none' }`; `hooks.ts` :78 becomes `if (!isSplit(loom) || !feeds.held.looms.has(loom.id)) continue` and :83 passes `loom`.
- [ ] **Step 12: Run** the same file and `npm test -- src/runtime/hooks.test.tsx` → PASS.
- [ ] **Step 13: Feeds test** in `background.test.tsx`: `it('subscribes /head for lan and split internet looms only')` with `mine` holding `lanPublic`, `internetPublic`, `splitPublic` → `subscribeHead` called for `lanPublic.id` and `splitPublic.id`, never for `internetPublic.id`.
- [ ] **Step 14: Run** `npm test -- src/views/common/background.test.tsx` → FAIL: `subscribeHead` is called only for `lanPublic.id`.
- [ ] **Step 15: Implement in `background.ts`:** the `open` key :77 becomes `` `${loom.id} ${isSplit(loom) ? 'head' : 'nohead'}` ``, :92 parses the second token as `'head' | 'nohead'`, :111 subscribes when it is `'head'`. (`useLanAnnounce` :135 keeps `loom.network === 'lan'`: lan looms alone announce on mDNS.)
- [ ] **Step 16: Run** the same file → PASS.
- [ ] **Step 17: Run** `npm run lint && npm run typecheck && npm test && npm run test:emulator` → all PASS.
- [ ] **Step 18: Commit.** `git add src firebase && git commit -m "Feed split internet looms to the runtime and publish standby presence"`

---

### Task 9: Transport: RPC for split internet looms

**Files:** Modify `src-tauri/src/runtime/transport.rs:55-57` (timeouts), `:65-72` (refusal constants), `:246-253` (`Hello`), `:344-375` (`admits_stream`), `:424-429` (`LanGuard::applies`), `:667-695` (`Handler::accept`), `:924-976` (`bind`), `:1007-1067` (`open`/`connection`), `:1082-1127` (`rpc_tunnel`/`serve_tunnel`); tests `transport.rs:1316-1348, 1467-1536`; `src-tauri/tests/transport.rs`; callers `supervisor.rs:1268-1273` and `tests/lan_engine.rs:64-69` pass `Mode::Lan`.
**Interfaces:** Produces: `Hello { v, loom_id, engine, layers: Option<[u32; 2]>, #[serde(default)] output: bool, #[serde(default)] standby: bool }`; `Transport::rpc_tunnel(&self, mode: Mode, peer: &PeerAddr, hello: Hello) -> anyhow::Result<LocalTunnel>`; `pub const RPC_SPLIT_ONLY: &str = "rpc is for split looms"` (replaces `RPC_LAN_ONLY`); `pub fn dial_timeout(mode: Mode) -> Duration` = Lan 10 s, Internet 30 s (relay round trips plus hole punching); `pub fn reply_timeout(mode: Mode, alpn: &[u8]) -> Duration` = Lan 10 s, Internet HTTP 30 s, Internet RPC **6 min** (the worker pre-seeds its cache before answering); `HELLO_TIMEOUT` 15 s. `bind()` sets `QuicTransportConfig` (`iroh::endpoint::{QuicTransportConfig, QuicTransportConfigBuilder}`, `EndpointBuilder::transport_config`) with `keep_alive_interval(Some(15 s))` and `max_idle_timeout(60 s)`: the head's `llama-server` holds one TCP connection per RPC device open between requests, and the QUIC connection under it must survive NAT and relay idling.

- [ ] **Step 1: Write the failing unit test `allowlist_admits_rpc_for_split_internet_loom_from_head_only`** (twin of `:1468`; `runtime_loom` gains a `layout` arg):
  ```rust
  let split = runtime_loom("LM-SPLIT", Internet, Layout::Split, &[("m-a", a), ("m-h", head)], Some("m-h"));
  let copies = runtime_loom("LM-COPY", Internet, Layout::Copies, &[("m-h", head)], Some("m-h"));
  assert_eq!(allow.admits_stream(Mode::Internet, &head, ALPN_RPC, "LM-SPLIT"), Ok(()));
  assert_eq!(allow.admits_stream(Mode::Internet, &a, ALPN_RPC, "LM-SPLIT"), Err(NOT_THE_HEAD));
  assert_eq!(allow.admits_stream(Mode::Internet, &head, ALPN_RPC, "LM-COPY"), Err(RPC_SPLIT_ONLY));
  assert_eq!(allow.admits_stream(Mode::Lan, &head, ALPN_RPC, "LM-SPLIT"), Err(WRONG_MODE));
  ```
- [ ] **Step 2: Extend `lan_guard_rejects_relay_and_public_addrs`**: with `internet: true` and an empty allowlist, `before_connect(&via_relay, ALPN_RPC)` is `Accept`; with the remote in a lan loom only, it is `Reject`.
- [ ] **Step 3: Write the failing integration tests** in `tests/transport.rs` (`loom()` gains `network, layout` args):
  - `rpc_tunnel_in_internet_mode_through_relay`: relay from `local_relay()`; `Node::new("a", Some(url))`, `Node::new("b", Some(url))`, both `set_modes(false, true)`; both sync a split internet loom with `a` as head; `b.inbound.rpc = Pipe(echo_port)`; `a.transport.rpc_tunnel(Mode::Internet, &PeerAddr { node_id: b.id, addr: None }, hello(LOOM))` then two TCP round trips echo (as `rpc_tunnel_pipes_bytes`) and `b.inbound.rpc_calls == 2`.
  - `rpc_in_internet_mode_refused_for_copies_loom`: the same nodes with a copies loom → `refusal(a.transport.open(Mode::Internet, .., ALPN_RPC, ..)) == RPC_SPLIT_ONLY`.
  - `lan_rpc_still_refuses_relay_and_public_addrs_while_internet_bound`: `a.set_modes(true, true)`; a lan loom with `b`;
    ```rust
    let via_relay = PeerAddr { node_id: b.id, addr: Some(EndpointAddr::new(b.id).with_relay_url(url)) };
    assert!(matches!(a.transport.open(Mode::Lan, &via_relay, ALPN_RPC, &hello(LOOM)).await, Err(OpenError::Guard)));
    // the same with "203.0.113.7:4433" → Guard; with b.lan_addr() → Ok
    ```
- [ ] **Step 4: Run** — `cargo test --manifest-path src-tauri/Cargo.toml transport::tests` and `cargo test --manifest-path src-tauri/Cargo.toml --test transport`: FAIL (`rpc_tunnel` arity; `RPC_LAN_ONLY` refusal; `Reject` where `Accept` is expected).
- [ ] **Step 5: Implement in `transport.rs`** — `admits_stream`: replace the `loom.mode != Mode::Lan` check with `if alpn == ALPN_RPC && !loom.split { return Err(RPC_SPLIT_ONLY) }` (head checks stay); `LanGuard::applies` = `!self.internet || read(&self.allow).lan_only(remote)`; `Handler::accept` starts every connection with `Mutex::new(None)` (`admit` already fixes the mode from the `Hello`'s loom and runs `guard_lan_paths` for Lan); `connection()`: `let hooked = !internet;` so a lan RPC dial on an internet-bound endpoint runs `guard_lan_paths` at `:1061`; `rpc_tunnel`/`serve_tunnel` carry `mode`; `open` uses `reply_timeout(mode, alpn)`, `connection` uses `dial_timeout(mode)`; `bind()` adds the transport config.
- [ ] **Step 6: Run** — both commands and `cargo test --manifest-path src-tauri/Cargo.toml`: PASS.
- [ ] **Step 7: Commit** — `git add src-tauri && git commit -m "Admit RPC streams for split internet looms"`

---

### Task 10: Chosen set + standby

**Files:** Modify `src-tauri/src/runtime/lan.rs:58-227` (roles), `:229-257` (fingerprint), `:259-290` (`LanEnv`), `:390-471` (state), `:513-552` (`apply`), `:559-589` (`status`), `:601-631` (`on_rpc_stream`), `:697-738` (`run_worker`), `:741-779` (`Reload`), `:899-989` (`reload`), `:1042-1118` (`open_split`/`open_tunnels`); tests `lan.rs:1272-2233` (`FakeEnv` gains `preseed`; `peer()` gains `ready`); `src-tauri/tests/lan_engine.rs:60-115` (`Env::preseed`).
**Interfaces:** Consumes: `rpc_cache::{LayerSet, device_layers, range_of}`, `Hello.output`/`Hello.standby` (Task 9), `Peer.ready`, `reasons::STANDING_BY`. Produces:
- `pub struct Candidate { pub machine_id: String, pub given_gb: f64 }`; `pub struct Chosen { pub workers: Vec<String>, pub standby: Vec<String>, pub short_gb: Option<u32> }`; `pub fn choose_set(model_gb: f64, head_gb: f64, ready: &[Candidate], current: Option<&[String]>) -> Chosen`.
- `LanRole::Head { workers: Vec<LanWorker>, standby: Vec<LanWorker> }` (lan: `standby` empty); `pub fn split_role(loom: &RuntimeLoom, my_machine_id: &str, model_ready: bool, model_gb: f64, current: Option<&[String]>) -> LanRole`; `lan_role` keeps today's behaviour.
- `LanEnv::preseed(&self, model: &CatalogueModel, set: LayerSet) -> impl Future<Output = anyhow::Result<()>> + Send` (the app env runs `rpc_cache::seed` on a blocking thread; `FakeEnv` records `(model.id, set, Instant)`).
- Runner state: `State.chosen: Option<Vec<String>>` (the loaded workers' machine ids), `State.split_internet: bool`, `State.model: Option<CatalogueModel>`, `WorkerProc.standby: bool`; a standby worker's status is `(Idle, None, false, Some("Standing by"))`.

- [ ] **Step 1: Write the failing test `choose_set_rule`** (`c(id, gb)` builds a `Candidate`; `ids()` maps to machine ids):
  ```rust
  // model, head, ready, current → workers, standby, short
  (20.0, 16.0, [c("b",16), c("c",8), c("d",4)], None)  → ["b"], ["c","d"], None   // fits with two machines
  (20.0, 24.0, [c("c",8)], None)                        → ["c"], [], None          // at least two
  (20.0, 24.0, [], None)                                → [], [], None             // alone when nobody else is ready
  (40.0, 16.0, [c("b",16), c("c",8)], None)             → ["b","c"], [], None
  (40.0, 16.0, [c("b",16)], None)                       → ["b"], [], Some(8)
  (20.0, 8.0, [c("z",16), c("a",16)], None)             → ["a"], ["z"], None       // tie: machineId order
  (20.0, 16.0, [c("b",16), c("c",8)], Some(&["c"]))     → ["c"], ["b"], None       // sticky
  (20.0, 16.0, [c("b",16)], Some(&["c"]))               → ["b"], [], None          // c left: recomputed
  (30.0, 16.0, [c("b",16), c("c",8)], Some(&["c"]))     → ["b"], ["c"], None       // c no longer fits
  (20.0, 24.0, [c("c",8)], Some(&[]))                   → ["c"], [], None          // head served alone: at least two wins over sticky
  ```
- [ ] **Step 2: Write the failing test `split_role_uses_ready_members_only`**: a split loom (head `ME`) with peers b (`ready: true`), c (`ready: false`, `online: true`) → `LanRole::Head { workers: [b], standby: [] }`; a worker-side call with the head `ready: false` → `Worker` all the same (readiness gates choosing, not following).
- [ ] **Step 3: Write the failing test `split_head_tells_standby_members_and_sends_exact_ranges`** (`start_paused`): `FakeEnv::new(Some("MTL0"), &[])`, model `(36, 20.0)`, `split_loom(Some(ME), [b 16, c 8])` → after 5.1 s and `settle()`:
  ```rust
  assert_eq!(opened, [(node("machine-b"), Some([19, 35]), true, false), (node("machine-c"), None, false, true)]); // (node, layers, output, standby)
  assert_eq!(calls.closed, [calls.tunnels[1].2]);          // the standby notice closes at once
  assert_eq!(calls.heads[0].tensor_split, [18, 18]);
  assert!(eventually(|| runner.status() == (LoomState::Serving, Some([0, 18]), true, None)).await);
  ```
- [ ] **Step 4: Write the failing test `split_standby_change_does_not_reload`**: continue Step 3; c's given 8 → 12, `apply`, 10 s → `heads.len() == 1`; then b `online: false`, `apply` → within 5.1 s `heads.len() == 2` and `heads[1].rpc.len() == 1` with the tunnel to c carrying layers.
- [ ] **Step 5: Write the failing test `split_head_replaces_refusing_worker_with_next_standby`**: `FakeEnv::new(Some("MTL0"), &["machine-b"])`, peers b 16, c 8, model `(36, 20.0)` → `heads[0].rpc.len() == 1`; the open tunnel's node is `c` with `layers.is_some()`; no tunnel to b has `standby: true`; `lock(&runner.state).chosen == Some(vec!["machine-c".into()])`.
- [ ] **Step 6: Write the failing test `worker_reports_standing_by_from_hello`**: a split-loom worker (as `worker_reports_layers_from_head_hello`); `Link::stream_with(Hello { layers: None, standby: true, .. })` → the head side reads `HelloReply::Ok` and `runner.status() == (LoomState::Idle, None, false, Some("Standing by".into()))`; then a stream with `layers: Some([3, 5]), output: true` → `(Serving, Some([3, 5]), false, None)`.
- [ ] **Step 7: Write the failing test `split_worker_preseeds_before_acking_layers`**: `FakeEnv` records `preseed` calls with an `Instant`; after Step 6's layers stream, `calls.preseeded == [("qwen3-8b-q4km", LayerSet { layers: vec![3, 4, 5], output: true })]` and its `Instant` is before the head side read `Ok`; the lan-loom twin (`worker_reports_layers_from_head_hello`) asserts `calls.preseeded.is_empty()`.
- [ ] **Step 8: Run** — `cargo test --manifest-path src-tauri/Cargo.toml lan::tests`: FAIL (missing functions and fields).
- [ ] **Step 9: Implement `choose_set` in `lan.rs`** (a head serving alone because nobody else was ready takes the first ready member: the owner's "at least two" wins over stickiness; that is the only reload a newly ready member can cause):
  ```text
  keep `current` when it is Some, every id is in `ready`, memory_short_gb(model_gb, head_gb + their givens) is None,
      and (current is non-empty or ready is empty); standby = ready − current.
  else: sort ready by (given desc, machine_id asc); take while head_gb + Σtaken < model_gb − ε
      or taken.len() < min(1, ready.len()); short_gb = memory_short_gb(model_gb, head_gb + Σall ready) when the loop ran out.
  ```
- [ ] **Step 10: Implement the runner changes in `lan.rs`** — `apply` sets `state.split_internet` and `state.model`, uses `split_role(.., state.chosen)` for split internet looms and `lan_role` otherwise; `Reload` gains `standby: Vec<LanWorker>` and `split: bool`; `reload` computes each worker's `LayerSet` with `device_layers(model.layers, plan.ngl, &plan.tensor_split, device_index)` (device index = position in `-dev`, +1 when the head has a GPU) and for split looms puts `range_of(set)` and `set.output` in the worker's `Hello` (lan keeps `plan.ranges`); on `Spawned` it writes `state.chosen` and sends `Hello { layers: None, standby: true }` to each standby member via `open_tunnel` then `close_tunnel`, ignoring refusals; `open_split` for split looms refills from `job.standby` (given desc) until `job.short(..)` is `None` before the single re-split; `on_rpc_stream`: `standby` → set the flag, `accept_hello`, `Ok`; `layers: Some` on a split internet worker → `env.preseed(model, set).await` (an error is logged, never a refusal) before `accept_hello`; `run_worker` resets `standby` on a head change; `status` maps `standby`.
- [ ] **Step 11: Run** — `cargo test --manifest-path src-tauri/Cargo.toml lan::tests`: PASS; the existing lan tests are unchanged (`head_drops_refusing_worker_and_resplits` still sees `[12, 23]`, `[24, 35]`).
- [ ] **Step 12: Commit** — `git add src-tauri && git commit -m "Choose the fewest machines for a split internet loom"`

---

### Task 11: Supervisor wiring

**Files:** Modify `src-tauri/src/runtime/supervisor.rs:284-308` (`LoomEntry`), `:439-453` (entry identity), `:607-658` (`loom_status`), `:727-748` (`poll_peers`), `:789-828` (`serve_peer`), `:976-1015` (`targets`), `:1145-1225` (`EngineCtx`), `:1260-1304` (`AppLanEnv`), `:1334-1364` (`runner`); `src-tauri/src/runtime/lan.rs:39-53` (timeouts); `src-tauri/src/runtime/sidecar.rs:231-249` (`BackoffPolicy::internet`); `src-tauri/src/runtime/proxy.rs:310-316` (doc comment). Tests: `supervisor.rs:1800-2365`.
**Interfaces:** Consumes: `LanLoom`, `LanEnv::preseed`, `rpc_cache::{seed, prune, cache_dir}`, `Transport::rpc_tunnel(mode, ..)`, `RuntimeLoom::is_split`. Produces: `pub fn peer_http_opts(loom: &RuntimeLoom, mode: Mode) -> PeerHttpOpts` (`refuse_when_busy = mode == Internet && !loom.is_split()`); `LoomEntry.kind: (NetworkMode, Layout)`; `AppLanEnv { loom_id, ctx, on_event, mode: Mode }`; `EngineCtx.cache_keep: Mutex<HashMap<String, HashSet<String>>>` (loom → seeded hashes) and `fn prune_cache(&self)` (keep = the union; after every `preseed` and when a loom entry stops); `BackoffPolicy::internet()` = base 2 s, max 60 s, `give_up_after: 8`, `window: 20 min` (a relay reconnect or a worker's path change closes the head's RPC socket and `llama-server` exits with it; 5 exits in 10 min is reachable while each reload itself takes minutes over the internet); in `lan.rs`: `pub fn tunnel_timeout(split_internet: bool) -> Duration` = 10 s / **7 min** (dial 30 s plus the worker's pre-seed under `reply_timeout` 6 min), `pub fn rpc_list_timeout(..)` = 30 s / 120 s (`--list-devices` handshakes every worker over relay round trips), `pub fn traffic_window(..)` = 1 s / 5 s (activations arrive every few hundred ms at 100–150 ms RTT; the worker's GPU cap must not flap between tokens).

- [ ] **Step 1: Write the failing tests** in `supervisor.rs` (`loom()` gains a `layout` arg; `peer()` sets `ready: true`):
  ```rust
  // peer_http_opts_queue_for_split_and_lan
  assert!(!peer_http_opts(&loom(LOOM_A, Lan, Split, ..), Mode::Lan).refuse_when_busy);
  assert!( peer_http_opts(&loom(LOOM_A, Internet, Copies, ..), Mode::Internet).refuse_when_busy);
  assert!(!peer_http_opts(&loom(LOOM_A, Internet, Split, ..), Mode::Internet).refuse_when_busy);
  // targets_route_split_internet_loom_to_its_head: split internet loom, head = peer(1), FakeRunner.own() == None
  assert_eq!(f.sup.targets(LOOM_A), vec![Target::Peer(Mode::Internet, PeerAddr::from_peer(&peer(1)).unwrap())]);
  // and with head = ME → vec![]
  // poll_peers_skips_split_looms: FakeDeps.open_http records (mode, loom_id); one copies + one split loom, each with an online peer
  assert_eq!(record.polled, vec![(Mode::Internet, LOOM_A.to_owned())]);   // the copies loom only
  // entry_is_recreated_when_layout_changes: sync (Internet, Copies) then (Internet, Split) for LOOM_A
  assert_eq!(record.runners, 2);  assert_eq!(stops(&record), 1);
  // split_worker_serving_while_its_copy_downloads: model not on disk, FakeRunner reports Serving
  assert_eq!(states(&f.sup), [(LoomState::Serving, None)]);           // split internet
  // the copies twin → (LoomState::Downloading, None)
  ```
- [ ] **Step 2: Run** — `cargo test --manifest-path src-tauri/Cargo.toml supervisor::tests`: FAIL.
- [ ] **Step 3: Implement in `supervisor.rs`** — `AppDeps::runner`: `if loom.is_split() { LanLoom::new(id, AppLanEnv { .., mode: loom.network.into() }) } else { InternetRunner::new(..) }`; `AppLanEnv::open_tunnel` → `rpc_tunnel(self.mode, ..)`; `AppLanEnv::preseed` → `tokio::task::spawn_blocking(move || rpc_cache::seed(&model_path, &cache_dir(&data_dir), &set))`, then records `seeded.hashes` under the loom in `cache_keep` and calls `prune_cache()`; `reconcile_locked` drops a leaving loom's `cache_keep` entry and prunes; `targets()` takes the head arm for `is_split()` with `Mode::from(loom.network)`; `serve_peer` uses `peer_http_opts(&desired_loom, mode)`; `poll_peers` filters `!l.is_split()`; `loom_status`: `worker_serving = loom.is_split() && state == Serving`; `EngineCtx::spawn_server`/`spawn_rpc` take the mode and use `BackoffPolicy::internet()` for Internet.
- [ ] **Step 4: Implement the three timeout functions in `lan.rs`** and call them with `state.split_internet` at `:1024, :1089` (tunnels), `:322` (`list_rpc_devices` gets a `timeout` arg), `:1174` (throttle window).
- [ ] **Step 5: Run** — `cargo test --manifest-path src-tauri/Cargo.toml` and `cargo test --manifest-path src-tauri/Cargo.toml --test ipc_contract`: PASS.
- [ ] **Step 6: Commit** — `git add src-tauri && git commit -m "Run split internet looms on the lan runner"`

---

### Task 12: Loopback engine + security tests

**Files:** Create `src-tauri/tests/split_engine.rs`; Modify `src-tauri/tests/common/mod.rs:14-18, 24-52` (second fixture), `src-tauri/tests/security.rs:56-101, 216-278` (`split_loom()`, new test), `src-tauri/tests/lan_engine.rs:60-115` (`Env::preseed`, `mode`).
**Interfaces:** Consumes: `Transport::start_with_relay`, `set_modes(false, true)`, `shareloom_relay::iroh::{spawn_relay_http, IrohSettings}` (`local_relay()` as in `tests/transport.rs:500-507`), `LanRunner`, `LanEnv::preseed`, `rpc_cache::{cache_dir, Fnv1a64, hash_name, read_tensor_table}`, `transport::is_lan_path_ip`. Produces: `common::FIXTURE_F32_URL` = `https://huggingface.co/ggml-org/models-moved/resolve/499bc8821c6b12b4e53c5bffcb21ec206f212d81/tinyllamas/stories15M.gguf` (if that commit lacks the file, use `main` and record the sha256 seen), `FIXTURE_F32_SHA256` = `61b50d457809a5194818fd22e6724b456cd7bb9a6264c52c8110684c53f3704a`, `FIXTURE_F32_SIZE` = `98_357_920`, `pub fn fixture_model_f32() -> PathBuf`; `fixture_f32() -> CatalogueModel` (`layers: 6`, `memory_gb: 0.5`).

- [ ] **Step 1: Write the ignored test `engine_split_internet_loom_serves_through_relay`** in `split_engine.rs` (`#[tokio::test(flavor = "multi_thread")] #[ignore = "runs the fetched engine; downloads the fixture models once"]`): relay = `spawn_relay_http(&local_relay())`; `Node::internet("machine-head", url)` and `Node::internet("machine-worker", url)` (as `lan_engine.rs` `Node::lan`, but `start_with_relay` + `set_modes(false, true)`); peers carry `nodeAddr` = `EndpointAddr::new(id).with_relay_url(url).with_ip_addr(127.0.0.1:<bound port>)`, `ready: true`, given 1.0; looms `network: Internet, layout: Split`, head `machine-head`, model `fixture_f32()`. Apply the worker first (`model_ready: true`), then the head.
  ```rust
  assert_eq!(head_status, (LoomState::Serving, Some([0, 3]), true, None));     // within 120 s
  assert_eq!(worker_status, (LoomState::Serving, Some([4, 5]), false, None));
  assert!(!content.trim().is_empty());                                          // the chat through the head's port
  // cache: before the head's apply the worker's <data>/rpc-cache/rpc/ doesn't exist; once the worker serves:
  let expected = hash_name(fnv_of_tensor(&model_path, "token_embd.weight"));   // via read_tensor_table + Fnv1a64
  assert_eq!(files(&rpc_dir), [expected.clone()]);  assert_eq!(len(&rpc_dir.join(&expected)), 36_864_000);
  assert_eq!(seeded_json(&rpc_dir), [expected.clone()]);
  // after the chat: still exactly that file (a miss would make rpc-server write a second one)
  assert_eq!(files(&rpc_dir), [expected]);
  assert!(head_log.lines().any(|l| l.contains("RPC0[127.0.0.1:") && l.contains("model buffer size")));
  ```
  If `GGML_RPC_DEBUG=1` on the worker's `rpc-server` prints `cache hit` in this build, also assert that line and the absence of `cache miss`; otherwise the file count is the proof.
- [ ] **Step 2: Write the ignored test `engine_split_internet_loom_relay_only_path`**: the same with `nodeAddr` carrying the relay URL only; after the first chat byte, `head.endpoint().remote_info(worker_id)` has an `Active` `TransportAddr::Relay(url)` and the answer completes. If iroh moves to the loopback path before the first byte, poll `remote_info` every 100 ms from the head's `apply` and assert a relay path was `Active` in at least one sample.
- [ ] **Step 3: Write the ignored test `engine_lan_rule_holds_beside_a_split_internet_loom`** in `security.rs`: `Machine::start("a", Some(url))`, `Machine::start("b", Some(url))`; both sync `[lan_loom(b, ..), split_loom(b, ..)]` (`split_loom` = `internet_loom()` with `layout: Split`, `head: b`, peers `ready: true`); both looms reach `Serving` on `b` (head) and `a` within `SERVING_WITHIN`; `a.transport().internet_addr().is_some()`; sample `remote_info` between a and b every 200 ms from the first sync; a chat on the lan loom streams; the split loom answers a chat.
  ```rust
  // over every sample: a lan-mode connection never had a non-LAN active path
  assert!(samples.iter().all(|addrs| addrs.iter().all(|a| matches!(a, TransportAddr::Ip(s) if is_lan_path_ip(s.ip())))));
  // the Known limit may drop the lan peer (451): then its status is idle/"Waiting for a head", never serving over a relay
  ```
- [ ] **Step 4: Run** — `cargo test --manifest-path src-tauri/Cargo.toml --test split_engine -- --ignored` and `cargo test --manifest-path src-tauri/Cargo.toml --test security -- --ignored engine_lan_rule_holds`: FAIL (no fixture, no `Node::internet`).
- [ ] **Step 5: Implement the helpers** — `fixture_model_f32()` (the same `download_verified` path as `fixture_model`), `Node::internet`, `Env` with `mode: Mode::Internet` and `preseed` (as `AppLanEnv`, into `<dir>/<machine>/data/rpc-cache`), `split_loom()`, `local_relay()` copied from `tests/transport.rs:500`.
- [ ] **Step 6: Run** — the two commands: PASS; `cargo test --manifest-path src-tauri/Cargo.toml -- --ignored engine_` still passes the lan tests.
- [ ] **Step 7: Commit** — `git add src-tauri/tests && git commit -m "Test a split internet loom on loopback"`

---

### Task 13: Docs: the looms spec, AGENTS.md, the two-machine script, the relay note

**Files:**
- Modify: `docs/superpowers/specs/2026-10-30-looms-design.md` (Goals 9 at :42–45, Non-goals :47–55, Join check :75, Create :90–96, Loom detail :97–102, Use and serving :107–111, Components lan/internet mode :119–121, `LoomDoc` :180–191, presence :226–232, invariants 3–4 :244–245, `RuntimeLoom` :269–274)
- Modify: `AGENTS.md` (Status :11; Decisions: the contract-extensions bullet :101 and a new "Internet split looms" bullet after the "Internet looms" bullet; Open items: "Lan peer with an internet path")
- Create: `docs/testing/two-machine-internet-split.md`
- Modify: `relay/DEPLOY.md` (the `IROH_CLIENT_RX_BPS` row :21)

**Interfaces:**
- Consumes: every name from Tasks 2–12 as they landed (check the code, not this plan, for the final names).
- Produces: nothing code depends on.

- [ ] **Step 1: Update the looms spec.** Copy the decisions from `docs/superpowers/specs/2026-10-31-internet-split-design.md` into the sections listed above: Goal 9 lists Internet copies and Internet split; drop the two non-goals "Splitting a model across machines in internet mode …" and "Models that no single admitted machine can hold, in internet mode …"; Create gets the Copies/Split choice and the split capacity rule; the join check gets the split check set and Disk formula; `LoomDoc` gets `layout: 'copies' | 'split'; // immutable; lan ⇒ split`; presence gets `standby?: boolean`; invariants 3–4 get the layout rules; `RuntimeLoom` gets `layout` and `peers[].ready`, and its `head` comment becomes "lan and split internet: current /head/{loomId}". Keep the spec's **[call]** markers from the split design.

- [ ] **Step 2: Verify the spec.**

Run: `grep -n "Splitting a model across machines in internet mode\|no single admitted machine" docs/superpowers/specs/2026-10-30-looms-design.md`
Expected: no output.

- [ ] **Step 3: Update AGENTS.md.** Status: "Internet split code done; owner steps pending" plus the existing pending owner steps and "the split run in `docs/testing/two-machine-internet-split.md`". Decisions: rename the bullet to "Contract extensions (Plan 3 and internet split), 1–8" and add (8): `RuntimeLoom.layout` (`'copies' | 'split'`), `RuntimeLoom.peers[].ready`, `head` for split internet looms, "Standing by" in `looms[].error`, presence `standby`. New bullet **Internet split looms**: the chosen-set rule (verbatim from Global Constraints), sticky, standbys told by the head, RPC over `Mode::Internet` with relay allowed and lan-only rules scoped to lan looms, the worker cache pre-seed (the pinned hash, threshold, cache path and tensor selection exactly as Task 2 found them), the split Disk formula. Open items: "Lan peer with an internet path" notes that a split internet loom makes it more likely.

- [ ] **Step 4: Write `docs/testing/two-machine-internet-split.md`** in the shape of `two-machine-internet.md` (intro, `## Setup`, `## Steps` with an "Expected" per step, `## Runs`). Setup: A at home, B on a phone hotspot, C (the standby) anywhere; one reachable relay; `qwen3-8b-q4km` (5 GB file, 7.3 GB memory, 36 layers) so the same A and B can also run the copies script. Steps:
  1. Create a split internet loom on A (Copies/Split shown under Internet; header "Internet · Split"); B joins; A approves; both download the whole file.
  2. Head and split: the head is the machine giving more memory; Overview shows the layer bar over A and B ("36 layers · 2 machines"), although each could hold the model alone.
  3. Pre-seed: before the first load, B's `<app_data_dir>/rpc-cache` gains files; during the load, A's bytes sent stay near the size of B's tensors below the threshold, not B's whole share (Activity Monitor → Network, or `nettop -p <pid>`). Record the first-load time.
  4. Chat and curl from B and from A: record time to the response headers (`curl -w '%{time_starttransfer}'`), tokens/s and the path (direct or relay, from the app log).
  5. Relay only: block UDP as in `two-machine-internet.md` step 4; repeat step 4's numbers.
  6. Standby: C joins and comes online: C shows "Standing by" (on A and B too); A's and B's `llama-server` don't restart.
  7. Worker lost mid-answer: quit B's app while A streams an answer: the stream ends with the `upstream_failed` error event; C joins the set, the loom reloads and answers again.
  8. Head lost: quit the head's app: a new head is elected and serves.
  9. Lan and split together (only if two of the machines share a LAN): a lan loom between them keeps lan traffic on the LAN (tcpdump as in `two-machine-lan.md` step 6) or its lan connection closes with 451 `lan only`.
  10. Listening ports: `lsof -nP -iTCP -sTCP:LISTEN | grep -i shareloom` shows only `127.0.0.1`.
  `## Runs` holds one table per run with a row per mode: Copies (direct), Copies (relay), Split (direct), Split (relay); columns: time to headers, tokens/s, first-load time. "Not run on real machines yet."

- [ ] **Step 5: Add the relay note.** In `relay/DEPLOY.md`'s `IROH_CLIENT_RX_BPS` row, add that over a relay path the cap also bounds split looms' first loads and long prompts.

- [ ] **Step 6: Check the docs build nothing broken.**

Run: `npm run lint && npm run typecheck && npm test`
Expected: lint prints nothing, typecheck exits 0, every unit test passes.

- [ ] **Step 7: Commit**

```bash
git add docs/superpowers/specs/2026-10-30-looms-design.md AGENTS.md docs/testing/two-machine-internet-split.md relay/DEPLOY.md
git commit -m "Document internet split looms"
```

---

## Notes

- **Not run while planning:** no test, lint or cargo command was executed for this plan; the expected FAIL/PASS lines follow from reading the code at `44b06a9`. Line numbers are as of that commit; re-find them if a task before yours moved them.
- **Unverified engine details** (Task 2 Step 1 and Task 12 settle them): `src/models/qwen3.cpp`'s tied-output path (the "no `output.weight` → seed `token_embd.weight`" rule covers tied models whatever the arch); whether `GGML_RPC_DEBUG=1` prints `cache hit` in this build (Task 12 falls back to the file count); that the F32 fixture exists at the pinned Hugging Face commit (it exists on `main` with the sha256 above).
- **Pre-existing lan discrepancy, left alone:** `plan_split`'s ranges (and so lan `Hello.layers` and status layers) differ from llama.cpp's real placement by the output layer (36 layers, `-ts 18,18`: 0–18 / 19–35 + output). Task 10 sends exact ranges only for split internet looms, which the pre-seed needs. A follow-up can fix lan the same way.
- **The pre-seed gates the tunnel:** the worker answers the head's `Hello` only after seeding (one read and one copy of its share), hence the 6 min internet RPC reply timeout and the 7 min tunnel timeout; the head shows `loading` meanwhile.

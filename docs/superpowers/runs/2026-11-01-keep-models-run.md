# Looms: keep downloaded models

> Built from `docs/superpowers/plans/2026-11-01-keep-models.md` (Tasks 1–7). Edit the plan and rebuild; don't edit
> the plan text below in this file.

## Running in worca (read first; overrides conflicting plan text)

- **Scope:** Tasks 1–7 of the plan below, in the repo this run works on (`shareloom-app`), on the
  branch `looms/keep-models` forked from `main`. Read `AGENTS.md`, then the plan's **Spec** files, then the plan.
- **Out of scope:** Task 8 (the Layer cache row). The owner left decision D1 open: don't build it, and
  record the open item as Task 7 says.
- **Plan file:** the plan is in the repo at `docs/superpowers/plans/2026-11-01-keep-models.md`; it matches the text below.
- **Repo:** you work in a worktree of an existing repo. Never run `git init`, `git remote add`,
  `git push`, and never `cd` to another checkout. Skip the plan's "Commit" steps (and any "work in a
  worktree" line): worca commits the run.
- **Refiner:** fix only real errors (a wrong command, a wrong API, a wrong line reference, a
  contradiction with the code or a stale citation). Don't rename or restructure anything in an
  **Interfaces** block, and don't change file paths, names, types, UI copy, pinned versions or task
  boundaries.
- **Decomposer:** one task file per plan task, in plan order. Put two tasks in one phase only when they
  touch disjoint files and neither needs the other's output; otherwise use consecutive phases. Keep
  every step, test name, assertion and exact value. The last phase is integration-verify: `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:emulator`, `cargo test --manifest-path src-tauri/Cargo.toml`.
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

# Keep Downloaded Models Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Model files stay on the machine when a loom goes away, a loom whose model is here starts without a download, and This machine lists the downloaded models so a person can delete one by hand.

**Architecture:** The behaviour change is removing the one auto-delete (`useModelCleanup`); the core already reuses a file on disk and already refuses `model_delete` while a synced loom uses the model. Create, Discover and the join check move to one helper that counts a complete file as the model's whole size. The read-only "Model files on disk" table in `MachineView` becomes a per-model "Downloaded models" list with Delete, fed by a pure `modelRows` builder.

**Tech Stack:** Tauri 2, Rust 1.99.1, React 19, TypeScript, Vitest with Testing Library on jsdom, Tauri IPC mocked with `src/ipc/mocks.ts`.

**Spec:** `docs/superpowers/specs/2026-10-30-looms-design.md` (data model, UI ↔ Rust contract) and `docs/superpowers/specs/2026-10-31-internet-split-design.md` (the split Disk rule). There is no separate spec for this feature: the Requirements section below is it, and Task 2 writes it into the looms design spec.

## Global Constraints

- "Loom" is the product word, never "pool".
- "The app follows `docs/design/shareloom-app-looms.html`; design changes go there first, then get ported. Where the mockup and the spec disagree, the spec wins and the mockup gets corrected."
- The UI reaches the core only through `src/ipc/commands.ts`; every command rejects with `{ code, message }`.
- Model files: `<model_dir>/<modelId>.gguf`, `<modelId>.gguf.part` while downloading, `model_dir` = `<app_data_dir>/models`.
- `model_delete { modelId }` rejects with `model/in-use`, message `In use by a loom`, while a synced loom uses the model.
- Split Disk rule: `sizeGB + min(sizeGB, usableModelMemoryGB)`; copies and lan keep `sizeGB`.
- Catalogue `sizeGB` is decimal GB (`bytes / 1e9`, to 0.1); the probe's `freeDiskGB` is GiB. Don't change the probe.
- Copy uses the typographic apostrophe (`Couldn’t`), as the app does.
- Every `cargo` command on `src-tauri` needs the sidecars first: `npm run sidecars -- --target $(rustc -vV | sed -n 's/host: //p')`.
- `npm run tauri dev` may be running in the main checkout: work in a worktree and never switch branches there.

## Review Focus

1. A person leaves a loom and deletes its model seconds later, before the debounced `runtime_sync` (500 ms, `background.ts:20`) has landed or while the core still stops the runner: the row looks free, the core answers `model/in-use`, the person reads "Still in use by a loom. Try again in a moment.", the file stays, and a second try works. Test: Task 6, `a refused delete says to try again and the second try works`.
2. The confirm is open when a loom starts using the model (a request approved, a loom synced): the confirm closes and the button goes disabled with its reason, so nothing can be confirmed against a stale row. Test: Task 6, `an open confirm closes when the model comes into use`.
3. The model is used by a loom held on another of this person's machines, or by a closed loom: it isn't in use here, so Delete works, and Used by says why. Test: Task 5, `looms not synced here are named but don’t hold the file`; Task 6, `a loom on another machine or a closed one doesn’t block Delete`.
4. A person leaves mid-download and deletes the partial at once: the cancelled task has ended before the files go, no `.part` comes back, the row doesn't show the old progress, and the next loom on that model downloads from zero. Test: Task 1, `deleting_a_partial_after_leaving_mid_download`; Task 5, `old progress of a model no loom here uses is ignored`.
5. A person deletes an unused model while a split loom runs here: that loom's engine-written layers stay, so its next start doesn't make the head send them all again (`remove_engine_files` is shared by every model; a lan worker's layers are all engine-written). Test: Task 1, `deleting_a_model_keeps_the_engine_cache_while_a_split_loom_is_synced`.

---

## Requirements

- **R1.** Leaving or removing a loom, or a loom leaving My looms for any reason, never deletes model files.
- **R2.** A loom whose model is on disk starts without downloading. A model on disk isn't counted as needing its download size again in any disk check; a split's rule still counts what it really needs.
- **R3.** A place in the UI lists downloaded models: name, size on disk, which of this user's looms use it. In use by a synced loom: Delete disabled with the reason, and the core's `model/in-use` handled if it races. Confirm first. Total used and free disk. An empty state. Files outside the catalogue and `.part` files are handled, and a later need of a deleted model is clear.
- **R4.** Design first, then the port. The looms design spec and AGENTS.md updated in the repo's factual style.
- **R5.** The RPC tensor cache: say what happens now that models outlive looms, and bring the answer to the owner as a decision.

## Findings

Read in the code on 2026-11-01; the tasks rely on these.

- **One auto-delete.** `useModelCleanup` (`src/runtime/hooks.ts:152-241`, helpers in `src/runtime/modelCleanup.ts`), mounted at `src/views/common/background.ts:280`, is the only UI path: `hooks.ts:180` is the only `modelDelete` caller. In Rust, `ModelStore::delete` is reached only from `Supervisor::delete_model` (`supervisor.rs:711`, `:1446`) and the `model_delete` command (`runtime/mod.rs:74`). `runtime_sync([])` on sign-out (`background.ts:173`) and before an update (`update/updater.ts:117`) keeps the files (`supervisor.rs:417-418`).
- **Reuse works in the core.** `reconcile_loom` asks `model_ready` before any download (`supervisor.rs:489-492`), which is "the file exists" (`models.rs:89-91`); only a sha256 match names a file `.gguf` (`models.rs:284-289`). A `.part` resumes (`tests/models_download.rs:227`). Today's 12 GB re-download came only from `useModelCleanup`.
- **The disk checks undercount a complete file (a bug).** `sizeGB` is decimal GB (`scripts/catalogue/check-catalogue.mjs:6-7`); `Discover.tsx:19,75-77`, `Create.tsx:52,140` and `useCheckRun.ts:57,129-130` divide bytes by `2**30`. gpt-oss 20B on this Mac is 12,109,566,624 bytes: 11.28 against its `sizeGB` 12.1, so `evaluate.ts:110-115` asks for 0.82 GB free for a model that needs no download (Qwen3.8 27B 1.33, the 34.8 GB model 2.39), and shows "11.3 GB already here". The split formula at `evaluate.ts:111` is right: with correct numbers it reduces to free ≥ `min(sizeGB, usable)`, the cache's room.
- **The copy promises a download regardless:** `JoinCheck.tsx:182-183` and `:317`.
- **`diskUsage` goes stale.** `LoomsContext.tsx:82-100` reads it on mount and when a download finishes, not after a delete. `freeDiskGB` is the last probe (`MachineContext.tsx:131`).
- **`model_disk_usage` can list what `delete` refuses.** `disk.rs:44-50` takes any `*.gguf`; `models.rs:102` refuses a name that fails `is_model_id` (`models.rs:377`).
- **A delete wipes every model's engine cache.** `models.rs:113-115` runs `remove_engine_files`, which holds no per-model record, so deleting an unused model also removes the layers of a split loom running here on another model; its next start re-uploads them. With a by-hand delete this is a normal action. Task 1 clears the cache only while no split loom is synced.
- **A half-failed delete.** The same lines return an error when the cache can't be cleared, after the model file is already gone (`supervisor.rs:724-726`). With a by-hand delete the person would see an error for a delete that worked.
- **Left alone:** the core's `check_disk` also wants 1 GiB of headroom (`models.rs:314-323`) and the UI rule doesn't. That is older than this work and not about reuse.

## Design decisions

- **Placement: a "Downloaded models" section on This machine, replacing "Model files on disk"**, as the last section (`MachineView.tsx:142-183,228`; mock `:2365-2368`). Files belong to the machine, not to a loom or an account. The view already holds this table and free disk (`MachineView.tsx:35`), and the sidebar reaches it two ways (`Sidebar.tsx:19,53`). It isn't a menu: the account menu holds version, update and sign-out in a small popover (mock `:786-790`) with no room for a table and a confirm, and a fifth nav item (`Sidebar.tsx:15-20`) would be a whole view for one table.
- **A file outside the catalogue** gets a row under its model ID, noted `Not in this version of Shareloom`, with Delete; the core's `delete_model` doesn't consult the catalogue. This resolves today's orphaned files. A foreign file (`My Model.gguf`, any name failing `is_model_id`) wasn't written by the app: it isn't listed or counted.
- **A `.part` no synced loom uses** (a leave mid-download: `cancel_unused_downloads` keeps it, `supervisor.rs:568-583`) gets `Partial download` and can be deleted. **A `.part` a synced loom uses** shows `Downloading` or `Download paused` and can't: the core refuses, and cancelling would be undone by the next reconcile since the loom still needs the file. To stop it, the person leaves the loom or pauses it.
- **A paused loom still holds its model**: it is synced, so the core refuses, and the reason names it.
- **After a delete**, a loom that needs the model downloads it again by the existing path (`supervisor.rs:489-492`): the loom's status reads `Downloading x%` and the row returns with `x of y GB` and `Downloading`. The confirm says so beforehand.
- **Model file sizes are decimal GB**, like the catalogue, everywhere they show: gpt-oss 20B reads 12.1 GB, not 11.3, and a finished download no longer jumps from "12.1 of 12.1" to "11.3". Free disk stays the probe's number.
- **Another Shareloom account on this machine:** "this user's looms" comes from `mine`, so the other account's looms aren't named; they download again if the file is gone.

## Decision for the owner: D1, the RPC tensor cache

**Status (owner, 2026-11-01): open.** Tasks 1-7 run now and record it as an open item; Task 8 isn't built until the owner decides.

**What happens to those files now.** `<data_dir>/rpc-cache/rpc/` holds two kinds of file:

- **Pre-seeded** (listed in `seeded.json`): `rpc_cache::prune` (`rpc_cache.rs:470`) deletes them when their loom stops (`supervisor.rs:1489-1495`) or after the next pre-seed (`:1415`). This plan doesn't change that.
- **Engine-written** (a head's uploads, not listed): `prune` never touches them. Only `remove_engine_files` (`rpc_cache.rs:505`) does, and its only caller is `ModelStore::delete` (`models.rs:114`). Until now, leaving a model's last loom ran it; **after this plan only a by-hand model delete does, and only while no split loom is synced here.**

On this Mac today: 56 files, 5,544,230,400 bytes (5.2 GiB), and no `seeded.json`, so all of it is engine-written and `prune` will never reclaim it. Space is reclaimed only by deleting some model, and that wipes every model's engine cache, since the files carry no model. The cache is bounded (files are named by tensor hash, so at most about one model's size per model used), but it is outside the list's total.

**Options.**

- **A (recommended): one extra row, `Layer cache`, with its size and Clear.** Honest and small: Task 8, two commands and one row. Clear is disabled while a split loom is synced here. It restores what the auto-delete used to do, by hand, in the same place.
- **B: reclaim automatically when the last split loom stops.** No UI, but a rejoin loses the cached layers and a head uploads them again, which is the waste this work removes.
- **C: leave it and record an open item.** No code; Task 7 writes the item. The 5.2 GiB stays invisible until someone deletes a model.

The plan is complete without Task 8: **Tasks 1-7 assume C, and Task 8 runs only if you pick A.**

## File structure

| File | Responsibility |
|---|---|
| `src/checks/disk.ts` (new) | Model files against catalogue sizes: `bytesToGB`, `modelIsHere`, `modelOnDiskGB`. |
| `src/views/machine/modelRows.ts` (new) | Pure: `diskUsage`, `progress` and `mine` to one row per model. |
| `src/views/machine/ModelFiles.tsx` (new) | The Downloaded models section: table, confirm, delete, messages. Takes the GPU engine row with it. |
| `src/views/machine/MachineView.tsx` | Loses `Disk`, `onDisk`, `downloading`; renders `ModelFiles`. |
| `src/views/common/LoomsContext.tsx` | Gains `refreshDisk` and `deleteModel`. |
| `src/runtime/hooks.ts`, `src/runtime/modelCleanup.ts` (deleted) | `useModelCleanup` goes. |
| `src-tauri/src/machine/disk.rs`, `src-tauri/src/runtime/models.rs` | The listing and delete rules. |
| `docs/design/shareloom-app-looms.html`, the specs, `AGENTS.md`, `docs/testing/` | Design source and record. |

---

### Task 1: Core: list what can be deleted, keep the cache of a running split loom, pin reuse

**Files:**
- Modify: `src-tauri/src/machine/disk.rs:43-50` (`parse_model_file`) and its tests `:108-120`, `:136-158`
- Modify: `src-tauri/src/runtime/models.rs:97-117` (`delete`), `:377` (`is_model_id`)
- Test: `src-tauri/tests/models_download.rs`
- Modify: `src-tauri/src/runtime/supervisor.rs` (`Deps` `:230-250`, `delete_model` `:711-728`, `AppDeps` `:1430-1447`, `FakeDeps` `:2101-2126`)
- Test: `src-tauri/src/runtime/supervisor.rs` (`mod tests`, after `model_delete_refuses_while_in_use` at `:2494`)

**Interfaces:**
- Produces: `pub fn is_model_id(id: &str) -> bool` in `runtime::models`. `model_disk_usage` lists only names that pass it. The IPC shapes don't change: `ModelFile` is `{ modelId, bytes, complete }`, and a model with both files gives two entries, complete first (`disk.rs:83`). `model_delete` takes any valid ID, in the catalogue or not. `ModelStore::delete` removes only the model's own files. `Deps` gains `fn clear_engine_cache(&self) -> io::Result<u64>` (`AppDeps`: `rpc_cache::remove_engine_files` on `<data_dir>/rpc-cache`); the fake's `Record` gains `engine_clears: usize`, and the fake has a switch that makes the call fail.

- [ ] **Step 1: Write the tests**

In `disk.rs`, in `model_file_names`:

```rust
assert_eq!(parse_model_file("My Model.gguf"), None); // delete would refuse this name
assert_eq!(parse_model_file("x.gguf"), None);        // too short to be an ID
```

and in `lists_model_files`, rename the files to `aa.gguf`, `bb.gguf.part`, `cc.gguf` (the dir), add `My Model.gguf`, and expect only `aa` and `bb`.

In `tests/models_download.rs`:

```rust
#[tokio::test]
async fn ensure_with_the_file_on_disk_makes_no_request() {
    let server = wiremock_server(true).await;
    let d = dirs();
    std::fs::write(d.gguf(), b"gguf").unwrap();
    let m = test_model(&format!("{}/model.gguf", server.uri()), &sha_hex(&body()));
    let path = d.store(plenty).ensure(&m, CancellationToken::new(), |_, _| {}).await.unwrap();
    assert_eq!(path, d.gguf());
    assert!(requests(&server).await.is_empty());
}

// Rewrites `delete_removes_file_part_meta_and_rpc_cache` (`:387`), same setup:
#[test]
fn delete_removes_file_part_meta_and_leaves_the_rpc_cache() {
    assert_eq!(store.delete("test-model").unwrap(), 123); // 100 + 20 + 3: no cache bytes
    assert!(!d.gguf().exists() && !d.part().exists() && !d.meta().exists());
    assert!(rpc_cache.join("nested").exists());
    assert!(rpc.join("0123456789abcdef").exists());
    assert!(rpc.join("fedcba9876543210").exists());
    assert!(other.exists());
    assert_eq!(store.delete("test-model").unwrap(), 0); // missing files are not errors
}
```

In `supervisor.rs`, with the fixture's helpers:

```rust
#[tokio::test]
async fn a_new_loom_reuses_the_model_the_last_one_left() {
    // fixture(&[QWEN]); sync [LOOM_A on QWEN]; sync []; sync [LOOM_B on QWEN]; settle
    assert_eq!(f.sup.status().looms[0].state, LoomState::Serving);
    assert!(file_exists(&f.models, QWEN));
    let r = record(&f.record);
    assert!(r.downloads.is_empty());
    assert!(r.deletes.is_empty());
}

#[tokio::test]
async fn a_deleted_model_downloads_again_for_the_next_loom() {
    // fixture(&[QWEN]); delete_model(QWEN); sync [LOOM_A on QWEN]; settle
    assert_eq!(states(&f.sup), [(LoomState::Downloading, None)]);
    assert_eq!(record(&f.record).downloads, [QWEN]);
}

#[tokio::test]
async fn deleting_a_partial_after_leaving_mid_download() {
    // fixture(&[]); sync [LOOM_A on QWEN]; settle; sync []; delete_model(QWEN) succeeds
    assert_eq!(record(&f.record).deletes, [QWEN]);
    // sync [LOOM_A on QWEN]; settle
    assert_eq!(record(&f.record).downloads, [QWEN, QWEN]);
}

#[tokio::test]
async fn deleting_a_model_clears_the_engine_cache_when_no_split_loom_is_synced() {
    // fixture(&[QWEN]); delete_model(QWEN) succeeds
    assert_eq!(record(&f.record).engine_clears, 1);
}

#[tokio::test]
async fn deleting_a_model_keeps_the_engine_cache_while_a_split_loom_is_synced() {
    // fixture(&[QWEN, "old-model-7b"]); sync [LOOM_A, lan split, on QWEN]; delete_model("old-model-7b") succeeds
    assert_eq!(record(&f.record).deletes, ["old-model-7b"]);
    assert_eq!(record(&f.record).engine_clears, 0);
}

#[tokio::test]
async fn a_model_delete_succeeds_when_the_cache_cant_be_cleared() {
    // fixture(&[QWEN]) with clear_engine_cache failing; delete_model(QWEN) is Ok
    assert_eq!(record(&f.record).deletes, [QWEN]);
}

#[tokio::test]
async fn model_delete_takes_a_model_outside_the_catalogue() {
    // fixture(&["old-model-7b"]); delete_model("old-model-7b") succeeds
    assert_eq!(record(&f.record).deletes, ["old-model-7b"]);
    assert!(!file_exists(&f.models, "old-model-7b"));
}
```

- [ ] **Step 2: Run them**

Run: `cargo test --manifest-path src-tauri/Cargo.toml -- model_file_names lists_model_files delete_removes_file ensure_with_the_file a_new_loom a_deleted_model deleting_a_ a_model_delete_succeeds model_delete_takes`
Expected: compile error first (`engine_clears`); with the fake's field and a no-op `clear_engine_cache` added, FAIL `model_file_names`, `lists_model_files`, `delete_removes_file_part_meta_and_leaves_the_rpc_cache`, `deleting_a_model_clears_the_engine_cache_when_no_split_loom_is_synced`. The others PASS: they pin what the core already does.

- [ ] **Step 3: Implement**

Make `is_model_id` `pub`. In `parse_model_file`, replace `!model_id.is_empty()` with `is_model_id(model_id)`. `ModelStore::delete` stops calling `rpc_cache::remove_engine_files`; adjust its doc comment at `models.rs:97-100`. In `Supervisor::delete_model`, after the files go: unless `lock(&self.desired)` holds a loom with `layout == Layout::Split` (lan looms are split too), call `self.deps.clear_engine_cache()`; a failure logs `log::warn!("rpc cache: {e}")` and the delete still returns `Ok(())`.

- [ ] **Step 4: Run the whole suite**

Run: `cargo test --manifest-path src-tauri/Cargo.toml`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/machine/disk.rs src-tauri/src/runtime/models.rs src-tauri/src/runtime/supervisor.rs src-tauri/tests/models_download.rs
git commit -m "List only deletable model files and keep a running split loom's cache"
```

### Task 2: The design source and the spec

**Files:**
- Modify: `docs/design/shareloom-app-looms.html`: `:709-710` (CSS), `:832` (`DATA.machine`), `:1458-1460` (join check download fact), `:1574-1579` (join check result), `:2187` (Create model option), `:2365-2373` (the section and `mount`), `:2494-2509` (`diskHtml`)
- Modify: `docs/superpowers/specs/2026-10-30-looms-design.md:77-78,110,311`
- Modify: `docs/superpowers/specs/2026-10-31-internet-split-design.md:104`

**Interfaces:**
- Produces, for Tasks 4 and 6, the copy, verbatim:

| Where | Copy |
|---|---|
| Section title; its hint | `Downloaded models`; `They stay on this machine until you delete them.` |
| Column heads | `Model`, `Used by`, `On disk`, and `Actions` (screen readers only) |
| Note under the name | `Downloading`, `Download paused`, `Partial download`; a whole file outside the catalogue: `Not in this version of Shareloom` |
| Used by | Loom names (links), comma-separated, each followed where it applies by ` (not on this machine)` or ` (closed)`; none: `No loom` |
| Size | `12.1 GB`; unfinished: `3.1 of 12.1 GB` |
| Row button; its reason when disabled | `Delete` (screen readers: `Delete <name>`); `In use by <names>` |
| Confirm, whole model | `Delete <name>? A loom that needs it downloads <sizeGB> GB again.` |
| Confirm, partial | `Delete this partial download of <name>? A loom that needs it starts over.` |
| Confirm, outside the catalogue | `Delete <name>? This version of Shareloom can’t download it again.` |
| Confirm buttons | `Keep`; `Delete model` (partial: `Delete download`) |
| Empty | `No models downloaded yet.` |
| Footer | `Total`, `<free> GB free`, `<used> GB` |
| Announced | `Deleted <name>` |
| Refused; failed | `Still in use by a loom. Try again in a moment.`; `Couldn’t delete <name>. Try again.` |
| Join check fact when here | `Already here`; hint `<name> is already on this machine, so joining doesn’t download it again.` |
| Join check result when here | `Uses the copy already on this machine.` |
| Create model option when here | `<family> · <size> GB · On this machine` |

- CSS, also ported in Task 6, after the `.disk` rules:

```css
.disk th small { display: block; font-size: 11.5px; font-weight: 400; color: var(--ink-3); }
.disk td.disk__action { text-align: right; white-space: nowrap; }
.disk__action .hint { margin-right: 10px; }
.disk__confirm > td { border-top: 0; padding-top: 0; }
```

- [ ] **Step 1: Add the mock data**

In `DATA.machine`, illustrative, on models no `you` loom uses:

```js
modelFiles: [
  { model: 'qwen-3-14b', gb: 9 },                       // whole, no loom of yours uses it
  { model: 'llama-4-scout', gb: 41.2, partial: true },  // left mid-download
  { id: 'qwen-2.5-7b', gb: 4.4 },                       // no longer in the catalogue
],
```

- [ ] **Step 2: Replace `diskHtml` with `modelFilesHtml`**

One row per model of `myLooms()` (always the whole `downloadGB`, or `x of y GB` with `Downloading` while `me.status === 'downloading'`; this corrects the mock's "shares": the spec says every member holds the whole file), then the `modelFiles`. A `myLooms()` row is in use by those looms; a `modelFiles` row has `No loom` and Delete. The section head becomes `Downloaded models` with its hint, and the section gets `id="model-files"`. Keep `.table-wrap` and `table.disk`. The confirm is a second row, `<tr class="disk__confirm"><td colspan="4"><div class="confirm">…`, as in Close loom (`:1895-1900`, `:1925-1928`). Select rows by a `data-` attribute: model IDs contain dots. Confirming removes the entry from `DATA.machine.modelFiles`, re-renders the section and announces.

- [ ] **Step 3: Port the reuse copy into the mock**

A helper `modelHere(id)` (a whole file in `modelFiles` or a `myLooms()` loom on it) drives the join check's download fact and result, and the Create option's meta. `Translators’ Guild` (`qwen-3-14b`) is the example.

- [ ] **Step 4: Check it by eye**

Open `docs/design/shareloom-app-looms.html#machine` in a browser.
Expected: the Gemma 3 12B row reads `In use by Long Context Lab, Gemma for Classrooms` with Delete disabled; `Qwen 3 14B` confirms, deletes and leaves the total lower; Llama 4 Scout says `Partial download`, `41.2 of 108 GB`; `qwen-2.5-7b` says `Not in this version of Shareloom`. From Discover, Join on Translators’ Guild shows `Already here` in the join check (the mock's routes take no loom ID: `#join-check` alone opens its default loom). `#create` shows `On this machine` on Qwen 3 14B.

- [ ] **Step 5: Update the specs**

Looms design spec:
- `:77`: `**Disk** (free disk ≥ model sizeGB, …)` becomes `**Disk** (free disk plus what's already here of the model ≥ model sizeGB, …)`.
- `:78`: `free disk ≥ sizeGB + min(…)` becomes `free disk plus what's already here of the model ≥ sizeGB + min(…)`.
- `:110`: drop `Disk used by model files.` and add this bullet after the line:

> - **Downloaded models** **[call]**: one row per model on this machine: name, size on disk, which of this person's looms use it, with total used and free disk. Model files stay until the person deletes them here: leaving, being removed or a loom closing deletes nothing, and a loom whose model is already here starts without a download. Delete asks first and is disabled ("In use by …") while a loom synced on this machine uses the model, paused or not. A `.part` no synced loom uses and a file outside the catalogue can be deleted the same way; a `.part` a synced loom uses can't.

- `:311`: after `refused while a synced loom uses the model (Plan 3).` add `Only Downloaded models calls it. model_disk_usage lists the names that pass the model ID rule.`

Split spec `:104`: `free disk ≥` becomes `free disk plus what's already here of the model ≥`.

- [ ] **Step 6: Commit**

```bash
git add docs/design/shareloom-app-looms.html docs/superpowers/specs/2026-10-30-looms-design.md docs/superpowers/specs/2026-10-31-internet-split-design.md
git commit -m "Design the Downloaded models list and models that outlive looms"
```

### Task 3: Remove the auto-delete

**Files:**
- Delete: `src/runtime/modelCleanup.ts`, `src/runtime/modelCleanup.test.ts`
- Modify: `src/runtime/hooks.ts:2,6,8,11,13,152-241`, `src/views/common/background.ts:12,280`
- Modify: `src/runtime/hooks.test.tsx:14-15,20-23`, `useModelCleanup()` in `Hooks`, tests `:188-241`
- Modify: `src/views/loom/LoomView.tsx:218`, `src/views/loom/loom.test.tsx:372,397`
- Test: `src/views/common/background.test.tsx`

**Interfaces:**
- Produces: nothing deletes a model file but a call to `modelDelete` from `LoomsContext` (Task 5).

- [ ] **Step 1: Write the failing test**

In `background.test.tsx`, with temporary mocks so today's hook sees a server-confirmed leave:

```ts
vi.mock('firebase/firestore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('firebase/firestore')>()),
  doc: vi.fn(), getDocFromServer: vi.fn(async () => ({ exists: () => false })),
}))
vi.mock('../../data/context', () => ({ dataContext: () => ({ db: {} }) }))

it('a loom leaving my looms deletes no model', async () => {
  const { rerender } = render(tree({ mine: [my(internetPublic)] }))
  rerender(tree({ mine: [] }))
  await settle()
  await act(async () => { vi.advanceTimersByTime(10_000) })
  expect(argsOf('model_delete')).toEqual([])
})
```

- [ ] **Step 2: Run it**

Run: `npx vitest run --project unit src/views/common/background.test.tsx -t "deletes no model"`
Expected: FAIL, `model_delete` called with `{ modelId: 'qwen3-8b-q4km' }`.

- [ ] **Step 3: Remove the hook**

Delete both `modelCleanup` files, `useModelCleanup` with `PendingDelete`, `DELETE_TRIES`, `DELETE_RETRY_MS` and `flushDeletes` from `hooks.ts`, the imports only they used, and the clause in the header comment. Drop the call and import in `background.ts`. In `hooks.test.tsx` drop the import, the `./modelCleanup` mock, the `useModelCleanup()` call and the four tests at `:188-241`. Drop Step 1's two mocks from `background.test.tsx`; the test stays.

- [ ] **Step 4: Tell the person at the leave**

`LoomView.tsx:218` becomes `Your machine stops serving {loom.name}. Its model stays on this machine.`, with `loom.test.tsx:372,397` following. The mock has no leave control, so nothing goes there.

- [ ] **Step 5: Verify**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.
Run: `grep -rnE "useModelCleanup|confirmLeft|modelsToDelete|getDocFromServer" src`
Expected: no output.

- [ ] **Step 6: Commit**

```bash
git add -A src/runtime src/views/common/background.ts src/views/common/background.test.tsx src/views/loom/LoomView.tsx src/views/loom/loom.test.tsx
git commit -m "Keep a loom's model file when the loom goes away"
```

### Task 4: Disk checks and copy for a model already here

**Files:**
- Create: `src/checks/disk.ts`, `src/checks/disk.test.ts`
- Modify: `src/checks/evaluate.ts:16` (the comment), `src/checks/evaluate.test.ts` (after `:179`)
- Modify: `src/views/discover/Discover.tsx:19,75-77`, `src/views/create/Create.tsx:52,140,218`, `src/views/join-check/useCheckRun.ts:57,129-130`, `src/views/join-check/JoinCheck.tsx:45,174-188,317`
- Test: `src/views/discover/discover.test.tsx`, `src/views/create/create.test.tsx`, `src/views/join-check/join-check.test.tsx`

**Interfaces:**
- Consumes: Task 2's copy.
- Produces, in `src/checks/disk.ts`:

```ts
export const bytesToGB = (bytes: number): number   // bytes / 1e9: the catalogue's GB
export function modelIsHere(files: Pick<ModelFile, 'modelId' | 'complete'>[], modelId: string): boolean
// A complete file counts as the model's whole sizeGB (only a sha256 match names it .gguf);
// else the part's bytesToGB, at most sizeGB; else 0.
export function modelOnDiskGB(files: Pick<ModelFile, 'modelId' | 'bytes' | 'complete'>[], model: Pick<CatalogueModel, 'id' | 'sizeGB'>): number
```

- [ ] **Step 1: Write the failing tests**

`disk.test.ts`:

```ts
const gptOss = { id: 'gpt-oss-20b-mxfp4', sizeGB: 12.1 }
const file = (bytes: number, complete: boolean) => ({ modelId: gptOss.id, bytes, complete })

it('a complete file counts as the whole model', () => expect(modelOnDiskGB([file(12_109_566_624, true)], gptOss)).toBe(12.1))
it('the complete file wins over a part', () => expect(modelOnDiskGB([file(12_109_566_624, true), file(5e8, false)], gptOss)).toBe(12.1))
it('a part counts what it holds', () => expect(modelOnDiskGB([file(3.1e9, false)], gptOss)).toBeCloseTo(3.1))
it('a part never counts more than the model', () => expect(modelOnDiskGB([file(13e9, false)], gptOss)).toBe(12.1))
it('nothing here is 0', () => expect(modelOnDiskGB([{ modelId: 'other', bytes: 9e9, complete: true }], gptOss)).toBe(0))
it('modelIsHere needs the complete file', () => {
  expect(modelIsHere([file(1, true)], gptOss.id)).toBe(true)
  expect(modelIsHere([file(1, false)], gptOss.id)).toBe(false)
})
```

`evaluate.test.ts`:

```ts
const gpt = { memoryGB: 13.6, sizeGB: 12.1 }
it('a model already here needs no room for itself', () => {
  expect(row(internet({ ...apple36, freeDiskGB: 0.1 }, { model: gpt, modelOnDiskGB: 12.1 }), 'disk')).toMatchObject({
    value: '0.1 GB free', detail: '12.1 GB already here', minimum: '12.1 GB', status: 'pass', gap: null,
  })
})
it('a split with the model here still needs room for the cache', () => {
  expect(row(split({ ...apple36, freeDiskGB: 12.1 }, { model: gpt, modelOnDiskGB: 12.1 }), 'disk').status).toBe('pass')
  expect(row(split({ ...apple36, freeDiskGB: 11 }, { model: gpt, modelOnDiskGB: 12.1 }), 'disk')).toMatchObject({ status: 'fail', gap: '1.1 GB short' })
})
```

The callers, each with `const HERE = { modelId: 'qwen3-8b-q4km', bytes: 5_027_783_488, complete: true }` (4.68 in GiB, so 0.1 free fails today):

```ts
// discover.test.tsx
publish([internetPublic])
renderView(<Discover />, { machine: { snapshot: { ...apple36, freeDiskGB: 0.1 } }, looms: { diskUsage: [HERE] } })
expect(within(card('Translators’ Guild')).getByText('You qualify')).toBeInTheDocument()

// create.test.tsx: 'creates on a model already here with almost no free disk'
const { user } = renderView(<Create />, { machine: { snapshot: { ...apple36, freeDiskGB: 0.1 } }, looms: { diskUsage: [HERE] } })
const option = screen.getByRole('radio', { name: /Qwen3 8B/ })
expect(option.closest('label')).toHaveTextContent('Qwen3 · 5 GB · On this machine')
await user.click(option)
await user.type(nameInput(), 'Night Owls')
await user.click(createButton())
expect(createLoom).toHaveBeenCalledOnce()

// join-check.test.tsx: 'a model already here: no download promised, Disk passes'
mockCommands({ model_disk_usage: () => [HERE] })
setup({ machine: { reprobe: vi.fn(async () => ({ ...sampleProbe, freeDiskGB: 0.1 })) }, looms: { diskUsage: [HERE] } })
expect(await heading('All 9 checks passed')).toBeInTheDocument()
expect(screen.getByText('Uses the copy already on this machine.')).toBeInTheDocument()
expect(screen.queryByText(/Downloads about/)).toBeNull()
expect(screen.getByText('Already here')).toBeInTheDocument()
expect(screen.getByRole('button', { name: 'About the download' })).toHaveAccessibleDescription(
  'Qwen3 8B is already on this machine, so joining doesn’t download it again.',
)
expect(yours('Disk')).toHaveTextContent('5 GB already here')
```

The existing `Downloads about 5 GB once approved.` test (`join-check.test.tsx:152`) stays.

- [ ] **Step 2: Run them**

Run: `npx vitest run --project unit src/checks src/views/discover src/views/create src/views/join-check`
Expected: FAIL: `disk.test.ts` can't resolve `./disk`; Discover says `Below minimum: disk`; Create says `below these minimums: disk`; the join check says `Short on 1 of 9`. The two new `evaluate.test.ts` tests PASS: `evaluate.ts` is right once it gets the right number.

- [ ] **Step 3: Implement `src/checks/disk.ts`**

Type-only imports of `ModelFile` and `CatalogueModel`, so `src/checks` stays free of IPC at runtime. Update the comment at `evaluate.ts:16` to name `modelOnDiskGB`.

- [ ] **Step 4: Use it in the three callers**

Pass `modelOnDiskGB(files, model)` as the input, and remove each file's `GIB`. In `useCheckRun` replace `modelId` in the effect's deps with `model`. In `JoinCheckFor` compute `modelHere` from `looms.diskUsage` with `modelIsHere` and pass it to `Summary` and `Result`. `Create.tsx:218` adds ` · On this machine` when `modelIsHere(diskUsage, m.id)`. Copy from Task 2.

- [ ] **Step 5: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src/checks src/views/discover src/views/create src/views/join-check
git commit -m "Count a model already on this machine as needing no download"
```

### Task 5: The data for the list

**Files:**
- Create: `src/views/machine/modelRows.ts`, `src/views/machine/modelRows.test.ts`
- Modify: `src/views/common/LoomsContext.tsx:12-23,48,80-111,143-146`, `src/views/common/LoomsContext.test.tsx`
- Modify the `LoomsState` builders: `src/views/common/test-utils.tsx:49-55`, `src/views/common/background.test.tsx:59-63`, `src/runtime/hooks.test.tsx` (`loomsState`), `src/views/loom/loom.test.tsx:57`

**Interfaces:**
- Consumes: `bytesToGB` (Task 4).
- Produces:

```ts
// LoomsState gains (stable across renders)
refreshDisk(): void                           // reads model_disk_usage again
deleteModel(modelId: string): Promise<void>   // model_delete; reloads diskUsage whatever the answer;
                                              // on success forgets progress[modelId]; rejects with the IpcError

// src/views/machine/modelRows.ts
export interface RowLoom { id: string; name: string; note: 'closed' | 'not on this machine' | null }
export type RowState = 'ready' | 'downloading' | 'paused' | 'partial'
export interface ModelRow {
  modelId: string; name: string; inCatalogue: boolean
  bytes: number; sizeText: string; state: RowState
  looms: RowLoom[]      // this person's looms on the model
  inUseBy: string[]     // the names of those synced on this machine (`runtime !== null`)
}
export function modelRows(a: Pick<LoomsState, 'diskUsage' | 'progress' | 'mine'>): ModelRow[]
```

The rules `modelRows` follows:
- The IDs are those with a file, plus those with progress below its total and a loom of `mine` on that ID with `runtime !== null`. So `engine:cuda`, old progress and a finished download without a file make no row.
- Complete when any file is complete. Running when not complete, a synced loom exists and progress is below total.
- `bytes`: the progress bytes while running, else the sum of the files.
- `state`: complete `ready`; else with a synced loom `downloading` when running or any synced loom's `runtime.state === 'downloading'`, otherwise `paused`; with none `partial`.
- `sizeText`: complete `<GB> GB`; else in the catalogue `<min(sizeGB, GB)> of <sizeGB> GB`; else `<GB> GB`, through `gbText` and `bytesToGB`.
- `note`: `closed` when `loom.status === 'closed'`; else `not on this machine` when `runtime === null`; else null.
- Sorted by `name` with `localeCompare`.

- [ ] **Step 1: Write the failing tests**

`LoomsContext.test.tsx`:

```ts
it('deleteModel deletes, reloads the model files and forgets the model’s progress', async () => {
  let disk: ModelFile[] = [{ modelId: 'qwen3-8b-q4km', bytes: 200, complete: false }]
  const { calls } = mockCommands({ model_disk_usage: () => disk, model_delete: () => { disk = [] } })
  render(tree())
  await waitFor(() => expect(looms.diskUsage).toEqual(disk))
  await act(() => emitMockEvent('model://progress', { modelId: 'qwen3-8b-q4km', bytes: 200, total: 1000 }))
  await act(() => looms.deleteModel('qwen3-8b-q4km'))
  expect(calls.filter((c) => c.cmd === 'model_delete').map((c) => c.args)).toEqual([{ modelId: 'qwen3-8b-q4km' }])
  await waitFor(() => expect(looms.diskUsage).toEqual([]))
  expect(looms.progress).toEqual({})
})
it('a refused deleteModel rejects with the core’s error and still reloads', async () => {
  const { calls } = mockCommands({ model_delete: () => Promise.reject({ code: 'model/in-use', message: 'In use by a loom' }) })
  render(tree())
  await waitFor(() => expect(count(calls, 'model_disk_usage')).toBe(1))
  await expect(looms.deleteModel('qwen3-8b-q4km')).rejects.toEqual({ code: 'model/in-use', message: 'In use by a loom' })
  await waitFor(() => expect(count(calls, 'model_disk_usage')).toBe(2))
})
it('refreshDisk reads the model files again', async () => {
  // after the first read: act(() => looms.refreshDisk()); count(calls, 'model_disk_usage') reaches 2
})
```

`modelRows.test.ts`, with `const GB = 1e9`, `file(id, gb, complete = true)`, `my(loom, { runtime })` as in `machine.test.tsx:37`, `run(loomId, state = 'serving')` for a `runtime`, `SMALL = models[0]` (Qwen3 8B, 5), `LARGE = models[1]` (Qwen3 32B, 34.8):

```ts
it('one row per model, with its looms and the GB the catalogue shows', () => {
  expect(modelRows({
    diskUsage: [file(SMALL.id, 5.03)], progress: {},
    mine: [my(internetPublic, { runtime: run(internetPublic.id) }), my(privateLoom)],
  })).toEqual([{
    modelId: SMALL.id, name: 'Qwen3 8B', inCatalogue: true, bytes: 5.03 * GB, sizeText: '5 GB', state: 'ready',
    looms: [
      { id: internetPublic.id, name: 'Translators’ Guild', note: null },
      { id: privateLoom.id, name: 'Saturday Robotics Club', note: 'not on this machine' },
    ],
    inUseBy: ['Translators’ Guild'],
  }])
})
it('looms not synced here are named but don’t hold the file', () => {
  const closed = { ...internetPublic, status: 'closed' as const }
  const [r] = modelRows({ diskUsage: [file(SMALL.id, 5)], progress: {}, mine: [my(closed), my(privateLoom)] })
  expect(r.looms.map((l) => l.note)).toEqual(['closed', 'not on this machine'])
  expect(r.inUseBy).toEqual([])
})
it('a .gguf and a .part of one model are one row', () => {
  expect(modelRows({ diskUsage: [file(SMALL.id, 5), file(SMALL.id, 1, false)], progress: {}, mine: [] }))
    .toMatchObject([{ bytes: 6 * GB, state: 'ready' }])
})
it('a part no synced loom uses is partial', () => {
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress: {}, mine: [] }))
    .toMatchObject([{ state: 'partial', sizeText: '3.1 of 34.8 GB', inUseBy: [] }])
})
it('old progress of a model no loom here uses is ignored', () => {
  const progress = { [LARGE.id]: { bytes: 17.4 * GB, total: 34.8 * GB } }
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress, mine: [] })).toMatchObject([{ sizeText: '3.1 of 34.8 GB' }])
  expect(modelRows({ diskUsage: [], progress, mine: [] })).toEqual([])
})
it('a running download shows its progress, with or without a file yet', () => {
  const progress = { [LARGE.id]: { bytes: 17.4 * GB, total: 34.8 * GB } }
  const mine = [my(lanPublic, { runtime: run(lanPublic.id, 'downloading') })]
  const expected = [{ state: 'downloading', sizeText: '17.4 of 34.8 GB', bytes: 17.4 * GB, inUseBy: ['Kreuzberg Flatshare'] }]
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress, mine })).toMatchObject(expected)
  expect(modelRows({ diskUsage: [], progress, mine })).toMatchObject(expected)
})
it('a worker serving while its copy downloads is downloading', () => {
  // runtime 'serving', a part, progress below total: state 'downloading'
})
it('a part held by a paused loom with no progress is paused', () => {
  const mine = [my(lanPublic, { runtime: run(lanPublic.id, 'paused') })]
  expect(modelRows({ diskUsage: [file(LARGE.id, 3.1, false)], progress: {}, mine })).toMatchObject([{ state: 'paused', sizeText: '3.1 of 34.8 GB' }])
})
it('a file outside the catalogue goes under its ID', () => {
  expect(modelRows({ diskUsage: [file('old-model-7b', 4.4)], progress: {}, mine: [] }))
    .toMatchObject([{ name: 'old-model-7b', inCatalogue: false, sizeText: '4.4 GB', state: 'ready', looms: [] }])
})
it('the CUDA pack and a finished download make no row', () => {
  const done = { bytes: 5 * GB, total: 5 * GB }
  const mine = [my(internetPublic, { runtime: run(internetPublic.id) })]
  expect(modelRows({ diskUsage: [], progress: { 'engine:cuda': { bytes: 1, total: 2 }, [SMALL.id]: done }, mine })).toEqual([])
})
```

- [ ] **Step 2: Run them**

Run: `npx vitest run --project unit src/views/machine/modelRows.test.ts src/views/common/LoomsContext.test.tsx`
Expected: FAIL: `./modelRows` doesn't resolve; `looms.deleteModel` isn't a function.

- [ ] **Step 3: Implement**

`modelRows.ts` per the rules above. In `Looms`, lift `loadDisk` out of the effect to a `useCallback` guarded by a ref in place of the `live` local, and add `refreshDisk` and `deleteModel` to the memoised value. Add both to the `LoomsState` builders: `vi.fn()` and `vi.fn(async () => {})` in `test-utils.tsx`, plain no-ops elsewhere.

- [ ] **Step 4: Run the tests**

Run: `npm test && npm run typecheck`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/views/machine/modelRows.ts src/views/machine/modelRows.test.ts src/views/common src/runtime/hooks.test.tsx src/views/loom/loom.test.tsx
git commit -m "Add deleteModel to the looms context and build the model rows"
```

### Task 6: The Downloaded models section

**Files:**
- Create: `src/views/machine/ModelFiles.tsx`, `src/views/machine/ModelFiles.test.tsx`
- Modify: `src/views/machine/MachineView.tsx:14-15,124-183,228` (and the header comment `:1-2`)
- Modify: `src/views/machine/machine.test.tsx:340-385` (`:340-367` goes, replaced by the new tests here and in Task 5; `:369-385` moves to `ModelFiles.test.tsx`; drop `rowOf` and `GIB`)
- Modify: `src/styles/views.css:324-325`

**Interfaces:**
- Consumes: `modelRows`, `ModelRow`, `LoomsState.refreshDisk` and `deleteModel` (Task 5); `bytesToGB` (Task 4); Task 2's copy and CSS; `useMachine().reprobe`; `announce`; `href.loom`; `isIpcError`.
- Produces: `export function ModelFiles({ freeDiskGB }: { freeDiskGB: number })`, rendered at `MachineView.tsx:228` in place of `Disk`.

Behaviour the tests don't fully determine:
- Markup: `.section`, `.section-head` with `<h2 tabIndex={-1}>` and `<span className="hint">`, `.table-wrap`, `table.disk`. The row head is `<th scope="row">` with the note in `<small>`; `td.size.num` holds the size; `td.disk__action` holds the reason span and the `btn btn--glass btn--xs btn--danger` button. The confirm is the `.disk__confirm` row following, `Keep` as `btn--glass btn--xs` and the delete as `btn--dark btn--xs`, the same pattern as `Settings.tsx:207-225`.
- A disabled button points at its reason with `aria-describedby`; the reason is visible text, since a disabled button takes no focus and no tooltip.
- The empty state is a `td.empty` with `colSpan={4}` in the same table, so the footer stays.
- One delete at a time: a ref guards, and `busy` disables every row's button.
- A confirm renders only while its row exists and `inUseBy` is empty.
- The GPU engine row and its `CUDA_PACK` and `downloading` helpers move here unchanged: shown while it downloads, left out of the total.
- `refreshDisk` runs from one effect, keyed on the sorted IDs of the looms with `runtime !== null`, which covers mount and any loom syncing or leaving.

- [ ] **Step 1: Write the failing tests**

With `vi.mock('../common/announce', …)`, `GB`, `file`, `my`, `run` as in Task 5, and `const row = (name: string) => screen.getByRole('rowheader', { name: new RegExp(`^${name}`) }).closest('tr') as HTMLTableRowElement`:

```ts
it('lists each model with its looms and size, and totals them', () => {
  renderView(<ModelFiles freeDiskGB={412} />, { looms: {
    mine: [my(internetPublic, { runtime: run(internetPublic.id) }), my(privateLoom)],
    diskUsage: [file(SMALL.id, 5), file('old-model-7b', 4.4)],
  } })
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' })).toBeInTheDocument()
  expect(screen.getByText('They stay on this machine until you delete them.')).toHaveClass('hint')
  const table = screen.getByRole('table')
  expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Model', 'Used by', 'On disk', 'Actions'])
  expect(row('Qwen3 8B').cells[1]).toHaveTextContent('Translators’ Guild, Saturday Robotics Club (not on this machine)')
  expect(within(row('Qwen3 8B')).getByRole('link', { name: 'Translators’ Guild' })).toHaveAttribute('href', `#loom/${internetPublic.id}`)
  expect(row('Qwen3 8B').cells[2]).toHaveTextContent('5 GB')
  expect(row('old-model-7b')).toHaveTextContent('Not in this version of Shareloom')
  expect(row('old-model-7b').cells[1]).toHaveTextContent('No loom')
  expect([...(table.querySelector('tfoot tr') as HTMLTableRowElement).cells].map((c) => c.textContent)).toEqual(['Total', '412 GB free', '9.4 GB', ''])
})

it('says so when there is nothing, and keeps the footer', () => {
  renderView(<ModelFiles freeDiskGB={412} />)
  expect(screen.getByText('No models downloaded yet.')).toHaveClass('empty')
  expect(screen.getByRole('table').querySelector('tfoot tr')).toHaveTextContent('412 GB free')
})

it('a model in use can’t be deleted, and says why', () => {
  renderView(<ModelFiles freeDiskGB={412} />, { looms: {
    mine: [my(internetPublic, { runtime: run(internetPublic.id, 'paused') })], diskUsage: [file(SMALL.id, 5)],
  } })
  const button = screen.getByRole('button', { name: 'Delete Qwen3 8B' })
  expect(button).toBeDisabled()
  expect(button).toHaveAccessibleDescription('In use by Translators’ Guild')
  expect(screen.getByText('In use by Translators’ Guild')).toBeInTheDocument()
})

it('a loom on another machine or a closed one doesn’t block Delete', () => {
  // mine: [my({ ...internetPublic, status: 'closed' }), my(privateLoom)], both runtime null
  // button enabled; cells[1] 'Translators’ Guild (closed), Saturday Robotics Club (not on this machine)'
})

it('Delete asks first, and Keep goes back', async () => {
  const deleteModel = vi.fn(async () => {})
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { looms: { diskUsage: [file(SMALL.id, 5)], deleteModel } })
  const button = screen.getByRole('button', { name: 'Delete Qwen3 8B' })
  await user.click(button)
  expect(button).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('Delete Qwen3 8B? A loom that needs it downloads 5 GB again.').closest('.confirm')).toBeInTheDocument()
  expect(deleteModel).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Keep' }))
  expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull()
  expect(button).toHaveFocus()
})

it('Delete model deletes once on a double click, announces, re-probes and moves the focus', async () => {
  const deleteModel = vi.fn(async () => {})
  const reprobe = vi.fn(async () => sampleProbe)
  const { user } = renderView(<ModelFiles freeDiskGB={412} />, { machine: { reprobe }, looms: { diskUsage: [file(SMALL.id, 5)], deleteModel } })
  await user.click(screen.getByRole('button', { name: 'Delete Qwen3 8B' }))
  await user.dblClick(screen.getByRole('button', { name: 'Delete model' }))
  await waitFor(() => expect(announce).toHaveBeenCalledWith('Deleted Qwen3 8B'))
  expect(deleteModel).toHaveBeenCalledOnce()
  expect(deleteModel).toHaveBeenCalledWith(SMALL.id)
  expect(reprobe).toHaveBeenCalled()
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' })).toHaveFocus()
})

it('a refused delete says to try again and the second try works', async () => {
  const deleteModel = vi.fn()
    .mockRejectedValueOnce({ code: 'model/in-use', message: 'In use by a loom' })
    .mockResolvedValueOnce(undefined)
  // click Delete, click Delete model
  // getByText('Still in use by a loom. Try again in a moment.') has classes hint, is-warn; announce got the same text
  // the Delete button is enabled again; click Delete, click Delete model
  // the message is gone; deleteModel called twice; announce got 'Deleted Qwen3 8B'
})

it('any other failure names the model', async () => {
  // deleteModel rejects { code: 'error', message: 'disk' }, console.warn spied
  // getByText('Couldn’t delete Qwen3 8B. Try again.') has classes hint, is-warn
})

it('an open confirm closes when the model comes into use', async () => {
  // renderView around an inner <LoomsContext> (as hooks.test.tsx:62-65), mine [] at first; open the confirm
  // rerender with mine: [my(internetPublic, { runtime: run(internetPublic.id) })]
  // queryByRole('button', { name: 'Keep' }) is null; the Delete button is disabled
})

it('a partial and a file outside the catalogue have their own question', async () => {
  // file(LARGE.id, 3.1, false): 'Partial download', '3.1 of 34.8 GB',
  //   'Delete this partial download of Qwen3 32B? A loom that needs it starts over.', button 'Delete download'
  // file('old-model-7b', 4.4): 'Delete old-model-7b? This version of Shareloom can’t download it again.'
})

it('reads the model files on mount and when a loom syncs or leaves', () => {
  // refreshDisk called once on render, once more on a rerender with another loom's runtime set,
  // not again on a rerender with the same looms and new progress
})
```

Move `shows GPU engine progress while the CUDA pack downloads` from `machine.test.tsx:369-385` with its assertions adapted: file bytes `5e9`, row heads `['Qwen3 8B', 'GPU engine']`, then `['Qwen3 8B']` once downloaded, and the engine row's cells `['GPU engine', '0.6 of 1.5 GB', '']`. The total stays `5 GB`. In `machine.test.tsx` add one test that `MachineView` renders the section:

```ts
it('shows Downloaded models with the probe’s free disk', () => {
  renderView(<MachineView />)
  expect(screen.getByRole('heading', { level: 2, name: 'Downloaded models' })).toBeInTheDocument()
  expect(screen.getByRole('table').querySelector('tfoot tr')).toHaveTextContent('412 GB free')
})
```

- [ ] **Step 2: Run them**

Run: `npx vitest run --project unit src/views/machine`
Expected: FAIL: `./ModelFiles` doesn't resolve, and no `Downloaded models` heading.

- [ ] **Step 3: Implement `ModelFiles.tsx`, swap it into `MachineView.tsx`, add the CSS to `views.css`**

A failed attempt logs with `console.warn('Deleting a model failed', e)`, as `Settings.tsx:135` does, only when the code isn't `model/in-use`. `reprobe` runs after any attempt. The total adds `bytes` of every row and goes through `bytesToGB` and `gbText`.

- [ ] **Step 4: Run the tests**

Run: `npm test && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/views/machine src/styles/views.css
git commit -m "Add the Downloaded models list to This machine"
```

### Task 7: AGENTS.md and the test scripts

**Files:**
- Modify: `AGENTS.md`
- Modify: `docs/testing/two-machine-lan.md:31,82`, `docs/testing/two-machine-internet.md:24-25`

**Interfaces:**
- Consumes: everything above. D1 is open, so the **RPC tensor cache** open item below goes in.

- [ ] **Step 1: Update AGENTS.md**

Replace the **Model files** decision with:

> - **Model files** live at `<model_dir>/<modelId>.gguf` (`<modelId>.gguf.part` while downloading), with `model_dir` = `<app_data_dir>/models`; `model_disk_usage` scans there, listing names that pass `is_model_id`, and the probe's `freeDiskGB` is measured there. They outlive looms: nothing deletes one when a loom leaves My looms, and a loom whose model is on disk starts without a download. Only This machine → Downloaded models (`ModelFiles`) deletes one, by hand; the core refuses while a synced loom uses it, paused or not. A `.part` no synced loom uses and a file outside the catalogue can be deleted there too.
> - **Model file sizes are decimal GB**, like the catalogue's `sizeGB` (`bytesToGB`, `bytes / 1e9`), against `freeDiskGB` in GiB. `modelOnDiskGB` counts a complete file as the model's whole `sizeGB`, a `.part` as the bytes it holds; the Disk check is `freeDiskGB + modelOnDiskGB >= ` the need.

Contract extension (4) becomes: `(4) model_delete { modelId } deletes a model's files (any model ID, in the catalogue or not) and rejects with model/in-use ("In use by a loom") while a synced loom uses it; only Downloaded models calls it;` (keep the repo's backticks).

In **Internet split looms**, `Split join check Disk: freeDiskGB >= sizeGB + min(sizeGB, usableModelMemoryGB)` becomes `Split join check Disk: freeDiskGB + modelOnDiskGB >= sizeGB + min(sizeGB, usableModelMemoryGB)`.

In **Internet split looms**, the worker cache pre-seed's `` `model_delete` (`remove_engine_files`) keeps the listed files `` becomes `` `model_delete` clears the engine-written files (`remove_engine_files`) only while no split loom is synced, and keeps the listed files ``.

In **Open items**, remove **Orphaned model files** and add the two below. If the owner later picks D1 option A, Task 8 replaces the first.

> - **RPC tensor cache**: the engine-written files in `<data_dir>/rpc-cache/rpc/` (a head's uploads, not in `seeded.json`) go only when a model is deleted by hand while no split loom is synced (`remove_engine_files`), which clears them for every model; `prune` never touches them, and the list's total leaves them out. Measured on an Apple M5 Mac on 2026-11-01: 5.2 GiB, all of it engine-written. Decision open: a Layer cache row with a Clear button (Task 8 of `docs/superpowers/plans/2026-11-01-keep-models.md`), or leave it.
> - **A catalogue entry moved to a new file under the same ID**: `is_ready` only looks for `<id>.gguf`, so a kept file stays in use without a download or a re-check (a `.part` of the old URL is discarded). A new file needs a new model ID.

- [ ] **Step 2: Update the scripts**

Replace `disk table (This machine → Model files on disk)` with `Downloaded models list (This machine)` at `two-machine-lan.md:31` and `two-machine-internet.md:24-25`. In `two-machine-lan.md`, replace step 13's expected result and add step 14:

```markdown
13. **Leave on B.** On B, open the loom, press Leave loom and confirm.
    - Expected: `<app data dir>/models/qwen3-8b-q4km.gguf` stays. In This machine → Downloaded models its
      row says `No loom`, and Delete is enabled.
14. **Reuse, then delete, on B.** Join the loom again; on A, approve.
    - Expected: B reaches `serving` without a download. While it serves, Delete is disabled with
      `In use by <loom>`. Leave again, press Delete, then Delete model: the file is gone, the row goes, and
      free disk grows by about 5 GB.
```

- [ ] **Step 3: Run everything**

Run: `npm test && npm run typecheck && npm run lint && cargo test --manifest-path src-tauri/Cargo.toml`
Expected: all pass.
Run: `grep -rn "modelDelete" src --include='*.ts' --include='*.tsx' | grep -v "\.test\."`
Expected: only `src/ipc/commands.ts` and `src/views/common/LoomsContext.tsx`.
Run: `grep -rniw "pool" src/views/machine docs/testing/two-machine-lan.md`
Expected: no output.

- [ ] **Step 4: Commit**

```bash
git add AGENTS.md docs/testing/two-machine-lan.md docs/testing/two-machine-internet.md
git commit -m "Record that model files outlive looms"
```

### Task 8: The Layer cache row (only if the owner picks D1 option A)

**Files:**
- Modify: `src-tauri/src/runtime/rpc_cache.rs`, `src-tauri/src/runtime/supervisor.rs` (`Deps` `:230-250`, `AppDeps` `:1430-1447`, `FakeDeps` `:2101-2126`, `Supervisor` after `delete_model` `:711-728`, `Runtime` `:1705`), `src-tauri/src/runtime/mod.rs:72-79`, `src-tauri/src/lib.rs:28`
- Modify: `src/ipc/commands.ts:35-36,78-79`, `src/ipc/mocks.ts:47-48`, `src/views/machine/ModelFiles.tsx`
- Modify: `docs/design/shareloom-app-looms.html` (first), the looms design spec, `AGENTS.md`
- Test: `src-tauri/src/runtime/rpc_cache.rs`, `src-tauri/src/runtime/supervisor.rs`, `src-tauri/tests/ipc_contract.rs:167`, `src/ipc/commands.test.ts:19-20`, `src/views/machine/ModelFiles.test.tsx`

**Interfaces:**
- Consumes: `ModelFiles` (Task 6).
- Produces:

```rust
// rpc_cache.rs. Every file under <data_dir>/rpc-cache; a missing dir is 0.
pub fn disk_usage(cache_root: &Path) -> io::Result<u64>
// Deps
fn rpc_cache_usage(&self) -> io::Result<u64>;
fn clear_rpc_cache(&self) -> BoxFuture<'_, io::Result<u64>>;   // under cache_lock: remove_engine_files, then prune with nothing kept
// Supervisor. `rpc-cache/in-use`, "In use by a loom", while a split loom is synced.
pub async fn clear_rpc_cache(&self) -> Result<(), CommandError>
```

```ts
rpc_cache_usage: { args: NoArgs; result: { bytes: number } }
rpc_cache_clear: { args: NoArgs; result: void }   // rejects `rpc-cache/in-use` while a split loom is synced
export const rpcCacheUsage = () => call('rpc_cache_usage')
export const rpcCacheClear = () => call('rpc_cache_clear')
```

Copy: row name `Layer cache`, note `Model layers kept for split looms`, Used by `No loom` or the synced split looms' names, button `Clear`, reason `In use by <names>`, confirm `Clear the layer cache? A head sends these layers again the next time this machine works for it.`, buttons `Keep` and `Clear cache`, announced `Cleared the layer cache`, refused `Still in use by a loom. Try again in a moment.`, failed `Couldn’t clear the layer cache. Try again.`. The row shows only above 0 bytes and counts in the total. `ModelStore::delete` keeps calling `remove_engine_files`, unchanged.

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn disk_usage_counts_every_file_and_a_missing_dir_is_zero() {
    // rpc-cache/rpc/<hash> 5 bytes, rpc-cache/rpc/seeded.json 2 bytes, rpc-cache/nested/x 7 bytes
    assert_eq!(disk_usage(&root).unwrap(), 14);
    assert_eq!(disk_usage(&root.join("missing")).unwrap(), 0);
}

#[tokio::test]
async fn clear_rpc_cache_refuses_while_a_split_loom_is_synced() {
    // sync [LOOM_A lan split on QWEN]
    assert_eq!(f.sup.clear_rpc_cache().await.unwrap_err().code, "rpc-cache/in-use");
    // sync [LOOM_B internet copies on QWEN]; clear succeeds
    assert_eq!(record(&f.record).cache_clears, 1); // a new counter on the fake's Record
}
```

In `ipc_contract.rs`, `rpc_cache_clear` rejects with `rpc-cache/in-use` the way `model_delete_in_use_error_code` does. In `commands.test.ts`, the two rows in the command table.

In `ModelFiles.test.tsx`, with `mockCommands({ rpc_cache_usage: () => ({ bytes: 5.5e9 }) })`: the row shows `5.5 GB` and adds to the total; at 0 bytes there is no row; `Clear` confirms, calls `rpc_cache_clear` once and reads the size again; with a synced `splitPublic` it is disabled with `In use by Night Owls Inference`; a `rpc-cache/in-use` rejection shows the refused line.

- [ ] **Step 2: Run them**

Run: `cargo test --manifest-path src-tauri/Cargo.toml -- disk_usage clear_rpc_cache && npx vitest run --project unit src/views/machine src/ipc`
Expected: FAIL: `disk_usage` and the commands don't exist.

- [ ] **Step 3: Implement**

Mock first (one row in `modelFilesHtml`, same copy), then the core, the IPC and the row. `ModelFiles` holds `cacheBytes` in local state, read with `rpcCacheUsage` in the effect that calls `refreshDisk` and again after a model delete or a clear. The looms it names are `mine` with `runtime !== null` and `isSplit(loom)`.

- [ ] **Step 4: Update the record**

Looms design spec, in the Downloaded models bullet: `A Layer cache row shows the RPC tensor cache's size and clears it while no split loom is synced here.` In AGENTS.md, drop the **RPC tensor cache** open item and add to **Model files**: `This machine → Downloaded models also has a Layer cache row (rpc_cache_usage, rpc_cache_clear), refused with rpc-cache/in-use while a split loom is synced.` Add contract extension (9) for the two commands.

- [ ] **Step 5: Run everything**

Run: `npm test && npm run typecheck && npm run lint && cargo test --manifest-path src-tauri/Cargo.toml`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add -A src src-tauri docs/design docs/superpowers/specs AGENTS.md
git commit -m "Show the layer cache in Downloaded models and let a person clear it"
```

---

## Self-review

- **Coverage.** R1: Task 3. R2: Task 1 (reuse pinned), Task 4 (disk checks, copy). R3: Tasks 5 and 6, Task 1 (listing, outside-the-catalogue delete, `.part`), Design decisions (the choices). R4: Task 2 (mock, specs), Task 7 (AGENTS.md). R5: D1, Task 7 (open item), Task 8 (option A).
- **Every Review Focus line has a named test in its owning task:** 1 and 2 in Task 6; 3 in Tasks 5 and 6; 4 in Tasks 1 and 5; 5 in Task 1.
- **Names across tasks:** `bytesToGB`, `modelIsHere`, `modelOnDiskGB` (Task 4, used in 5, 6); `refreshDisk`, `deleteModel`, `modelRows`, `ModelRow`, `RowLoom` (Task 5, used in 6); `is_model_id` (Task 1).
- **Tests that pass before the code** are called out in Task 1 Step 2 and Task 4 Step 2: they pin behaviour that already works, and the failing tests beside them drive the change.

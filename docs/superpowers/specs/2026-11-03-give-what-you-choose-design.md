# Woven-light redesign and give-what-you-choose looms: design

Date: 2026-11-03. Status: for the owner's review. Design source: canvas "Shareloom redesign", version `1793693598-f55a`
(`docs/design/woven-light/`, copied there by the plan's Task 1). Where this spec and the canvas disagree, this spec wins.

## 1. What changes

1. The whole UI moves to the canvas's woven-light design: dark hero with thread art, pale sheet over it, dark deck,
   a top bar instead of the sidebar, Geist and Doto instead of Poppins.
2. Looms lose every owner-set minimum. The creator and each joiner choose what they give before they're in.
3. The owner's approval is the only gate on a person. A loom may have every seat taken and still be short.
4. What was approved doesn't change while the person is in the loom.

## 2. Owner's rulings (2026-11-03)

- **O1** No minimum RAM or any other owner-set minimum. People choose how much to give from the start.
- **O2** Looms can be full and still lack the resources. That's OK.
- **O3** The owner kicks, or doesn't admit, people who give too little.
- **O4** No dynamic resource management for now: once in the loom, a person stays in with the approved resources.

Standing from 2026-11-01 and kept unless section 11 cuts them: the limit is summed across running looms: Mac
`min(80% RAM, GPU total)`, PC with a GPU its VRAM, no GPU 80% RAM with a warning above 60%. A person's suggestion is
`clamp(max(gap, fair), floor, room)`.

## 3. Data model

`src/data/types.ts`:

```ts
LoomDoc:        minimums?: Minimums          // legacy, never read by the new app
                givenTotalTenths?: number    // int, tenths of a GB, sum of members' givenMemoryGB; missing reads as 0
MemberDoc:      givenMemoryGB?: number       // both or neither; written once
                computePct?: number          // int 10..100; the existing duty-cycle cap
JoinRequestDoc: offer?: { memoryGB: number; computePct: number }
```

- Integer tenths on the loom because doubles drift under repeated add and subtract and the repo already compares in
  tenths. Non-members read looms but not members (rules: members are `isMember` only), so the total must live on the loom.
- Copies looms store it too (uniform rules), but no UI shows "of X" on a Copies loom.
- A split offer is `1 GB ≤ memoryGB ≤ machine.usableModelMemoryGB`. A Copies offer equals the model's `memoryGB`.
- `ModelConfig` keeps its shape. `runWhen` and `paused` are the live fields; `memoryGB` and `gpuCapPct` become a mirror
  written only to keep rollback possible (`types.rs` requires both).
- Core input: `RuntimeLoom.config.memoryGB = member.givenMemoryGB ?? config.memoryGB`, `gpuCapPct = member.computePct ?? config.gpuCapPct`;
  `peers[].givenMemoryGB = member.givenMemoryGB ?? presence.givenMemoryGB ?? null`. The Rust contract doesn't change.
- New looms also write a `minimums` stub that passes `validMinimums` so an old app reading the loom doesn't throw (it has
  no error boundary): `{cpuCores:1, gpu:'none', vramGB:null, ramGB:1, os:['macos','windows','linux'], downMbps:null, upMbps:null, latencyMs:null}`.

## 4. Rules (`firebase/firestore.rules`)

Tolerant in this release. Sketch; Task 9 compiles it on the emulator.

```
function tenthsOf(gb) { return math.round(gb * 10.0); }
function totalOf(l) { return l.get('givenTotalTenths', 0); }
function givenOf(m) { return tenthsOf(m.get('givenMemoryGB', 0)); }
function validGiven(gb, pct, l, usable) {
  return pct is int && pct >= 10 && pct <= 100 && gb is number
    && (layoutOf(l) == 'split' ? (gb >= 1 && gb <= usable) : gb == catalogueMemoryGB()[l.modelId]);
}
function carriesOffer(m, r) {
  return 'offer' in r
    ? m.get('givenMemoryGB', -1) == r.offer.memoryGB && m.get('computePct', -1) == r.offer.computePct
    : !('givenMemoryGB' in m);
}
```

- `validLoom`: `minimums` leaves `hasAll` and stays optional (`!('minimums' in l) || validMinimums(...)`), `givenTotalTenths`
  joins `hasOnly`, is `int` when present, no `>= 0` (it must never block a leave). `holdsModel` and `ramFloorGB` go.
- `validMember`, `validRequest`: `exactKeys` becomes `hasAll(base) && hasOnly(base + new)`; `('givenMemoryGB' in m) == ('computePct' in m)`.
- Request create and re-open: `offer` absent, or an exact-keys map passing `validGiven` against the loom and the request's
  `machine.usableModelMemoryGB`. Existing `hasOnly` lists already make it immutable while pending.
- `ownerSettings`: `givenTotalTenths` joins the keys it can't change.
- `membershipCount`: allows `['memberCount','givenTotalTenths']`. Owner: `(dCount == 1 && dTotal >= 0) || (dCount == -1 && dTotal <= 0)`.
  Non-owner: `dCount == -1 && exists(memberAt(id, me())) && !existsAfter(memberAt(id, me())) && dTotal == -givenOf(get(memberAt(id, me())).data)`.
- `stampTotal`: a member holding a legacy member doc may change only the total, by exactly their stamped amount.
- Member create, owner branch: `validGiven` when given is present, and `totalOf(getAfter(loom)) == givenOf(m)`. Approval branch:
  `carriesOffer(m, request)` and total after == total before + `givenOf(m)`. Member delete: total after == before − `givenOf(resource.data)`.
- Member update adds one branch, the one-time stamp: `uid == me() && !('givenMemoryGB' in resource.data) && changed().hasOnly(['givenMemoryGB','computePct'])`,
  `validGiven`, and the matching total. The other update branches' `hasOnly` lists already exclude the fields: write-once is free.

**Enforced:** offer present and in range, split ≤ self-reported usable, Copies == model, member == request's offer,
immutability, the total's delta (exact for non-owners). **Trusted:** hardware figures, a modified client's real memory or
duty cycle, presence's `givenMemoryGB`. Peers and head election read the member doc, so a lying presence can't change
the split. An owner can drift their own loom's total (same known gap as `memberCount`).

## 5. Join flow

`loading → missing | closed | update | member | sent`, else `testing → no-machine | blocked | unsure | full | declined | choosing → sending → sent`.
Withdraw returns to `testing`. Approval goes to `member`. `useCheckRun` takes `enabled`, false for `member` and `sent`, so viewing a
sent request starts no speed test.

Rows: group `fit` (`same-network`, `whole-model` on Copies, `disk`) can fail. `cpu`, `gpu`, `ram`, `os`, `down`, `up`, `latency` read `measured`
or `untested` and never block. The hook evaluates at the 1 GB floor; `JoinCheck` re-evaluates at the chosen amount.

Blocks: Copies that won't fit, disk short at 1 GB, wrong network, limit under 1 GB ("This machine can't give 1 GB").
Doesn't block: a failed speed test (row "Couldn't test", `speed: null` sent). A full loom keeps its `full` stage and Discover shows no Join:
seats are the owner's control. Disk short at the chosen amount only: stays `choosing`, Request disabled, "Disk is 3 GB short at this amount. Give 5 GB or less."
Disk need: split, lan or internet, `sizeGB + min(sizeGB, giveGB)` (lan since 2026-11-06, when lan workers began to pre-seed); Copies `sizeGB`.

The request writes today's fields, `checks` with fit rows only, `allPass: true`, `offer`. Approval copies the offer to the member doc and adds to the total.
`approveJoinRequest` takes the `createdAt` the owner saw and throws `offer-changed` if the request was re-sent since.

## 6. Create

Layout default `split`. Split: `GiveFields`, starting at an equal share (`fairShareGB`). Copies: "A full copy always takes X GB." Too big: warning, no Create link, `submit`
refuses too. Compute slider starts at 80. Disk short: "Not enough disk: N GB short." Over free memory warns, doesn't block. Create runs no speed test
(`memberDocFrom` stores none). The owner can't leave a loom, so a creator's offer only changes through Transfer then leave and rejoin, or Close.

## 7. A loom's memory state

`loomMemoryState` (`src/views/common/loomState.ts`) is the only source for "Waiting for X GB" and "Needs X GB more". States: `copies`, `enough`, `short`, `short-full`, `waiting-online`.
`given` counts members online or not. `ready` counts members whose presence is ready. While short the hero shows Memory and Seats rings, no Comb, Gauge or Stack, for owner and member alike, overriding the runtime pill.

## 8. Machine limit and the core

- `usableModelMemoryGB` now means the limit (the key doesn't change):
  Mac `floor_tenth(min(0.8 × ram, mtl_total_gib))`; PC with an accelerator `floor_tenth(total_gib)`; none `floor_tenth(0.8 × ram)`; device list failed: today's rule.
  `vramGB` becomes the accelerator total, `gpuModel` falls back to the device description, which also fixes AMD and Intel reading as "no GPU". GiB limits against decimal `memoryGB` are about 7% conservative. That's accepted.
- `gate::admit(limit_gb, wants) -> HashSet<String>`: looms admitted now first (sticky), then by loom ID, compared in tenths; Copies count at model memory; every loom not gated off counts, short or standing by included. A loom that doesn't fit gets `Gate::Pause { reason: Some(reasons::WAITS_FOR_ROOM) }` = "This loom waits until you pause one": no head claim, no tunnel, no download.
- Every `llama-server` gets `--cache-ram 0`, because its default 8 GiB host cache sits outside `memoryGB`. Every head and copy not already at 0 gets `--ctx-checkpoints 4`, because the default 32 per slot sits outside the limit too.
- Short status: `memory_short_tenths(model_gb, givens) -> Option<u32>`, reason "Needs {n} GB more online" printed like `gbText` (1.2, not 2). A worker with no layers reports the same reason instead of none; one with open pipes stays Serving. Lan heads hash peers' `ready` while short, so a resume re-arms at once instead of waiting for the probe.
- `fingerprint` stays: a head change, a lost member and a rejoin still re-plan.

## 9. Copy that replaces the canvas

| Canvas | Now |
|---|---|
| JoinCheck q "…You can change this later on This machine." | "…It can't change once you're in. To change it, leave and ask to join again." |
| Create q "…You can change this later on This machine." | "…It can't change after you create the loom." |
| "Once you're in, change it on This machine." | "To change it, withdraw and ask again. It can't change once you're in." |
| "Past 3.7 GB this loom waits until you pause or lower one." | "Past 3.7 GB this loom waits until you pause one." |
| "This loom waits until you pause or lower one.", JoinCases "Pause one before this loom can run." | "This loom waits until you pause one." |
| "…raise the cap or ask members to give more." | "…raise the cap or remove a small giver." |
| "Each member gives about X GB." | "Every member holds a full copy, X GB." |
| LoomShort "Give more from this machine" | removed |
| LoomShort, owner, "…It starts as soon as the memory is there." | "Every seat is taken and it's still 1.2 GB short. Raise the cap, decline small offers or remove a small giver." (a member keeps the canvas line) |
| "Memory to give", "GPU to give" on This machine, sliders | read-only "Memory given", "GPU given" or "CPU given", q "Set when you joined. To change it, leave the loom and ask to join again." (owner: "Set when you created this loom. It can't change.") |
| "Layers follow the memory you give." | removed |
| "Using 8.7 GB now. Up to 12.5 GB, other looms take 14.3 GB." | "Holds 8.7 GB of the model now." |
| "Lower one or pause it." (all) | "Pause one." |
| MachineMemory "Changing what you give", "Was 9 GB…", "Reloads…", "Suggested: 11 GB" on a member card | removed |
| "Hannah 18 GB" segment on JoinCheck | "Given so far 18 GB" (non-members can't read members) |
| types.rs "Give at least {n} GB to serve" | "Needs {n} GB on this machine" |

New: Remove confirm "Remove {name}? Their machine stops serving this loom." Keep | Remove, plus "That leaves it {n} GB short." when true. Discover "Less than 1 GB free" (steel pill, Join stays), "Not enough disk" (pill--below + Why). Join blocked "Not enough disk here", "Disk 12 GB short", "This loom isn't on your network". Request "No offer (older app)".

## 10. Corrections to the canvas's layout

Top bar lives in the shell, not in each hero: `.hero` has `overflow: hidden`, which would cut the account menu, and scrolling would lose the nav. Sticky, transparent over the hero, solid once scrolled.
Stylesheet fixes: `[hidden]` rule; `.empty` and the first `.sec-head` on Discover get a ground (with no lan looms they sit on the hero); `.chat__log` scrolls; `.input[aria-invalid]`, `[readonly]`, `.btn[aria-disabled]`, `select.input`, `h1:focus`; `.dn small` in Geist (Doto below 24 px closes up); dark focus ring on `.done`, `.result--pass`, `.mesh`; `.hero__main` capped near 56% with `overflow-wrap: anywhere` on `.display`; JoinCheck uses `.display--m`; `.mine` collapses at 1060, `.dash` at 1090; Machine column hides below 760; `.segs__cap` min-width. `.muted` and `.waiting` aren't added: plain text. `font-variation-settings: 'ROND' 1` on `.dn` and `.dial b`, matching what Google served the canvas. Model files table keeps our Delete. Dropped as mock: city, "last seen", "2× RTX". Copies bars: 12 plus Others, always You. Internet split shows Stack; lan shows Gauge.

## 11. Out of scope

- CPU past VRAM (JoinCases 3, MachineMemory's two meters): the slider caps at VRAM; "On the CPU" only without an accelerator. Past VRAM, `-ngl all --fit off` would fail the load, not run slow. Needs a PC to build.
- Low-memory auto-pause and "Other apps are using 6 GB": dynamic management, cut by O4. **Risk accepted:** raising the limit to 80% with no pause means a machine can swap; the warning above 60% is what's left.
- Tightening rules so offers are required: a later release.
- Hourly usage bars: `UsageBook` keeps day counters.

## 12. Migration and deploy

Read-time: missing total reads 0; a member with no amount falls back to config (own) or presence (peers); a request with no offer shows "No offer (older app)"; old looms keep `minimums`, unread.
Stamping: on launch, the machine a legacy member doc names stamps once in a transaction from its config (Copies: model memory; split: clamp 1 GB up to the lower of today's usable and the member doc's, the figure the rule checks; no config: model memory or usable; under 1 GB: no stamp). Until every member stamps, the total understates.

Order (`docs/releasing.md` requires rules first in a form the previous app works with):
1. Owner deploys tolerant rules: `--only firestore`. RTDB and indexes don't change.
2. Ship the app. Today that means the owner's own builds.
3. Stamps happen as apps launch.

An old app under new rules: create, offerless request, approving an offerless request, settings, transfer, close still work. Approving an offer-bearing request and leave or remove of a stamped member are denied with "Couldn't…", and clear when that person updates. A new app before the rules: writes are denied and nothing corrupts.

## 13. Not tested on hardware

`--cache-ram 0` and `--ctx-checkpoints 4` on the real engine; MTL0 reading on 18-36 GB Macs; Vulkan device order with an iGPU and a dGPU; peak head and worker memory against the share at 80%; a split with the head giving 1 GB.

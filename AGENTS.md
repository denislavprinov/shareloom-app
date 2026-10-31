# Shareloom app

Desktop app where people pool their machines into **looms**: a loom is a group of people whose
machines together run one open-weight AI model, and members use that model from their own machine.
"Loom" is the product word, never "pool". The spec is `docs/superpowers/specs/2026-10-30-looms-design.md`
(data model, security invariants, UI ↔ Rust contract); the design source is
`docs/design/shareloom-app-looms.html`.

Current milestone: **Plan 1 foundation**: scaffold, Tauri shell, design tokens, shared types,
Firestore and RTDB rules with emulator tests, data layer, sign-in and the window shell with empty views.
Status: **Plan 1 code done; owner steps pending** (the RTDB URL, pushing, deploying the rules and
indexes, and checking sign-in against production).

## Tech stack

| Layer | Choice |
|---|---|
| Language | TypeScript for the UI, Rust (1.99.1, pinned in `rust-toolchain.toml`) for the core. Node 26 LTS (`.nvmrc`); Java 21 or newer for the Firebase emulators. |
| UI | React 19 + Vite 8. Tests: Vitest with Testing Library on jsdom, Tauri IPC mocked with `@tauri-apps/api/mocks`. Lint: oxlint. |
| Desktop shell | Tauri 2 (identifier `app.shareloom.desktop`, product name `Shareloom`). Lives in the tray; closing the window hides it. The version lives in `package.json`. |
| Rust core | What the webview can't do: the machine identity (machine ID + iroh secret key), Google OAuth for installed apps, the tray, and the runtime commands (stubs until Plan 3). The UI reaches it only through `src/ipc/commands.ts`. |
| Auth | Firebase Authentication: email/password and Google. Google runs in the Rust core (system browser, loopback redirect, PKCE); the webview signs in with the ID token. |
| Data | Firebase JS SDK in the webview owns all data. Cloud Firestore for durable data, Realtime Database for presence and head election only. Spark plan, no Cloud Functions. |
| Fonts | Self-hosted via Fontsource, never from a CDN. Poppins (400, 500, 600) for the UI, headings at weight 600. Outfit 300 for the wordmark only. |
| Firebase project | `shareloom-d0d23`. Emulator project ID `demo-shareloom` (the `demo-` prefix needs no credentials). |
| GitHub | https://github.com/denislavprinov/shareloom-app (private) |

## Commands

```sh
npm install
cp .env.example .env.local   # then add the API key: npx firebase-tools apps:sdkconfig web
npm run tauri dev            # the desktop app on the Vite dev server (port 1420)
npm test                     # unit tests (Vitest project `unit`, jsdom)
npm run test:emulator        # rules and data layer tests on the Firebase emulators
npm run emulators            # Auth, Firestore and RTDB emulators for local dev (VITE_USE_EMULATORS=1)
cargo test --manifest-path src-tauri/Cargo.toml
npm run lint                 # prints nothing on success in agent sessions; npx oxlint -f default prints the summary
npm run typecheck
npx firebase-tools deploy --only firestore,database --config firebase/firebase.json --project shareloom-d0d23
```

The last line deploys the Firestore and RTDB rules and indexes; the owner runs it. It ends with
`Deploy complete!`; then Firestore → Indexes shows the `looms` index and the `requests`
collection-group index as **Enabled** once they finish building (a few minutes).

`.env.example` lists every build-time key. An uncommented key with an empty value is required in
every environment, a key with a value is a default, and a commented-out key is optional (Plan 4's
release CI relies on this).

## Layout

Folders appear as Plan 1's tasks create them.

- `docs/design/shareloom-app-looms.html`: the design source, a standalone mock (views are routed by hash, e.g. `#machine`). The app is a port of it.
- `docs/superpowers/specs/`: the looms design spec.
- `scripts/`: `sync-rules-catalogue.ts` writes the model catalogue block into `firebase/firestore.rules`.
- `src/`: `main.tsx`, `App.tsx`, `vite-env.d.ts` (the `VITE_*` env keys).
- `src/test/`: `setup.ts`, the Vitest setup with stubs for what jsdom lacks.
- `src/styles/`: fonts, design tokens, glass, controls, shell, views, sign-in and motion CSS, and the thread colours (`threads.ts`).
- `src/components/`: shared UI pieces (`Logo`, `Segmented`, `Icon`), reused by Plan 2.
- `src/lib/`: `firebase.ts`: auth, Firestore and RTDB, the emulator switch; registers the data context.
- `src/data/`: the shared types, the data context, errors, retry, the RTDB connection and the data functions (users, machines, configs, usage, looms, acl, requests, members, presence). The `*.emu.test.ts` files run them against the emulators.
- `src/checks/`: loom ID normalising and the memory floor.
- `src/catalogue/`: `models.json` and its typed accessors.
- `src/ipc/`: the typed wrappers for every Tauri command (`commands.ts`) and their mocks.
- `src/auth/`: the sign-in screen and form, auth errors, the Google flow, the auth-user hook and display names.
- `src/shell/`: router, routes, session, the signed-in shell, sidebar and account menu.
- `src/views/`: one empty view each for discover, join check, my looms, loom, create and machine. Plan 2 replaces them.
- `firebase/`: `firebase.json`, `.firebaserc`, the Firestore rules and indexes, the RTDB rules.
- `firebase/tests/`: the rules tests on the emulators and their helpers.
- `src-tauri/`: the Rust core: `Cargo.toml`, `build.rs` (forwards every `SHARELOOM_*` key to `option_env!`), `tauri.conf.json`, capabilities, icons, `examples/google_token.rs`, `tests/ipc_contract.rs`.
- `src-tauri/src/`: `main.rs`, `lib.rs`, errors, paths, the tray, `machine/` (identity), `auth/` (Google OAuth) and `runtime/` (stubs until Plan 3).
- `.github/workflows/`: CI (`ci.yml`).

## Decisions

- **Desktop shell: Tauri 2.** The UI is React + TypeScript + Vite in the webview, with a Rust core for hardware probing, the LAN beacon, networking, model files, sidecar supervision and the local endpoint. UI-owned data (Firestore, RTDB) stays in the webview; the UI pushes what the core needs.
- **Peer transport: iroh** (QUIC, ed25519 node identities, hole punching). Each machine has one iroh node key, stored in the app data dir. llama.cpp RPC and HTTP requests are tunnelled over iroh streams; no llama.cpp port listens on anything but `127.0.0.1`. Lan mode runs with relays disabled and local discovery only; internet mode uses the Shareloom relay.
- **Inference engine: llama.cpp sidecars.** `llama-server` for a whole copy and the lan head, `rpc-server` for lan layer workers. GGUF model files.
- **Relay: a self-hosted `iroh-relay`** on a small VPS, plus `/speed/down`, `/speed/up` and `/speed/ping` for the speed test. The only server outside Firebase.
- **Firebase on the Spark plan, no Cloud Functions.** Firestore holds all durable data and its security rules enforce every invariant. The Realtime Database holds only live presence and head election, with `onDisconnect`; `/acl` mirrors membership because RTDB rules can't read Firestore.
- **The app follows `docs/design/shareloom-app-looms.html`; design changes go there first**, then get ported. Where the mockup and the spec disagree, the spec wins and the mockup gets corrected. Model names, sizes and machine counts in the mockup are illustrative.
- **Firestore rules can't read `models.json`**, so `npm run rules:catalogue` writes each model's `memoryGB` into `firestore.rules`. A unit test fails when they drift. Never drop a model ID from the block while looms may still use it.
- **Machine identity: three files in the app data dir** (`AppPaths.data_dir`), created on first run by `machine::identity`: `machine-id` (UUID v4 text), `node.key` (the 32 raw iroh secret-key bytes, mode 0600) and `endpoint-key` (the local endpoint's API key, `sl-` + 43 base64url characters, mode 0600). Writes are atomic (temp file, then rename); a file that can't be read back is renamed `<name>.corrupt` and replaced, so a replaced `node.key` changes the nodeId. `nodeId` is iroh's `PublicKey` display: 64 lowercase hex characters. The runtime commands (`runtime_sync`, `runtime_status`, `endpoint_info`) are stubs until Plan 3: they store the desired state, report every loom idle, and nothing listens on `http://127.0.0.1:4141/v1` yet.
- **Google sign-in runs in the Rust core** (`auth::google`): a Google OAuth client of type Desktop app, the system browser, a loopback redirect on `127.0.0.1` (random port) and PKCE. `google_sign_in` returns Google's ID token, which the webview signs in with. A second call cancels the first (`google/cancelled`); after 5 minutes the flow fails with `google/timeout`. The client ID and secret are build-time keys (`SHARELOOM_GOOGLE_*`, forwarded by `build.rs`); without them the command fails with `google/not-configured`. After creating `.env.local` for the first time, `touch src-tauri/build.rs` once. Google ID-token spike: not run yet (no Desktop OAuth client).
- **The sign-in screen is the website's `AuthForm`, with these differences:** no popup (Auth has no popup resolver; popups don't work in the webview), so Google goes through the core's loopback flow (`signInWithGoogle`) and the status line says "Finish signing in in your browser." until it ends; a second click cancels the open flow silently. The copy says looms. Remember me switches between IndexedDB and session persistence (session lasts until the app quits). The panel sits alone under the wordmark: no world loom behind it.
- **Data functions use the app's Firebase by default and take an optional trailing `ctx`** (subscriptions: `opts.ctx`), so the emulator tests can act as several users; the RTDB connection is ref-counted (`retainRealtime`) and offline otherwise; usage days are UTC (`usageDay`, the same day as the core's `utc_day`).
- **Probe memory rules and GPUs** (`machine_probe`): usable model memory is `0.75 × RAM` on Apple Silicon (unified), the VRAM with an NVIDIA GPU, `0.6 × RAM` otherwise, floored to 0.1 GB as in the webview. Only Apple Silicon and NVIDIA (via NVML) count as GPUs; any other GPU reports `gpuModel: null, vramGB: null` and gets the CPU-only rule.
- **RAM and VRAM are rounded to whole GiB** (`gib_rounded`), so a 16 GB machine that reports about 15.6 GiB passes a 16 GB minimum.
- **Network ID** is `hex(sha256("{mac}|{subnet}"))[..16]`, from the default gateway's MAC (lowercase, colon form) and the subnet; when the OS can't resolve the gateway MAC (netdev's zero MAC), the gateway's IP address stands in for it.
- **Network name** (`networkName`) comes only from Windows (`netsh`) and Linux (`nmcli`) Wi-Fi, and only when the OS allows it (Windows 11 24H2 needs location permission); otherwise, and on every Mac, it is `null`, and the UI shows it only when non-null.
- **Speed test** (`speed_test`, against the relay's `/speed/*`): 4 streams, 25 MiB down and 8 MiB up per stream, each phase capped at 8 s, latency the median of 5 pings after one warm-up; a phase that measured nothing is an error, never 0 Mbps. The relay is `SHARELOOM_RELAY_URL` (runtime, then build time), else `https://relay.shareloom.app`; a local relay runs on `127.0.0.1:8787` (`SPEED_BIND=127.0.0.1:8787`), because 8080 is the Firestore emulator's.
- **LAN beacon** (`_shareloom._udp`): TXT keys `v key mid net` on every loom, plus `id name model` on public looms only; the SRV record's port 41414 is required by mDNS but nothing listens on it.
- **Model files** live at `<model_dir>/<modelId>.gguf` (`<modelId>.gguf.part` while downloading), with `model_dir` = `<app_data_dir>/models`; `model_disk_usage` scans there and the probe's `freeDiskGB` is measured there.
- **API model name = loom ID**: the Use tab shows `model: "<loomId>"` as the value that picks the loom on the local endpoint.
- **Discover "Speed not tested"**: when nothing fails but a speed row has no data (no speed test yet, or the relay was unreachable), the card says `Speed not tested` and keeps the Join button; the join check runs the test.
- **The background speed test runs only when none is stored; the join check and Create run their own.**

## Open items

- **Release hosting**: the app repo is private, so GitHub Releases aren't downloadable by the public. Make the repo public, or use a separate public releases repo, or another host.
- **Code signing**: an Apple Developer account (notarization) and a Windows code-signing certificate.
- **Relay server**: a VPS provider and a domain (placeholder: `relay.shareloom.app`).
- **Google sign-in in the app**: a Google OAuth client of type Desktop app in the `shareloom-d0d23` Google Cloud project.
- **Realtime Database**: needs to be created in the console.

## Firebase access

The user does the Firebase console work (enabling providers, retrieving config, setting permissions). If something is needed from the console, ask the user for it instead of assuming it is already set up.

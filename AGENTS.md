# Shareloom app

Desktop app where people pool their machines into **looms**: a loom is a group of people whose
machines together run one open-weight AI model, and members use that model from their own machine.
"Loom" is the product word, never "pool". The spec is `docs/superpowers/specs/2026-10-30-looms-design.md`
(data model, security invariants, UI ↔ Rust contract); the design source is
`docs/design/shareloom-app-looms.html`.

Current milestone: **Plan 3 runtime**: model downloads, the llama.cpp sidecars, the iroh transport,
lan splits and internet copies, the local endpoint, presence, head election, usage and the Use tab chat.
Status: **Plan 3 code done; owner steps pending** (Plan 1's check of sign-in against production;
Plan 3's relay VPS and domain, the CUDA pack
on an NVIDIA machine, and both scripts in `docs/testing/` on real machines and networks).

## Tech stack

| Layer | Choice |
|---|---|
| Language | TypeScript for the UI, Rust (1.99.1, pinned in `rust-toolchain.toml`) for the core. Node 26 LTS (`.nvmrc`); Java 21 or newer for the Firebase emulators. |
| UI | React 19 + Vite 8. Tests: Vitest with Testing Library on jsdom, Tauri IPC mocked with `@tauri-apps/api/mocks`. Lint: oxlint. |
| Desktop shell | Tauri 2 (identifier `app.shareloom.desktop`, product name `Shareloom`). Lives in the tray; closing the window hides it. The version lives in `package.json`. |
| Rust core | What the webview can't do: the machine identity (machine ID + iroh secret key), Google OAuth for installed apps, the tray, and the runtime (`runtime/`): model files, the llama.cpp sidecars, the iroh transport and the local endpoint. The UI reaches it only through `src/ipc/commands.ts`. |
| Auth | Firebase Authentication: email/password and Google. Google runs in the Rust core (system browser, loopback redirect, PKCE); the webview signs in with the ID token. |
| Data | Firebase JS SDK in the webview owns all data. Cloud Firestore for durable data, Realtime Database for presence and head election only. Spark plan, no Cloud Functions. |
| Fonts | Self-hosted via Fontsource, never from a CDN. Poppins (400, 500, 600) for the UI, headings at weight 600. Outfit 300 for the wordmark only. |
| Firebase project | `shareloom-d0d23`: Firestore `(default)` (Standard edition, `eur3`, delete protection on) and the default RTDB instance (`europe-west1`). An empty Enterprise database named `default` (`nam5`) also exists; the app doesn't use it. Emulator project ID `demo-shareloom` (the `demo-` prefix needs no credentials). |
| GitHub | https://github.com/denislavprinov/shareloom-app (private) |

## Commands

```sh
npm install
cp .env.example .env.local   # works as is against production; add VITE_USE_EMULATORS=1 for the emulators
npm run tauri dev            # the desktop app on the Vite dev server (port 1420)
npm test                     # unit tests (Vitest project `unit`, jsdom)
npm run test:emulator        # rules and data layer tests on the Firebase emulators
npm run emulators            # Auth, Firestore and RTDB emulators for local dev (VITE_USE_EMULATORS=1)
cargo test --manifest-path src-tauri/Cargo.toml
npm run lint                 # prints nothing on success in agent sessions; npx oxlint -f default prints the summary
npm run typecheck
npm run sidecars -- --target <triple>   # the pinned llama.cpp engine into src-tauri/binaries/ (--variant ci: CPU-only Linux)
cargo test --manifest-path src-tauri/Cargo.toml -- --ignored engine_   # the engine tests on the fetched sidecars (downloads a 19 MB fixture model once)
node scripts/catalogue/check-catalogue.mjs   # re-checks every catalogue model's size and sha256 on Hugging Face; run before a release
npm run release:bump -- X.Y.Z             # the version in package.json and src-tauri/Cargo.toml (docs/releasing.md)
npm run release:check -- --tag vX.Y.Z     # the tag, the versions and the CHANGELOG section agree
npx firebase-tools deploy --only firestore,database --config firebase/firebase.json --project shareloom-d0d23
```

The last line deploys the Firestore and RTDB rules and indexes; the owner runs it. It ends with
`Deploy complete!`; then Firestore → Indexes shows the `looms` index and the `requests`
collection-group index as **Enabled** once they finish building (a few minutes).

Every `cargo` command on `src-tauri` needs the sidecars first: `bundle.externalBin` makes
`tauri-build` fail (`resource path … doesn't exist`) until
`npm run sidecars -- --target $(rustc -vV | sed -n 's/host: //p')` has filled `src-tauri/binaries/`.

`.env.example` lists every build-time key. An uncommented key with an empty value is required in
every environment, a key with a value is a default, and a commented-out key is optional (Plan 4's
release CI relies on this).

## Layout

Folders appear as Plan 1's tasks create them.

- `docs/design/shareloom-app-looms.html`: the design source, a standalone mock (views are routed by hash, e.g. `#machine`). The app is a port of it.
- `docs/superpowers/specs/`: the looms design spec.
- `docs/releasing.md`: the release checklist, rollback and the release secrets.
- `scripts/`: `sync-rules-catalogue.ts` writes the model catalogue block into `firebase/firestore.rules`.
- `scripts/sidecars/`: `fetch-sidecars.mjs` (`npm run sidecars`), the engine pins in `sidecars.lock.json`, its `node:test` file and the engine's saved `--help` text (`help/`).
- `scripts/release/`: the release scripts and their Vitest files (fixtures in `__fixtures__/`): `version.mjs` (`release:bump`, `release:check`, `isPrerelease`, `shouldCommitManifest`), `manifest.mjs` (`latest.json`: `make`, `check-urls`, `key-check`), `ci.mjs` (the release build's `flags`, build-time `env` and CI Tauri `config`) and `sidecars.mjs` (the engine `check` and `smoke` run).
- `spikes/`: Plan 3's spike tools, each its own crate outside the app build: `iroh-tunnel/` (`sl-spike`). `README.md` says how to run them and what they found.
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
- `src/update/`: the updater (`updater.ts`, the `useUpdater` hook) and the sidebar's `UpdateChip`; the account menu's Check for updates uses them.
- `src/views/`: one empty view each for discover, join check, my looms, loom, create and machine. Plan 2 replaces them.
- `firebase/`: `firebase.json`, `.firebaserc`, the Firestore rules and indexes, the RTDB rules.
- `firebase/tests/`: the rules tests on the emulators and their helpers.
- `src-tauri/`: the Rust core: `Cargo.toml`, `build.rs` (forwards every `SHARELOOM_*` key to `option_env!`), `tauri.conf.json`, capabilities, icons, `examples/google_token.rs`, `tests/ipc_contract.rs`.
- `src-tauri/src/`: `main.rs`, `lib.rs`, errors, paths, the tray, `machine/` (identity), `auth/` (Google OAuth) and `runtime/` (the commands in `mod.rs`, the reconcile loop in `supervisor.rs`, and `types`, `catalogue`, `models`, `engine`, `sidecar`, `transport`, `gate`, `lan`, `internet`, `proxy`, `endpoint` and `usage`).
- `.github/workflows/`: CI (`ci.yml`), the release build (`release.yml`) and the publish workflow (`publish.yml`); see Distribution.

## Decisions

- **Desktop shell: Tauri 2.** The UI is React + TypeScript + Vite in the webview, with a Rust core for hardware probing, the LAN beacon, networking, model files, sidecar supervision and the local endpoint. UI-owned data (Firestore, RTDB) stays in the webview; the UI pushes what the core needs.
- **Peer transport: iroh 1.3.0, one endpoint per machine** (Spike A), on the machine's one node key in the app data dir (QUIC, ed25519 node identities, hole punching), with the ALPNs `shareloom/rpc/1` (lan layer tunnels) and `shareloom/http/1` (requests) and a `Hello` frame (loom ID, engine build, layer range) that carries the membership and engine checks: a non-member is closed with 403 at the handshake, a stream for a loom the peer isn't in is refused, and RPC comes only from the loom's current head with the same engine build (else "Update the app to match the loom"). Its relay is on only while an internet loom is synced, and lan rules are checked per connection. llama.cpp RPC and HTTP requests are tunnelled over iroh streams; no llama.cpp port listens on anything but `127.0.0.1`.
- **Lan looms: no relay, mDNS `shareloom-lan`, private addresses only** (`is_lan_addr`: `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `127/8`, `fc00::/7`, `fe80::/10`, `::1`; not `100.64/10` or global IPv6). mDNS publishes LAN IPs only, incoming relay and public addresses are refused while no internet loom is synced, and a lan connection with (or later gaining) a relay or non-LAN path is closed with 451 `lan only`. The path check alone (`is_lan_path_ip`) also admits a global IPv6 remote inside the on-link prefix (at least `/48`) of one of this machine's interfaces that is up and not loopback, point-to-point, a tunnel type or a VPN by name (`utun`, `tun`, `tap`, `wg`, `tailscale`, `zt`, `ppp`, `ipsec`, …): on a dual-stack LAN with SLAAC, QUIC opens a path over the shared `/64`, and that traffic never crosses the router. `is_lan_addr` itself is unchanged; the interfaces are read (netdev, ~4 ms on macOS) only for a remote it doesn't admit.
- **Internet looms: the relay from `relay_base_url()`**, with the dev override `SHARELOOM_IROH_RELAY_URL` (runtime, then build time; the first non-empty value wins). Presence publishes this machine's `nodeAddr` (`serde_json` of `iroh::EndpointAddr`, cut to 1024 characters by dropping IP entries, never the relay).
- **Inference engine: llama.cpp `b11669`** (macOS 13.3+) as the sidecars `shareloom-llama-server` (a whole copy and the lan head) and `shareloom-rpc-server` (lan layer workers), with libraries next to them (macOS) or in `engine-lib/` (Windows and Linux), plus an on-demand CUDA pack (Windows and Linux x64 with an NVIDIA GPU: fetched in the background into `<app_data_dir>/engine-cuda/`, used from the next start). GGUF model files; every `llama-server` runs on `127.0.0.1` with `-c 8192 -np 1`.
- **Relay: `iroh-relay` embedded in `shareloom-relay` behind Caddy**, with QAD on UDP 7842 (Caddy's certificate; off until `IROH_QUIC_CERT` and `IROH_QUIC_KEY` are set), on a small VPS (`relay/DEPLOY.md`), plus `/speed/down`, `/speed/up` and `/speed/ping` for the speed test. The only server outside Firebase.
- **Local endpoint on `127.0.0.1:4141`** (fallback 4142–4150, then any loopback port; `endpoint_info` and the Use tab show the real URL), OpenAI-compatible (`/v1/models`, `/v1/chat/completions`), with the `endpoint-key` as bearer key and `model` = loom ID. A request moves to the next machine only before the first byte (at most 2 tries); a peer lost after it ends the stream with an `upstream_failed` error event.
- **GPU cap: a duty-cycle suspend of the llama.cpp process.** In each 200 ms period it runs for the cap's share and is suspended for the rest (`SIGSTOP`/`SIGCONT`, `NtSuspendProcess`/`NtResumeProcess` on Windows), only while it works: an internet copy or a lan head with a request in flight (on the loom's meter, which counts the endpoint's own requests and the members'), a lan worker with tunnel traffic.
- **Contract extensions (Plan 3), 1–7:** (1) `RuntimeStatus.nodeAddr` is this machine's internet iroh address, `null` while no internet loom is synced; (2) `looms[].usage` holds the current UTC day's counters, kept across restarts; (3) `looms[].error` also carries a short reason while `idle` or `paused` ("Waiting for a head", "On battery"), `null` for a manual pause; (4) `model_delete { modelId }` deletes a model's files and rejects with `model/in-use` ("In use by a loom") while a synced loom uses it; (5) `model://progress` may carry `modelId: 'engine:cuda'` (the "GPU engine" row); (6) from Plan 2: `LoomsState.runtimeStatus`, chat enabled while any machine in the loom serves, and `_shareloom-lan._udp` in `NSBonjourServices`; (7) for Plan 4: the `shareloom-*` sidecar names, libraries in `src-tauri/binaries/lib/`, and a smoke run outside the app with `cwd = <dir>/engine-lib` (plus `LD_LIBRARY_PATH` on Linux, `PATH` on Windows).
- **Firebase on the Spark plan, no Cloud Functions.** Firestore holds all durable data and its security rules enforce every invariant. The Realtime Database holds only live presence and head election, with `onDisconnect`; `/acl` mirrors membership because RTDB rules can't read Firestore.
- **The app follows `docs/design/shareloom-app-looms.html`; design changes go there first**, then get ported. Where the mockup and the spec disagree, the spec wins and the mockup gets corrected. Model names, sizes and machine counts in the mockup are illustrative.
- **Firestore rules can't read `models.json`**, so `npm run rules:catalogue` writes each model's `memoryGB` into `firestore.rules`. A unit test fails when they drift. Never drop a model ID from the block while looms may still use it.
- **Machine identity: three files in the app data dir** (`AppPaths.data_dir`), created on first run by `machine::identity`: `machine-id` (UUID v4 text), `node.key` (the 32 raw iroh secret-key bytes, mode 0600) and `endpoint-key` (the local endpoint's API key, `sl-` + 43 base64url characters, mode 0600). Writes are atomic (temp file, then rename); a file that can't be read back is renamed `<name>.corrupt` and replaced, so a replaced `node.key` changes the nodeId. `nodeId` is iroh's `PublicKey` display: 64 lowercase hex characters.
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

## Distribution

`docs/releasing.md` is the release checklist (versioning, each release's steps, rollback, secrets).

- **Release hosting: the public repo `denislavprinov/shareloom-releases`** (the `RELEASES_REPO` variable overrides it), not created yet (see Open items). The app repo stays private; the workflows write to the releases repo with the `RELEASES_TOKEN` fine-grained token.
- **Two workflows.** `release.yml`: a `v*` tag push builds every platform into a draft release in the releases repo (4 installers, `.app.tar.gz`, 4 `.sig` files, 3 `build-info-*.json`); a manual dispatch is a dry run (workflow artifacts only, nothing published). `publish.yml`: manual (input `tag`); makes `latest.json`, publishes the draft (`-beta.N`/`-rc.N` as a GitHub pre-release), runs `check-urls`, then commits `latest.json` for a stable version. It can be re-run: the `build-info-*.json` assets stay, and a published release isn't published again.
- **`latest.json`: one file on the releases repo's `main`** (`https://raw.githubusercontent.com/<RELEASES_REPO>/main/latest.json`; raw.githubusercontent.com sends `Access-Control-Allow-Origin: *`, release downloads don't) feeds the updater (`plugins.updater.endpoints`) and the website's `/download`. Keys: `version`, `notes` (the CHANGELOG section), `pub_date`, `platforms` (7: `darwin-aarch64`, `darwin-aarch64-app`, `windows-x86_64`, `windows-x86_64-nsis`, `linux-x86_64`, `linux-x86_64-appimage`, `linux-x86_64-deb`, each `{ url, signature }`) and `downloads` (4: `macos-arm64`, `windows-x64`, `linux-x64-appimage`, `linux-x64-deb`, each `{ name, url, size, signed }`). Every URL is `https://github.com/<RELEASES_REPO>/releases/download/<tag>/<encodeURIComponent(name)>`. Written only by `publish.yml`, only for stable versions (`shouldCommitManifest`), and only after `check-urls` saw a 200 from every URL; `manifest.mjs make` throws on a missing asset, a missing `build-info-*.json` or a signature from another key.
- **Signing: unsigned builds until the owner adds the certificates, and flagged.** Without the Apple secrets the macOS build is ad-hoc signed without the hardened runtime; without the Azure ones the Windows build is unsigned. Each build job's last step uploads `build-info-<platform>.json` (`{ platform, signed }`), which becomes `downloads[*].signed` (`signed`: the OS opens the file without an unknown-developer warning; Linux is always `true`), and `publish.yml` adds the website's warning copy to the release body for each unsigned download.
- **Updater key custody: the owner holds the private key** (the `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets). Losing it strands every installed app. The committed `plugins.updater.pubkey` is the placeholder `REPLACE_WITH_THE_UPDATER_PUBLIC_KEY` until the owner sends the real public key; until then `manifest.mjs key-check` stops every tag release.
- **macOS minimum: `bundle.macOS.minimumSystemVersion` `13.3`**, the engine's floor (the macOS build fails when an engine file needs a later macOS). It must match the website's `src/download/view.ts`.

## Spike results

- **Spike C (Task 1), engine:** go; per the owner, `cudaPacks` stays although CUDA isn't benchmarked yet. Run 2026-10-31 on an Apple M5 Mac (16 GB, macOS 26.6.2).
  - **Pin:** llama.cpp `b11669` (release `v0.7.0`, commit `620d2225c`), every archive and output file pinned by sha256 in `scripts/sidecars/sidecars.lock.json`. `npm run sidecars` verified macOS 13 files, Windows 27, Linux Vulkan 25 and Linux CI 24; a changed digest exits 1 with `sha256 mismatch: lib/libggml.0.dylib`.
  - **macOS, run:** `--version` prints on stderr `version: 0.7.0-dev (build 11669, commit 620d2225c)` and `built with AppleClang 21.0.0.21000101 for Darwin arm64`. `otool -L` lists only the 10 `macLibs` `@rpath` names, system libraries and frameworks; every dylib resolves from the executable's dir. `--list-devices` shows `MTL0: Apple M5` and `BLAS: Accelerate`. Saved help: llama-server 744 lines, ggml-rpc-server 10 lines (printed on stderr; `-H` defaults to `127.0.0.1`, `-p` to `50052`).
  - **Prompt logging:** Qwen3-0.6B-Q8_0 on Metal, a chat prompt containing `SL-MARKER-7f3a`: absent from stdout and stderr at the default verbosity (3), so Task 7 needs no `-lv` flag.
  - **Linux and Windows, static only** (`llvm-objdump`): both Linux executables have `RUNPATH $ORIGIN`; the glibc floor across every ELF output is `GLIBC_2.34` for the Vulkan build and the CI build (`GLIBCXX_3.4.30`).
  - **Library path:** the executables find their libraries only in their own dir (`@loader_path`, `$ORIGIN`, the exe dir on Windows), not in `lib/`; the checks copied `lib/*` next to them.
  - **Archive layout:** the macOS and Linux tarballs hold one top-level dir, `llama-b11669/`; the Windows zip is flat and has no `LICENSE` (only `LICENSE-LLVM-OpenMP`), so the script fetches `LICENSE` at the tag. macOS dylibs are `libX.dylib -> libX.0.dylib -> libX.0.<ver>.dylib` chains (install names are the `.0` names); Linux core libraries are `libX.so -> libX.so.0 -> libX.so.0.<ver>` chains and the binaries ask only for the `.so.0` SONAME. On Windows and Linux the backends (`ggml-cpu-*`, `ggml-vulkan`, `ggml-rpc`) load at runtime from the executable's dir, then the cwd; nothing links them, so they ship anyway.
  - **System prerequisites the bundle doesn't carry:** Windows: the VC++ 2015–2022 runtime (`MSVCP140.dll`, `VCRUNTIME140.dll`, `VCRUNTIME140_1.dll`) and the driver's `vulkan-1.dll`. Linux: `libssl.so.3`, `libcrypto.so.3`, `libgomp.so.1`, `libstdc++.so.6`, `libvulkan.so.1`. macOS: weak `/usr/lib/librdma.dylib` and system frameworks.
  - **Not run on hardware yet:** the Linux and Windows binaries (`ldd`, `dumpbin /dependents`), the Vulkan build's `--list-devices` and CPU inference without GPU drivers, CUDA vs Vulkan `llama-bench` on NVIDIA, cross-backend RPC (CUDA head with a Vulkan worker on one machine; Metal head with a Vulkan worker across two machines).
- **Spike A (Task 2), lan RPC over iroh:** go for lan splitting, per the owner, although the tunnel isn't benchmarked yet; two endpoints with one key is no-go. Run 2026-10-31 on one Apple M5 Mac (16 GB, macOS 26.6.2, Wi-Fi), two processes with two key files; the tool is `spikes/iroh-tunnel` (`sl-spike`, see `spikes/README.md`). It ran on `iroh` 1.3.0 with `iroh-relay`, `iroh-base` and `iroh-dns` 1.4.1 and `noq*` 1.4.0; the locks now hold that whole stack at 1.3.0, and the run wasn't repeated.
  - **Tunnel, one Mac:** `rpc-server -H 127.0.0.1 -p 50052`, `sl-spike worker --rpc-port 50052`, `sl-spike head --peer <id> --listen 127.0.0.1:50060`. The head found the worker by node id via mDNS (`shareloom-lan`) at once, from a headless terminal with no Local Network prompt. `llama-server --rpc 127.0.0.1:50060 --list-devices` printed `MTL0: Apple M5 (12124 MiB, 12123 MiB free)`, `BLAS: Accelerate (0 MiB, 0 MiB free)` and `RPC0: 127.0.0.1:50060 (12124 MiB, 12123 MiB free)`, in that order, so the `-dev` names are `MTL0`, `BLAS`, `RPC0`; it opened two RPC connections, one bi-stream each.
  - **Paths:** one on each side, `ip:192.168.68.79:<port> ip=true relay=false selected=true` (the Wi-Fi address, rtt 0.5–1.7 ms).
  - **Two endpoints with one key:** both bind (the lan endpoint and a relay-disabled `shareloom/spike/1` endpoint) and each accepts its own ALPN, but one peer process can't reach both: whichever it dials second fails with `the cryptographic handshake failed: error 120: peer doesn't support any known protocol`, in both orders, 3 runs each. The peer keeps one path per remote id and reuses it, even for a dial with an explicit address, so the second dial lands on the other endpoint. Task 8 therefore uses one endpoint and checks the mode per connection.
  - **Not run on hardware yet:** everything across two machines: the direct-TCP baseline and the private-address check (Steps 2–3), `llama-bench` tunnel vs direct and the load times (Step 4), the split flags `-dev`/`-ts 3,1` and the CPU-only head (Step 5), each catalogue model split (Step 7), and the go/no-go numbers (Step 8).
- **Spike B (Task 4), internet streaming over iroh:** go, per the owner, although it ran only on one Mac (loopback). Run 2026-10-31 on the Apple M5 Mac: Task 3's relay on `127.0.0.1:3340` (plain HTTP, QAD off), Qwen3-0.6B-Q8_0 on `llama-server` port 8091, `sl-spike serve-http` and `client-http` (see `spikes/README.md`), "Count from 1 to 50.", 5 runs per mode. `sl-spike` had Spike A's iroh crates; the relay had `iroh-relay` 1.3.0 with `iroh-base` and `iroh-dns` 1.4.1 and `noq*` 1.4.0 (now all 1.3.0; not repeated).
  - **Address:** `serve-http` waits for `ep.online()` (about 3 s from start here), then prints `{"id":"<64 hex>","addrs":[{"Relay":"http://127.0.0.1:3340/"},{"Ip":"192.168.68.79:64636"}]}`, 147 bytes; presence stores this as `nodeAddr`. Printed before `online()`, it may lack the relay URL.
  - **Streaming, loopback:** both modes streamed 88–452 content chunks. Time to the response headers: 23.2 ms direct and 34.0 ms relay-only (means), against 32.5 ms for curl's `time_starttransfer` straight to llama-server; 143 and 139 tok/s. `--relay-only` (`clear_ip_transports()`) stayed on `relay:http://127.0.0.1:3340/`; the default client was on `ip:192.168.68.79:<port>` at the first byte and at +10 s (the address carries the IP, so there was no relay-to-direct move to see).
  - **TTFT and thinking:** llama-server puts Qwen3's thinking in `delta.reasoning_content` (512–2377 chunks per run here), so the first `delta.content` came after 3.3–17.5 s. Compare the time to the headers with the curl baseline, not TTFT.
  - **Not run on hardware yet:** everything across networks (Steps 1–4): Qwen3-8B-Q4_K_M on B at home, A on a phone hotspot, the deployed relay, the RTTs to the relay and between A and B, the relay-to-direct move within 10 s and the NAT types, and the go/no-go numbers.

Known follow-ups for Task 8, from reading iroh 1.3.0: the lan endpoint advertises every interface address, VPN and Docker ones included, so "private addresses only" needs `RouterBuilder::incoming_filter` (reject non-private `IncomingAddr::Ip`) and an `addr_filter` on what mDNS publishes; and if one key runs two endpoints, a peer that knows both of them merges their addresses (confirmed by Spike A: Task 8 uses one endpoint).

## Open items

- **Release hosting**: the app repo is private, so releases go to the public `denislavprinov/shareloom-releases` (see Distribution), which doesn't exist yet. The owner creates it (public, with a first commit so `main` exists: drafts target it and `latest.json` lands on it) and the `RELEASES_TOKEN` secret (`docs/releasing.md`).
- **Code signing**: an Apple Developer account (notarization) and a Windows code-signing certificate.
- **Relay server**: a VPS provider and a domain. The relay domain `relay.shareloom.app` (the default of `relay_base_url()`) is a placeholder until the owner confirms it.
- **Orphaned model files**: models orphaned by a removal while the app was closed stay on disk (the UI deletes a model only when it sees a loom leave My looms while it runs).
- **Lan peer with an internet path**: a peer that shares both a lan and an internet loom with this machine can be dropped from the lan split while iroh keeps a relay or non-LAN path to it (Task 8's known limit: that lan connection is closed with 451); not measured on hardware.
- **Lan looms with a VPN on both machines**: iroh opens paths over every interface address, so when both machines run the same VPN (Tailscale's `100.64/10` or its IPv6, WireGuard) a lan connection can gain a path through it and is closed with 451 `lan only`. VPN prefixes never count as on-link, by design. Not measured on hardware. (Dual-stack LANs with SLAAC global IPv6 are fixed: see the Lan looms decision. Before the fix, the loopback lan tests failed on a Mac on a phone hotspot, 2026-10-31.)
- **Google sign-in in the app**: a Google OAuth client of type Desktop app in the `shareloom-d0d23` Google Cloud project.

## Firebase access

The user does the Firebase console work (enabling providers, retrieving config, setting permissions). If something is needed from the console, ask the user for it instead of assuming it is already set up.

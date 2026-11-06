#!/usr/bin/env bash
# Builds Shareloom.app on macOS (release, ad-hoc signed, no installer), after mac-env.sh's checks. Unlike a
# dev run, the app gets its own Local Network prompt and entry (Info.plist's NSLocalNetworkUsageDescription
# and NSBonjourServices). A rebuild changes the ad-hoc signature, so macOS may ask again. Extra arguments go
# to `tauri build`.
#
#   scripts/build-mac.sh          # or: npm run build:mac
#   scripts/build-mac.sh --open   # then quits a running Shareloom and opens the new build

# shellcheck source=mac-env.sh
source "$(dirname "$0")/mac-env.sh"

open_after=0
args=()
for a in "$@"; do
  if [[ "$a" == "--open" ]]; then open_after=1; else args+=("$a"); fi
done

say "Building Shareloom.app (rust $want_rust, node $(node -v))"
npm run tauri build -- --bundles app ${args[@]+"${args[@]}"}

app="src-tauri/target/release/bundle/macos/Shareloom.app"
[[ -d "$app" ]] || die "No $app after the build."
# Without an Apple identity only the binaries are linker-signed; seal the bundle ad hoc so macOS sees it as
# app.shareloom.desktop (privacy prompts such as Local Network key on that identity).
codesign --force --deep --sign - "$app"
say "Built $app"

if (( open_after )); then
  # One instance at a time (single-instance plugin): a running copy would take the launch.
  pkill -x shareloom-app 2>/dev/null || true
  pkill -f "target/debug/shareloom-app" 2>/dev/null || true
  sleep 1
  open "$app"
  say "Opened $app"
fi

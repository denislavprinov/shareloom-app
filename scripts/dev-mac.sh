#!/usr/bin/env bash
# Launches the desktop app in dev mode on macOS, after mac-env.sh's checks. Extra arguments go to
# `tauri dev`.
#
#   scripts/dev-mac.sh            # or: npm run dev:mac
#
# A dev run is a bare binary, so macOS charges Local Network access (mDNS, lan looms) to the terminal that
# started it: run it from a terminal that has that permission, or use build-mac.sh for an app of its own.

# shellcheck source=mac-env.sh
source "$(dirname "$0")/mac-env.sh"

say "Starting Shareloom (rust $want_rust, node $(node -v))"
exec npm run tauri dev -- "$@"

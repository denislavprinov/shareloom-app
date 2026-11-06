#!/usr/bin/env bash
# Launches the desktop app in dev mode on macOS (Apple Silicon), after making sure what it needs is in place:
# the pinned Rust toolchain ahead of any Homebrew `rust` on PATH, the Node version in `.nvmrc` (via nvm,
# when installed), `.env.local`, npm packages, and the llama.cpp sidecars. Extra arguments go to
# `tauri dev`.
#
#   scripts/dev-mac.sh            # or: npm run dev:mac
set -euo pipefail

cd "$(dirname "$0")/.."

say() { printf '\033[1;36m▸ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*" >&2; }
die() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == "Darwin" ]] || die "This script is for macOS."

# Rust: rustup's proxies must come before Homebrew's `rust` formula, or `rust-toolchain.toml` is ignored.
for dir in "$HOME/.cargo/bin" "/opt/homebrew/opt/rustup/bin" "/usr/local/opt/rustup/bin"; do
  [[ -x "$dir/rustup" ]] && PATH="$dir:$PATH"
done
export PATH
command -v rustup >/dev/null || die "rustup not found. Install it: brew install rustup && rustup-init"
want_rust="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' rust-toolchain.toml)"
if ! rustc -V 2>/dev/null | grep -q "^rustc $want_rust "; then
  say "Installing Rust $want_rust"
  rustup toolchain install "$want_rust" --profile minimal --component clippy,rustfmt
fi
rustc -V | grep -q "^rustc $want_rust " || die "rustc is $(rustc -V), want $want_rust (check PATH)."

# Node: the version in .nvmrc when nvm has it; otherwise warn and go on with what's on PATH.
want_node="$(tr -d '[:space:]v' < .nvmrc)"
if [[ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  set +u; source "${NVM_DIR:-$HOME/.nvm}/nvm.sh" --no-use; nvm use --silent "$want_node" >/dev/null 2>&1 || true; set -u
fi
command -v node >/dev/null || die "node not found."
have_node="$(node -p 'process.versions.node.split(".")[0]')"
[[ "$have_node" == "${want_node%%.*}" ]] || warn "Node $(node -v) on PATH; .nvmrc wants $want_node (nvm install $want_node)."

# .env.local: the defaults work against production. build.rs watches it only once it exists.
if [[ ! -f .env.local ]]; then
  say "Creating .env.local from .env.example"
  cp .env.example .env.local
  touch src-tauri/build.rs
fi

# npm packages: install when missing or when package-lock.json changed since the last install.
if [[ ! -f node_modules/.package-lock.json || package-lock.json -nt node_modules/.package-lock.json ]]; then
  say "Installing npm packages"
  npm install
fi

# Sidecars: tauri-build fails until src-tauri/binaries/ has them for this host.
triple="$(rustc -vV | sed -n 's/^host: //p')"
if [[ ! -x "src-tauri/binaries/shareloom-llama-server-$triple" || ! -x "src-tauri/binaries/shareloom-rpc-server-$triple" ]]; then
  say "Fetching the llama.cpp sidecars for $triple"
  npm run sidecars -- --target "$triple"
fi

say "Starting Shareloom (rust $want_rust, node $(node -v))"
exec npm run tauri dev -- "$@"

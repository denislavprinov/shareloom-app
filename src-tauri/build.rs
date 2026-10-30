use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::Path;

const PREFIX: &str = "SHARELOOM_";

fn main() {
    tauri_build::build();
    forward_shareloom_keys();
}

/// Forwards every `SHARELOOM_*` key to `option_env!`, taking the environment over `../.env.local`.
/// Empty values aren't forwarded: `cargo:rustc-env=KEY=` would make `option_env!("KEY")` `Some("")`.
fn forward_shareloom_keys() {
    let manifest_dir = env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR");
    let root = Path::new(&manifest_dir).join("..");

    let mut values = BTreeMap::new();
    let local = root.join(".env.local");
    // Only when it exists: a `rerun-if-changed` path that's missing reruns the build script on every
    // build. After creating `.env.local` for the first time, `touch src-tauri/build.rs` once.
    if local.exists() {
        println!("cargo:rerun-if-changed=../.env.local");
        values.extend(read_env_file(&local));
    }
    for (key, value) in env::vars_os() {
        if let (Some(key), Some(value)) = (key.to_str(), value.to_str())
            && key.starts_with(PREFIX)
        {
            values.insert(key.to_owned(), value.to_owned());
        }
    }

    // Every key named in `.env.example`, commented out or not, so one set later in the environment
    // triggers a rebuild.
    let mut watched: BTreeSet<String> = values.keys().cloned().collect();
    let example = root.join(".env.example");
    if example.exists() {
        println!("cargo:rerun-if-changed=../.env.example");
        watched.extend(key_names(&example));
    }
    for key in &watched {
        println!("cargo:rerun-if-env-changed={key}");
    }

    for (key, value) in &values {
        // A line break would end the cargo directive early.
        if !value.is_empty() && !value.contains(['\n', '\r']) {
            println!("cargo:rustc-env={key}={value}");
        }
    }
}

/// The `SHARELOOM_*` assignments in a `.env` file: `KEY=value`, optionally `export`ed or quoted.
fn read_env_file(path: &Path) -> Vec<(String, String)> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let line = line.strip_prefix("export ").unwrap_or(line);
            let (key, value) = line.split_once('=')?;
            let key = key.trim();
            is_key(key).then(|| (key.to_owned(), unquote(value.trim()).to_owned()))
        })
        .collect()
}

/// Every `SHARELOOM_*` key a `.env` file names, including commented-out ones.
fn key_names(path: &Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| {
            let line = line.trim().trim_start_matches('#').trim_start();
            let (key, _) = line.split_once('=')?;
            is_key(key).then(|| key.to_owned())
        })
        .collect()
}

fn is_key(key: &str) -> bool {
    key.len() > PREFIX.len()
        && key.starts_with(PREFIX)
        && key
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

fn unquote(value: &str) -> &str {
    for quote in ['"', '\''] {
        if let Some(inner) = value
            .strip_prefix(quote)
            .and_then(|v| v.strip_suffix(quote))
        {
            return inner;
        }
    }
    value
}

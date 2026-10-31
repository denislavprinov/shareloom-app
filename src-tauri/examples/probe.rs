//! Prints what `machine_probe` finds on this machine, for the manual per-OS checks. Free disk space is
//! measured in the temp directory, not the app's model directory.
//!
//! cargo run --manifest-path src-tauri/Cargo.toml --example probe [machine-id]

use shareloom_app_lib::machine::probe::collect;

fn main() {
    let machine_id = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "probe-test".to_owned());
    let probe = collect(&machine_id, &std::env::temp_dir());
    println!(
        "{}",
        serde_json::to_string_pretty(&probe).expect("a probe result serialises")
    );
}

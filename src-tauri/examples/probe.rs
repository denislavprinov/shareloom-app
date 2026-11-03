//! Prints what `machine_probe` finds on this machine, for the manual per-OS checks. Free disk space is
//! measured in the temp directory, not the app's model directory. It runs no engine, so it passes a
//! failed device list: the GPU is what the OS says, and the limit shown is the rule for a failed list,
//! not the one the app uses once the engine answers.
//!
//! cargo run --manifest-path src-tauri/Cargo.toml --example probe [machine-id]

use shareloom_app_lib::machine::probe::collect;

fn main() {
    let machine_id = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "probe-test".to_owned());
    let probe = collect(&machine_id, &std::env::temp_dir(), None);
    println!(
        "{}",
        serde_json::to_string_pretty(&probe).expect("a probe result serialises")
    );
}

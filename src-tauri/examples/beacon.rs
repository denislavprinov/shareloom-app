//! Announces one loom, or lists the beacons on this network, for the manual two-machine checks. Each
//! run uses a fresh machine ID.
//!
//! cargo run --manifest-path src-tauri/Cargo.toml --example beacon -- announce <loomId> <public|private>
//! cargo run --manifest-path src-tauri/Cargo.toml --example beacon -- scan

use std::time::Duration;

use shareloom_app_lib::lan::beacon::{AnnouncedLoom, LanState};
use shareloom_app_lib::lan::netid::current_network;

/// How long `announce` keeps the beacon up.
const HOLD: Duration = Duration::from_secs(60);
const SCAN: Duration = Duration::from_secs(3);

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let state = LanState::default();
    let machine_id = uuid::Uuid::new_v4().to_string();
    let (network_id, _) = current_network();
    println!("machineId {machine_id}");
    println!("networkId {}", network_id.as_deref().unwrap_or("none"));
    match args[..] {
        ["announce", loom_id, visibility @ ("public" | "private")] => {
            let Some(network_id) = network_id else {
                eprintln!("no network: nothing to announce on");
                std::process::exit(1);
            };
            let loom = AnnouncedLoom {
                loom_id: loom_id.to_owned(),
                public: visibility == "public",
                name: "Beacon test".to_owned(),
                model_id: "placeholder-small".to_owned(),
            };
            if let Err(e) = state.announce(&machine_id, Some(&network_id), &[loom]) {
                eprintln!("announce failed: {e}");
                std::process::exit(1);
            }
            println!(
                "announcing {loom_id} ({visibility}) for {} s",
                HOLD.as_secs()
            );
            std::thread::sleep(HOLD);
        }
        ["scan"] => match tauri::async_runtime::block_on(state.scan(SCAN)) {
            Ok(beacons) => println!(
                "{}",
                serde_json::to_string_pretty(&beacons).expect("beacons serialise")
            ),
            Err(e) => {
                eprintln!("scan failed: {e}");
                std::process::exit(1);
            }
        },
        _ => {
            eprintln!("usage: beacon announce <loomId> <public|private> | beacon scan");
            std::process::exit(2);
        }
    }
    state.shutdown();
}

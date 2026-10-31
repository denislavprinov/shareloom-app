//! The runtime commands, backed by the managed `Arc<Runtime>` (`supervisor`); the spec's
//! `RuntimeLoom` / `RuntimeStatus` shapes live in `types`.

pub mod catalogue;
pub mod endpoint;
pub mod engine;
pub mod gate;
pub mod internet;
pub mod lan;
pub mod models;
pub mod proxy;
pub mod rpc_cache;
pub mod sidecar;
pub mod supervisor;
pub mod transport;
pub mod types;
pub mod usage;

pub use types::*;

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

pub use supervisor::Runtime;

use crate::error::CommandError;

/// The local endpoint's URL (`http://127.0.0.1:<bound port>/v1`) and its persisted API key.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointInfo {
    pub url: String,
    pub api_key: String,
}

/// The UTC day of a Unix time as `yyyy-mm-dd` (civil-from-days). Agrees with `usageDay` in `src/data/usage.ts`.
pub fn utc_day(unix_secs: u64) -> String {
    let z = unix_secs / 86_400 + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + u64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Replaces the desired state and reconciles it; looms left out stop at once (no drain).
#[tauri::command]
pub async fn runtime_sync(
    looms: Vec<RuntimeLoom>,
    state: State<'_, Arc<Runtime>>,
) -> Result<(), CommandError> {
    state.sync(looms).await;
    Ok(())
}

#[tauri::command]
pub fn runtime_status(state: State<'_, Arc<Runtime>>) -> Result<RuntimeStatus, CommandError> {
    Ok(state.status())
}

#[tauri::command]
pub fn endpoint_info(state: State<'_, Arc<Runtime>>) -> Result<EndpointInfo, CommandError> {
    Ok(state.endpoint_info())
}

/// Deletes a model's files; `model/in-use` while a synced loom uses it.
#[tauri::command]
pub async fn model_delete(
    model_id: String,
    state: State<'_, Arc<Runtime>>,
) -> Result<(), CommandError> {
    state.delete_model(&model_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_day_vectors() {
        assert_eq!(utc_day(0), "1970-01-01");
        assert_eq!(utc_day(1_793_318_400), "2026-10-30");
        assert_eq!(utc_day(1_793_318_399), "2026-10-29");
    }
}

//! The runtime commands and the spec's `RuntimeLoom` / `RuntimeStatus` shapes.
//! Stubs until Plan 3: `runtime_sync` only stores the desired state, `runtime_status` reports every
//! stored loom idle, and nothing listens on the endpoint yet. Plan 3 keeps these shapes.

use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::error::CommandError;
use crate::machine::identity::load_or_create_api_key;
use crate::paths::AppPaths;

/// The local OpenAI-compatible endpoint (Plan 3 serves it).
pub const ENDPOINT_URL: &str = "http://127.0.0.1:4141/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NetworkMode {
    Lan,
    Internet,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunWhen {
    Always,
    PluggedIn,
    Idle,
}

/// Unknown fields, such as `updatedAt`, are ignored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfig {
    /// `rename_all` alone would give `memoryGb`, which the TS side never sends.
    #[serde(rename = "memoryGB")]
    pub memory_gb: f64,
    pub gpu_cap_pct: u8,
    pub run_when: RunWhen,
    pub paused: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    pub uid: String,
    pub machine_id: String,
    pub node_id: String,
    pub node_addr: Option<String>,
    #[serde(rename = "givenMemoryGB")]
    pub given_memory_gb: Option<f64>,
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadRef {
    pub machine_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLoom {
    pub loom_id: String,
    pub network: NetworkMode,
    pub model_id: String,
    pub config: ModelConfig,
    pub peers: Vec<Peer>,
    pub head: Option<HeadRef>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LoomState {
    Serving,
    Loading,
    Downloading,
    Paused,
    Idle,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayUsage {
    /// The UTC day, `yyyy-mm-dd` (`utc_day`).
    pub day: String,
    pub requests_served: u64,
    pub tokens_served: u64,
    pub requests_made: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoomStatus {
    pub loom_id: String,
    pub state: LoomState,
    pub load: f64,
    pub layers: Option<[u32; 2]>,
    pub is_head: bool,
    pub error: Option<String>,
    pub usage: DayUsage,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    pub node_addr: Option<String>,
    pub looms: Vec<LoomStatus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointInfo {
    pub url: String,
    pub api_key: String,
}

/// The desired state from the last `runtime_sync`. Managed state.
#[derive(Default)]
pub struct RuntimeState {
    pub desired: Mutex<Vec<RuntimeLoom>>,
}

impl RuntimeState {
    /// Replaces the desired state with `looms`.
    pub fn sync(&self, looms: Vec<RuntimeLoom>) {
        *self.desired.lock().unwrap_or_else(PoisonError::into_inner) = looms;
    }

    /// Every stored loom, idle, with zero usage for the UTC day of `now_secs`.
    pub fn status(&self, now_secs: u64) -> RuntimeStatus {
        let day = utc_day(now_secs);
        let desired = self.desired.lock().unwrap_or_else(PoisonError::into_inner);
        RuntimeStatus {
            node_addr: None,
            looms: desired
                .iter()
                .map(|loom| LoomStatus {
                    loom_id: loom.loom_id.clone(),
                    state: LoomState::Idle,
                    load: 0.0,
                    layers: None,
                    is_head: false,
                    error: None,
                    usage: DayUsage {
                        day: day.clone(),
                        requests_served: 0,
                        tokens_served: 0,
                        requests_made: 0,
                    },
                })
                .collect(),
        }
    }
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

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Stores the full desired state, replacing the last.
#[tauri::command]
pub fn runtime_sync(
    looms: Vec<RuntimeLoom>,
    state: State<'_, RuntimeState>,
) -> Result<(), CommandError> {
    state.sync(looms);
    Ok(())
}

#[tauri::command]
pub fn runtime_status(state: State<'_, RuntimeState>) -> Result<RuntimeStatus, CommandError> {
    Ok(state.status(now_secs()))
}

/// The endpoint URL and its persisted API key; nothing listens yet.
#[tauri::command]
pub fn endpoint_info(paths: State<'_, AppPaths>) -> Result<EndpointInfo, CommandError> {
    Ok(EndpointInfo {
        url: ENDPOINT_URL.to_owned(),
        api_key: load_or_create_api_key(&paths.data_dir)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `RuntimeLoom` as `src/ipc/commands.ts` sends it, `config.updatedAt` included.
    const LOOM_JSON: &str = r#"{
        "loomId": "LM-7K2Q-9XWD",
        "network": "internet",
        "modelId": "placeholder-small",
        "config": {
            "memoryGB": 12,
            "gpuCapPct": 80,
            "runWhen": "plugged-in",
            "paused": false,
            "updatedAt": { "seconds": 1793318400, "nanoseconds": 0 }
        },
        "peers": [{
            "uid": "uid-1",
            "machineId": "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b",
            "nodeId": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "nodeAddr": null,
            "givenMemoryGB": 16,
            "online": true
        }],
        "head": null
    }"#;

    fn loom(loom_id: &str) -> RuntimeLoom {
        let mut loom: RuntimeLoom = serde_json::from_str(LOOM_JSON).unwrap();
        loom.loom_id = loom_id.into();
        loom
    }

    fn ids(status: &RuntimeStatus) -> Vec<&str> {
        status.looms.iter().map(|l| l.loom_id.as_str()).collect()
    }

    #[test]
    fn runtime_loom_deserialises_from_the_ts_shape() {
        let loom: RuntimeLoom = serde_json::from_str(LOOM_JSON).unwrap();
        assert_eq!(loom.loom_id, "LM-7K2Q-9XWD");
        assert_eq!(loom.network, NetworkMode::Internet);
        assert_eq!(loom.config.memory_gb, 12.0);
        assert_eq!(loom.config.gpu_cap_pct, 80);
        assert_eq!(loom.config.run_when, RunWhen::PluggedIn);
        assert!(!loom.config.paused);
        assert_eq!(loom.peers.len(), 1);
        assert_eq!(loom.peers[0].given_memory_gb, Some(16.0));
        assert_eq!(loom.peers[0].node_addr, None);
        assert!(loom.peers[0].online);
        assert!(loom.head.is_none());
    }

    #[test]
    fn status_serialises_with_spec_keys() {
        let state = RuntimeState::default();
        state.sync(vec![loom("LM-7K2Q-9XWD")]);
        let status = serde_json::to_value(state.status(1_793_318_400)).unwrap();
        assert!(status.as_object().unwrap().contains_key("nodeAddr"));
        assert!(status["nodeAddr"].is_null());
        let first = status["looms"][0].as_object().unwrap();
        assert!(first.contains_key("isHead"));
        let usage = first["usage"].as_object().unwrap();
        for key in ["requestsServed", "tokensServed", "requestsMade"] {
            assert!(usage.contains_key(key), "{key}");
        }

        let resent = serde_json::to_value(loom("LM-7K2Q-9XWD")).unwrap();
        assert!(
            resent["config"]
                .as_object()
                .unwrap()
                .contains_key("memoryGB")
        );
        assert!(
            resent["peers"][0]
                .as_object()
                .unwrap()
                .contains_key("givenMemoryGB")
        );
        assert!(!resent.to_string().contains("memoryGb"));
    }

    #[test]
    fn utc_day_vectors() {
        assert_eq!(utc_day(0), "1970-01-01");
        assert_eq!(utc_day(1_793_318_400), "2026-10-30");
        assert_eq!(utc_day(1_793_318_399), "2026-10-29");
    }

    #[test]
    fn status_reports_every_synced_loom_idle() {
        let state = RuntimeState::default();
        state.sync(vec![loom("LM-AAAA-AAAA"), loom("LM-BBBB-BBBB")]);
        let status = state.status(1_793_318_400);
        assert_eq!(status.node_addr, None);
        assert_eq!(ids(&status), ["LM-AAAA-AAAA", "LM-BBBB-BBBB"]);
        for loom in &status.looms {
            assert_eq!(loom.state, LoomState::Idle);
            assert_eq!(loom.load, 0.0);
            assert_eq!(loom.layers, None);
            assert!(!loom.is_head);
            assert_eq!(loom.error, None);
            assert_eq!(
                loom.usage,
                DayUsage {
                    day: "2026-10-30".into(),
                    requests_served: 0,
                    tokens_served: 0,
                    requests_made: 0,
                }
            );
        }
    }

    #[test]
    fn sync_replaces_the_previous_state() {
        let state = RuntimeState::default();
        state.sync(vec![loom("LM-AAAA-AAAA"), loom("LM-BBBB-BBBB")]);
        state.sync(vec![loom("LM-CCCC-CCCC")]);
        assert_eq!(ids(&state.status(0)), ["LM-CCCC-CCCC"]);
        state.sync(vec![]);
        assert!(state.status(0).looms.is_empty());
    }
}

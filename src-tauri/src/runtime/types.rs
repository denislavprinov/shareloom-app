//! The spec's `RuntimeLoom` / `RuntimeStatus` shapes, as the UI sends and receives them, and the
//! short reasons a loom's status carries in `error`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NetworkMode {
    Lan,
    Internet,
}

/// How the loom runs its model: a whole copy on each machine, or the layers split across machines.
/// A lan loom always splits, whatever it says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Layout {
    Copies,
    Split,
}

/// What an app from before `layout` means: every internet loom ran copies.
impl Default for Layout {
    fn default() -> Self {
        Layout::Copies
    }
}

fn default_true() -> bool {
    true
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
    /// Online and not downloading or paused: it can take layers now.
    #[serde(default = "default_true")]
    pub ready: bool,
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
    #[serde(default)]
    pub layout: Layout,
    pub model_id: String,
    pub config: ModelConfig,
    pub peers: Vec<Peer>,
    pub head: Option<HeadRef>,
}

impl RuntimeLoom {
    /// Every lan loom, and an internet loom whose layout is split.
    pub fn is_split(&self) -> bool {
        self.network == NetworkMode::Lan || self.layout == Layout::Split
    }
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

/// The short reason in `LoomStatus.error`, shown as it is. `{n}` is a number of GB.
pub mod reasons {
    pub const WAITING_FOR_HEAD: &str = "Waiting for a head";
    pub const NEEDS_MORE_ONLINE: &str = "Needs {n} GB more online";
    pub const GIVE_AT_LEAST: &str = "Needs {n} GB on this machine";
    pub const ON_BATTERY: &str = "On battery";
    pub const IN_USE: &str = "In use";
    pub const NO_IDLE: &str = "Can't tell when idle here";
    pub const NO_DISK: &str = "Not enough disk space";
    pub const DOWNLOAD_RETRY: &str = "Download failed. Retrying.";
    pub const ENGINE_RESTARTING: &str = "Engine stopped. Restarting.";
    pub const ENGINE_GAVE_UP: &str = "Engine keeps stopping";
    pub const ENGINE_MISMATCH: &str = "Update the app to match the loom";
    pub const UNKNOWN_MODEL: &str = "Unknown model. Update the app.";
    pub const NOT_SERVING: &str = "Not serving";
    pub const STANDING_BY: &str = "Standing by";
    /// A loom past this machine's memory limit. `src/views/common/status.ts` reads this text.
    pub const WAITS_FOR_ROOM: &str = "This loom waits until you pause one";

    /// `NEEDS_MORE_ONLINE` for a shortfall in tenths of a GB, printed as the UI's `gbText` prints it:
    /// 12 is "1.2", 60 is "6".
    pub fn needs_more(tenths: u32) -> String {
        let gb = if tenths.is_multiple_of(10) {
            (tenths / 10).to_string()
        } else {
            format!("{}.{}", tenths / 10, tenths % 10)
        };
        NEEDS_MORE_ONLINE.replace("{n}", &gb)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `RuntimeLoom` as `src/ipc/commands.ts` sends it, `config.updatedAt` included.
    const LOOM_JSON: &str = r#"{
        "loomId": "LM-7K2Q-9XWD",
        "network": "internet",
        "layout": "split",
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
            "online": true,
            "ready": false
        }],
        "head": null
    }"#;

    /// `LOOM_JSON` as an app from before `layout` and `ready` sends it.
    const LEGACY_LOOM_JSON: &str = r#"{
        "loomId": "LM-7K2Q-9XWD",
        "network": "internet",
        "modelId": "placeholder-small",
        "config": { "memoryGB": 12, "gpuCapPct": 80, "runWhen": "plugged-in", "paused": false },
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
        assert_eq!(loom.layout, Layout::Split);
        assert!(loom.is_split());
        assert!(!loom.peers[0].ready);
    }

    #[test]
    fn layout_defaults_to_copies_and_ready_to_true() {
        let loom: RuntimeLoom = serde_json::from_str(LEGACY_LOOM_JSON).unwrap();
        assert_eq!(loom.layout, Layout::Copies);
        assert!(!loom.is_split());
        assert!(loom.peers[0].ready);

        let lan = LEGACY_LOOM_JSON.replace(r#""network": "internet""#, r#""network": "lan""#);
        let lan: RuntimeLoom = serde_json::from_str(&lan).unwrap();
        assert_eq!(lan.network, NetworkMode::Lan);
        assert_eq!(lan.layout, Layout::Copies);
        assert!(lan.is_split());
        assert!(lan.peers[0].ready);
    }

    #[test]
    fn status_serialises_with_spec_keys() {
        let status = RuntimeStatus {
            node_addr: None,
            looms: vec![LoomStatus {
                loom_id: "LM-7K2Q-9XWD".into(),
                state: LoomState::Idle,
                load: 0.0,
                layers: None,
                is_head: false,
                error: None,
                usage: DayUsage {
                    day: "2026-10-30".into(),
                    requests_served: 0,
                    tokens_served: 0,
                    requests_made: 0,
                },
            }],
        };
        let status = serde_json::to_value(status).unwrap();
        assert!(status.as_object().unwrap().contains_key("nodeAddr"));
        assert!(status["nodeAddr"].is_null());
        let first = status["looms"][0].as_object().unwrap();
        assert!(first.contains_key("isHead"));
        let usage = first["usage"].as_object().unwrap();
        for key in ["requestsServed", "tokensServed", "requestsMade"] {
            assert!(usage.contains_key(key), "{key}");
        }

        let loom: RuntimeLoom = serde_json::from_str(LOOM_JSON).unwrap();
        let resent = serde_json::to_value(loom).unwrap();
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
    fn reasons_are_exact_copy() {
        use reasons::*;
        let table = [
            (WAITING_FOR_HEAD, "Waiting for a head"),
            (NEEDS_MORE_ONLINE, "Needs {n} GB more online"),
            (GIVE_AT_LEAST, "Needs {n} GB on this machine"),
            (ON_BATTERY, "On battery"),
            (IN_USE, "In use"),
            (NO_IDLE, "Can't tell when idle here"),
            (NO_DISK, "Not enough disk space"),
            (DOWNLOAD_RETRY, "Download failed. Retrying."),
            (ENGINE_RESTARTING, "Engine stopped. Restarting."),
            (ENGINE_GAVE_UP, "Engine keeps stopping"),
            (ENGINE_MISMATCH, "Update the app to match the loom"),
            (UNKNOWN_MODEL, "Unknown model. Update the app."),
            (NOT_SERVING, "Not serving"),
            (STANDING_BY, "Standing by"),
        ];
        for (actual, expected) in table {
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn needs_more_prints_like_gbtext() {
        assert_eq!(reasons::needs_more(12), "Needs 1.2 GB more online");
        assert_eq!(reasons::needs_more(60), "Needs 6 GB more online");
        assert_eq!(reasons::needs_more(1), "Needs 0.1 GB more online");
        assert_eq!(reasons::needs_more(105), "Needs 10.5 GB more online");
    }
}

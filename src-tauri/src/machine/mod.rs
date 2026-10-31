pub mod disk;
pub mod gpu;
pub mod identity;
pub mod probe;
pub mod speed;

use serde::Serialize;
use tauri::{AppHandle, Runtime};

use crate::error::CommandError;

/// What the webview gets from `machine_identity`. The secret key never leaves the core.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineIdentity {
    pub machine_id: String,
    pub node_id: String,
}

#[tauri::command]
pub fn machine_identity<R: Runtime>(app: AppHandle<R>) -> Result<MachineIdentity, CommandError> {
    let id = identity::load_or_create(&app).map_err(|m| CommandError::new("identity", m))?;
    Ok(MachineIdentity {
        machine_id: id.machine_id,
        node_id: id.node_id,
    })
}

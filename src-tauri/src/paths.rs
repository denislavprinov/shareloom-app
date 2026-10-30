use std::path::PathBuf;

use tauri::{AppHandle, Manager, Runtime};

/// Where the app keeps its files. Managed state, created in `setup`.
pub struct AppPaths {
    pub data_dir: PathBuf,
}

impl AppPaths {
    /// Resolves the app data directory and creates it if it doesn't exist yet.
    pub fn resolve<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Self> {
        let data_dir = app.path().app_data_dir()?;
        std::fs::create_dir_all(&data_dir)?;
        Ok(Self { data_dir })
    }
}

//! The model directory (`<app data dir>/models`): where model files live, how much is on disk, and how
//! much room is left. A complete file is `<modelId>.gguf`, one still downloading `<modelId>.gguf.part`.

use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime};

use crate::error::CommandError;
use crate::paths::AppPaths;
use crate::runtime::models::is_model_id;

/// What the webview gets from `model_disk_usage`, one per model file: `{ modelId, bytes, complete }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFile {
    pub model_id: String,
    pub bytes: u64,
    pub complete: bool,
}

/// `<app data dir>/models`, created if it doesn't exist yet.
pub fn model_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app
        .try_state::<AppPaths>()
        .ok_or("app paths aren't ready")?
        .data_dir
        .join("models");
    std::fs::create_dir_all(&dir).map_err(|e| format!("model directory: {e}"))?;
    Ok(dir)
}

/// The free space of the disk mounted at the longest prefix of `path` (whole components, so `/home`
/// never matches `/homes`); `None` when no mount point holds it.
pub fn free_space_for(path: &Path, disks: &[(PathBuf, u64)]) -> Option<u64> {
    disks
        .iter()
        .filter(|(mount, _)| path.starts_with(mount))
        .max_by_key(|(mount, _)| mount.components().count())
        .map(|&(_, free)| free)
}

/// `(modelId, complete)` for `<modelId>.gguf` and `<modelId>.gguf.part`; `None` for any other name,
/// and for an ID `model_delete` would refuse: the app didn't write that file.
pub fn parse_model_file(name: &str) -> Option<(String, bool)> {
    let (model_id, complete) = match name.strip_suffix(".gguf.part") {
        Some(model_id) => (model_id, false),
        None => (name.strip_suffix(".gguf")?, true),
    };
    is_model_id(model_id).then(|| (model_id.to_owned(), complete))
}

#[tauri::command]
pub async fn model_disk_usage<R: Runtime>(
    app: AppHandle<R>,
) -> Result<Vec<ModelFile>, CommandError> {
    let dir = model_dir(&app)?;
    let files = tauri::async_runtime::spawn_blocking(move || list_model_files(&dir))
        .await
        .map_err(|e| e.to_string())??;
    Ok(files)
}

/// The model files in `dir`, sorted by model ID. An entry that vanishes while listing (a finished
/// download renamed from `.part`) is skipped.
fn list_model_files(dir: &Path) -> io::Result<Vec<ModelFile>> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir)?.flatten() {
        let Some((model_id, complete)) = entry.file_name().to_str().and_then(parse_model_file)
        else {
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_file() {
            files.push(ModelFile {
                model_id,
                bytes: meta.len(),
                complete,
            });
        }
    }
    files.sort_by(|a, b| (&a.model_id, !a.complete).cmp(&(&b.model_id, !b.complete)));
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn free_space_longest_prefix() {
        let path = Path::new("/home/m/.local/share/app/models");
        let disks = [(PathBuf::from("/"), 100), (PathBuf::from("/home"), 50)];
        assert_eq!(free_space_for(path, &disks), Some(50));
        assert_eq!(free_space_for(path, &[(PathBuf::from("/boot"), 1)]), None);
    }

    #[cfg(windows)]
    #[test]
    fn free_space_drive() {
        let path = Path::new(r"C:\Users\m\AppData\models");
        let disks = [(PathBuf::from(r"C:\"), 10), (PathBuf::from(r"D:\"), 20)];
        assert_eq!(free_space_for(path, &disks), Some(10));
    }

    #[test]
    fn model_file_names() {
        assert_eq!(
            parse_model_file("qwen3-8b.gguf"),
            Some(("qwen3-8b".into(), true))
        );
        assert_eq!(
            parse_model_file("qwen3-8b.gguf.part"),
            Some(("qwen3-8b".into(), false))
        );
        assert_eq!(parse_model_file("notes.txt"), None);
        assert_eq!(parse_model_file(".gguf"), None);
        assert_eq!(parse_model_file("My Model.gguf"), None); // delete would refuse this name
        assert_eq!(parse_model_file("x.gguf"), None); // too short to be an ID
    }

    // The TS `ModelFile` keys.
    #[test]
    fn model_file_json_keys() {
        let file = ModelFile {
            model_id: "a".into(),
            bytes: 3,
            complete: true,
        };
        assert_eq!(
            serde_json::to_value(file).unwrap(),
            serde_json::json!({ "modelId": "a", "bytes": 3, "complete": true })
        );
    }

    #[test]
    fn lists_model_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("bb.gguf.part"), [0; 5]).unwrap();
        std::fs::write(dir.path().join("aa.gguf"), [0; 3]).unwrap();
        std::fs::write(dir.path().join("notes.txt"), [0; 7]).unwrap();
        std::fs::write(dir.path().join("My Model.gguf"), [0; 9]).unwrap();
        std::fs::create_dir(dir.path().join("cc.gguf")).unwrap();
        assert_eq!(
            list_model_files(dir.path()).unwrap(),
            vec![
                ModelFile {
                    model_id: "aa".into(),
                    bytes: 3,
                    complete: true,
                },
                ModelFile {
                    model_id: "bb".into(),
                    bytes: 5,
                    complete: false,
                },
            ]
        );
    }
}

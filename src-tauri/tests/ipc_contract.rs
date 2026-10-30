//! The commands as the webview sees them: a mock app, `app_handlers!()` and one IPC call per command.

use shareloom_app_lib::{paths::AppPaths, runtime::RuntimeState};
use tauri::Manager; // get_webview_window
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
use tauri::webview::{InvokeRequest, WebviewWindowBuilder};

fn mock_app(data_dir: std::path::PathBuf) -> tauri::App<tauri::test::MockRuntime> {
    mock_builder()
        .manage(AppPaths { data_dir })
        .manage(RuntimeState::default())
        .invoke_handler(shareloom_app_lib::app_handlers!())
        .build(mock_context(noop_assets()))
        .unwrap()
}

fn invoke(
    app: &tauri::App<tauri::test::MockRuntime>,
    cmd: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    let webview = match app.get_webview_window("main") {
        Some(w) => w,
        None => WebviewWindowBuilder::new(app, "main", Default::default())
            .build()
            .unwrap(),
    };
    // `http://tauri.localhost` is a remote origin on macOS and Linux, refused as "Plugin not found".
    let url = if cfg!(any(windows, target_os = "android")) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    get_ipc_response(
        &webview,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|body| body.deserialize::<serde_json::Value>().unwrap())
}

#[test]
fn machine_identity_returns_camel_case_keys() {
    let dir = tempfile::tempdir().unwrap();
    let app = mock_app(dir.path().to_path_buf());
    let id = invoke(&app, "machine_identity", serde_json::json!({})).unwrap();
    let mut keys: Vec<&str> = id.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["machineId", "nodeId"]);
}

#[test]
fn runtime_status_is_camel_case() {
    let dir = tempfile::tempdir().unwrap();
    let app = mock_app(dir.path().to_path_buf());
    let loom = serde_json::json!({
        "loomId": "LM-7K2Q-9XWD",
        "network": "lan",
        "modelId": "placeholder-small",
        "config": { "memoryGB": 12, "gpuCapPct": 80, "runWhen": "always", "paused": false },
        "peers": [],
        "head": null
    });
    invoke(&app, "runtime_sync", serde_json::json!({ "looms": [loom] })).unwrap();
    let status = invoke(&app, "runtime_status", serde_json::json!({})).unwrap();
    assert!(status.as_object().unwrap().contains_key("nodeAddr"));
    assert!(status["nodeAddr"].is_null());
    let first = &status["looms"][0];
    assert_eq!(first["loomId"], "LM-7K2Q-9XWD");
    assert_eq!(first["isHead"], false);
    assert_eq!(first["state"], "idle");
    assert_eq!(first["usage"]["requestsMade"], 0);
}

#[test]
fn endpoint_info_url() {
    let dir = tempfile::tempdir().unwrap();
    let app = mock_app(dir.path().to_path_buf());
    let info = invoke(&app, "endpoint_info", serde_json::json!({})).unwrap();
    assert_eq!(info["url"], "http://127.0.0.1:4141/v1");
    assert!(info["apiKey"].as_str().unwrap().starts_with("sl-"));
}

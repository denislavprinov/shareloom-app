//! The commands as the webview sees them: a mock app, `app_handlers!()` and one IPC call per command.

use std::path::PathBuf;

use iroh::SecretKey;
use shareloom_app_lib::paths::AppPaths;
use shareloom_app_lib::runtime::engine::Engine;
use shareloom_app_lib::runtime::supervisor::{Runtime, TestDirs};
use tauri::Manager; // get_webview_window
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
use tauri::webview::{InvokeRequest, WebviewWindowBuilder};

/// The test runtime with an engine whose files don't exist: nothing spawns unless a model is ready.
fn mock_app(data_dir: PathBuf) -> tauri::App<tauri::test::MockRuntime> {
    let engine_dir = data_dir.join("no-engine");
    let engine = Engine {
        server: engine_dir.join("llama-server"),
        rpc: engine_dir.join("rpc-server"),
        lib_dir: engine_dir,
        backend: "cpu".into(),
    };
    let dirs = TestDirs {
        data_dir: data_dir.clone(),
        model_dir: data_dir.join("models"),
        log_dir: data_dir.join("logs"),
        models: vec![],
        memory_limit_gb: 1000.0,
    };
    let runtime = tauri::async_runtime::block_on(Runtime::start_for_tests(
        dirs,
        engine,
        SecretKey::generate(),
        None,
    ));
    mock_builder()
        .manage(AppPaths { data_dir })
        .manage(runtime)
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

/// `mock_app`'s engine doesn't exist here, so the device list fails and the probe says today's rule.
#[test]
fn machine_probe_returns_camel_case_keys() {
    let dir = tempfile::tempdir().unwrap();
    let app = mock_app(dir.path().to_path_buf());
    let probe = invoke(&app, "machine_probe", serde_json::json!({})).unwrap();
    let mut keys: Vec<&str> = probe
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "cpuCores",
            "cpuModel",
            "freeDiskGB",
            "gpuModel",
            "machineId",
            "name",
            "networkId",
            "networkName",
            "os",
            "osVersion",
            "ramGB",
            "unifiedMemory",
            "usableModelMemoryGB",
            "vramGB",
        ]
    );
}

/// A paused lan loom on a real model that isn't on disk: the gate comes before the download, so
/// nothing downloads and nothing spawns.
fn paused_loom() -> serde_json::Value {
    serde_json::json!({
        "loomId": "LM-7K2Q-9XWD",
        "network": "lan",
        "layout": "split",
        "modelId": "qwen3-8b-q4km",
        "config": { "memoryGB": 12, "gpuCapPct": 80, "runWhen": "always", "paused": true },
        "peers": [],
        "head": null
    })
}

#[test]
fn runtime_status_is_camel_case() {
    let dir = tempfile::tempdir().unwrap();
    let app = mock_app(dir.path().to_path_buf());
    let looms = serde_json::json!({ "looms": [paused_loom()] });
    invoke(&app, "runtime_sync", looms).unwrap();
    let status = invoke(&app, "runtime_status", serde_json::json!({})).unwrap();
    assert!(status.as_object().unwrap().contains_key("nodeAddr"));
    assert!(status["nodeAddr"].is_null());
    let first = &status["looms"][0];
    assert_eq!(first["loomId"], "LM-7K2Q-9XWD");
    assert_eq!(first["isHead"], false);
    assert_eq!(first["state"], "paused");
    assert!(first["error"].is_null(), "a manual pause has no reason");
    assert_eq!(first["usage"]["requestsMade"], 0);
}

/// A running split internet loom with no head yet and one peer that isn't ready.
fn split_loom() -> serde_json::Value {
    serde_json::json!({
        "loomId": "LM-7K2Q-9XWD",
        "network": "internet",
        "layout": "split",
        "modelId": "qwen3-8b-q4km",
        "config": { "memoryGB": 12, "gpuCapPct": 80, "runWhen": "always", "paused": false },
        "peers": [{
            "uid": "uid-2",
            "machineId": "machine-2",
            "nodeId": SecretKey::generate().public().to_string(),
            "nodeAddr": null,
            "givenMemoryGB": 16,
            "online": true,
            "ready": false
        }],
        "head": null
    })
}

#[test]
fn split_loom_status_is_idle_waiting_for_head() {
    let dir = tempfile::tempdir().unwrap();
    // `is_ready` checks only that the file is there; without it the sync starts a real download.
    let models = dir.path().join("models");
    std::fs::create_dir_all(&models).unwrap();
    std::fs::write(models.join("qwen3-8b-q4km.gguf"), b"x").unwrap();
    let app = mock_app(dir.path().to_path_buf());
    let looms = serde_json::json!({ "looms": [split_loom()] });
    invoke(&app, "runtime_sync", looms).unwrap();
    let status = invoke(&app, "runtime_status", serde_json::json!({})).unwrap();
    let first = &status["looms"][0];
    assert_eq!(first["state"], "idle");
    assert_eq!(first["error"], "Waiting for a head");
    assert_eq!(first["isHead"], false);
    assert!(first["layers"].is_null());
}

/// Puts the model on disk, syncs `split_loom` with `memory_gb` and returns its status.
fn sync_split_loom(
    app: &tauri::App<tauri::test::MockRuntime>,
    data_dir: &std::path::Path,
    memory_gb: u32,
) -> serde_json::Value {
    // `is_ready` checks only that the file is there; without it the sync starts a real download.
    let models = data_dir.join("models");
    std::fs::create_dir_all(&models).unwrap();
    std::fs::write(models.join("qwen3-8b-q4km.gguf"), b"x").unwrap();
    let mut loom = split_loom();
    loom["config"]["memoryGB"] = memory_gb.into();
    invoke(app, "runtime_sync", serde_json::json!({ "looms": [loom] })).unwrap();
    let status = invoke(app, "runtime_status", serde_json::json!({})).unwrap();
    status["looms"][0].clone()
}

#[test]
fn a_failed_device_list_leaves_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    let app = mock_app(dir.path().to_path_buf());
    invoke(&app, "machine_probe", serde_json::json!({})).unwrap();
    // `mock_app`'s limit, not what the probe reports.
    let loom = sync_split_loom(&app, dir.path(), 900);
    assert_eq!(loom["state"], "idle");
}

#[cfg(unix)]
#[test]
fn machine_probe_sets_the_limit_from_a_listed_device() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    // Where `mock_app` looks for its engine.
    let engine_dir = dir.path().join("no-engine");
    std::fs::create_dir_all(&engine_dir).unwrap();
    let server = engine_dir.join("llama-server");
    std::fs::write(
        &server,
        "#!/bin/sh\n\
         echo 'Available devices:'\n\
         echo '  Vulkan0: Fake (8192 MiB, 8000 MiB free)'\n",
    )
    .unwrap();
    std::fs::set_permissions(&server, std::fs::Permissions::from_mode(0o755)).unwrap();
    let app = mock_app(dir.path().to_path_buf());

    let probe = invoke(&app, "machine_probe", serde_json::json!({})).unwrap();
    assert_eq!(probe["vramGB"], 8.0);

    let loom = sync_split_loom(&app, dir.path(), 12);
    assert_eq!(loom["state"], "paused");
    assert_eq!(loom["error"], "This loom waits until you pause one");
}

#[test]
fn endpoint_info_url() {
    let dir = tempfile::tempdir().unwrap();
    let app = mock_app(dir.path().to_path_buf());
    let info = invoke(&app, "endpoint_info", serde_json::json!({})).unwrap();
    let url = info["url"].as_str().unwrap();
    let pattern = regex::Regex::new(r"^http://127\.0\.0\.1:\d+/v1$").unwrap();
    assert!(pattern.is_match(url), "{url}");
    assert!(info["apiKey"].as_str().unwrap().starts_with("sl-"));
}

#[test]
fn model_delete_in_use_error_code() {
    let dir = tempfile::tempdir().unwrap();
    let app = mock_app(dir.path().to_path_buf());
    let looms = serde_json::json!({ "looms": [paused_loom()] });
    invoke(&app, "runtime_sync", looms).unwrap();
    let err = invoke(
        &app,
        "model_delete",
        serde_json::json!({ "modelId": "qwen3-8b-q4km" }),
    )
    .unwrap_err();
    assert_eq!(err["code"], "model/in-use");
    assert_eq!(err["message"], "In use by a loom");
}

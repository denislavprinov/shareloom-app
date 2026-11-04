//! The fetched llama.cpp engine serves the fixture model under supervision (`runtime::sidecar`).
//! Ignored: it needs `npm run sidecars -- --target <host triple>` and downloads 19 MB once.

mod common;

use std::time::Duration;

use serde_json::json;
use shareloom_app_lib::runtime::sidecar::{
    BackoffPolicy, Health, LlamaServerArgs, Ngl, ProcEvent, ProcSpec, Supervised,
    free_loopback_port, spawn_env,
};
use tokio::sync::mpsc;

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_llama_server_serves_fixture_model() {
    let model = common::fixture_model();
    let dir = tempfile::tempdir().unwrap();
    let engine = common::fixture_engine(&dir.path().join("engine"));
    let port = free_loopback_port().unwrap();
    let api_key = "sl-fixture-key".to_owned();
    let args = LlamaServerArgs {
        model,
        port,
        api_key: api_key.clone(),
        ngl: Ngl::All,
        rpc: vec![],
        devices: vec![],
        tensor_split: vec![],
        ctx_checkpoints: 4,
        extra: vec!["--chat-template".into(), "chatml".into()],
    };
    let (env, cwd) = spawn_env(&engine, &dir.path().join("data"), std::env::vars());
    let spec = ProcSpec {
        program: engine.server.clone(),
        args: args.to_args(),
        env,
        cwd,
        health: Health::Http {
            port,
            path: "/health",
        },
        log_name: "llama-server".into(),
    };
    let logs = dir.path().join("logs");
    let (tx, mut rx) = mpsc::channel(16);
    let server = Supervised::spawn(spec, BackoffPolicy::default(), &logs, tx);
    let event = tokio::time::timeout(Duration::from_secs(120), rx.recv())
        .await
        .expect("ready within 120 s");
    assert_eq!(
        event,
        Some(ProcEvent::Ready),
        "log: {}",
        std::fs::read_to_string(logs.join("engine").join("llama-server.log")).unwrap_or_default()
    );

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let base = format!("http://127.0.0.1:{port}");
    let health = client.get(format!("{base}/health")).send().await.unwrap();
    assert_eq!(health.status(), 200);

    let chat = json!({
        "model": "fixture",
        "messages": [{ "role": "user", "content": "Once upon a time" }],
        "max_tokens": 16,
        "temperature": 0
    });
    let unauthorized = client
        .post(format!("{base}/v1/chat/completions"))
        .json(&chat)
        .send()
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), 401, "the API key is required");
    let answer: serde_json::Value = client
        .post(format!("{base}/v1/chat/completions"))
        .bearer_auth(&api_key)
        .json(&chat)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let content = answer["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or_default();
    assert!(!content.trim().is_empty(), "{answer}");

    let devices = engine.devices().await.unwrap();
    if cfg!(target_os = "macos") {
        assert!(
            devices
                .iter()
                .any(|d| d.name == "MTL0" && d.is_accelerator()),
            "{devices:?}"
        );
    }

    server.stop().await;
    assert_eq!(rx.recv().await, Some(ProcEvent::Exited));
}

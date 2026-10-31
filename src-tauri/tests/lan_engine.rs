//! A lan split over the iroh tunnel on loopback: a head and a worker, each with its own `Transport`
//! and `LanRunner` (`common::lan_env`, in `Mode::Lan`), serve the fixture model together. Peers carry
//! an explicit `127.0.0.1` `nodeAddr`, so nothing depends on mDNS. Ignored: it needs
//! `npm run sidecars -- --target <host triple>` and downloads 19 MB once.

mod common;

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use shareloom_app_lib::runtime::catalogue::CatalogueModel;
use shareloom_app_lib::runtime::gate::Gate;
use shareloom_app_lib::runtime::lan::LanRunner;
use shareloom_app_lib::runtime::{
    HeadRef, Layout, LoomState, ModelConfig, NetworkMode, Peer, RunWhen, RuntimeLoom,
};

use common::lan_env::{Node, Runner, logs, wait_for};

const LOOM: &str = "LM-7K2Q-9XWD";

/// stories15M: 6 layers, about 0.1 GB with its 8192-token cache.
fn fixture() -> CatalogueModel {
    CatalogueModel {
        id: "fixture-stories15m".into(),
        name: "stories15M".into(),
        family: "llama".into(),
        gguf_url: common::FIXTURE_URL.into(),
        sha256: common::FIXTURE_SHA256.into(),
        size_gb: common::FIXTURE_SIZE as f64 / 1e9,
        layers: 6,
        memory_gb: 0.5,
        license: "MIT".into(),
    }
}

fn lan_loom(head: &Node, peers: Vec<Peer>) -> RuntimeLoom {
    RuntimeLoom {
        loom_id: LOOM.into(),
        network: NetworkMode::Lan,
        layout: Layout::Split,
        model_id: fixture().id,
        config: ModelConfig {
            memory_gb: 1.0,
            gpu_cap_pct: 80,
            run_when: RunWhen::Always,
            paused: false,
        },
        peers,
        head: Some(HeadRef {
            machine_id: head.machine_id.into(),
        }),
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture model once"]
async fn engine_lan_split_over_tunnel_serves_fixture() -> anyhow::Result<()> {
    let model_path = common::fixture_model();
    let dir = tempfile::tempdir()?;
    let engine = common::fixture_engine(&dir.path().join("engine"));
    let model = fixture();

    let head = Node::lan("machine-head").await?;
    let worker = Node::lan("machine-worker").await?;
    let head_loom = lan_loom(&head, vec![worker.peer(1.0)]);
    let worker_loom = lan_loom(&head, vec![head.peer(1.0)]);
    head.sync(&head_loom);
    worker.sync(&worker_loom);

    let worker_runner: Runner = Arc::new(tokio::sync::Mutex::new(LanRunner::new(
        LOOM.into(),
        worker.env(&engine, &model_path, dir.path()),
    )));
    *worker.inbound.runner.lock().unwrap() = Some(worker_runner.clone());
    worker_runner
        .lock()
        .await
        .apply(&worker_loom, &model, &Gate::Run, false)
        .await;
    let ready = wait_for(
        Duration::from_secs(30),
        async || worker_runner.lock().await.status(),
        |s| s.0 != LoomState::Loading,
    )
    .await;
    assert_eq!(
        ready,
        (LoomState::Idle, None, false, None),
        "{}",
        logs(dir.path())
    );

    let head_env = head.env(&engine, &model_path, dir.path());
    let keys = head_env.keys.clone();
    let mut head_runner = LanRunner::new(LOOM.into(), head_env);
    head_runner
        .apply(&head_loom, &model, &Gate::Run, true)
        .await;
    let serving = wait_for(
        Duration::from_secs(120),
        async || head_runner.status(),
        |s| !matches!(s.0, LoomState::Loading),
    )
    .await;
    assert_eq!(
        serving.0,
        LoomState::Serving,
        "{serving:?}\n{}",
        logs(dir.path())
    );
    assert_eq!(
        serving.1,
        Some([0, 2]),
        "the head runs half of the 6 layers"
    );
    assert!(serving.2);

    let port = head_runner.head_port().expect("the head's port");
    let key = keys.lock().unwrap()[&port].clone();
    let chat = json!({
        "model": LOOM,
        "messages": [{ "role": "user", "content": "Once upon a time" }],
        "max_tokens": 16,
        "temperature": 0
    });
    let answer: serde_json::Value = reqwest::Client::builder()
        .no_proxy()
        .build()?
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .bearer_auth(&key)
        .json(&chat)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let content = answer["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or_default();
    assert!(!content.trim().is_empty(), "{answer}\n{}", logs(dir.path()));

    let (state, layers, is_head, _) = worker_runner.lock().await.status();
    assert_eq!(state, LoomState::Serving);
    assert_eq!(layers, Some([3, 5]), "the worker runs the other half");
    assert!(!is_head);
    let head_log = std::fs::read_to_string(
        dir.path()
            .join("machine-head")
            .join("logs")
            .join("engine")
            .join("llama-server.log"),
    )?;
    // `load_tensors: RPC0[127.0.0.1:<tunnel port>] model buffer size = … MiB`
    assert!(
        head_log
            .lines()
            .any(|l| l.contains("RPC0[127.0.0.1:") && l.contains("model buffer size")),
        "the worker's layers load over the tunnel:\n{}",
        logs(dir.path())
    );

    head_runner.stop().await;
    worker_runner.lock().await.stop().await;
    Ok(())
}

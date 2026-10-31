//! A split internet loom on loopback: a head and a worker, each with its own `Transport` and
//! `LanRunner`, over a local iroh relay, serve the F32 stories15M fixture. The worker pre-seeds its
//! tensor cache with its one hashed tensor (`output.weight`), so the head never uploads it. Ignored:
//! it needs `npm run sidecars -- --target <host triple>` and downloads the fixture models once.

mod common;

use std::fs::{self, File};
use std::io::{Read as _, Seek as _, SeekFrom};
use std::path::Path;
use std::slice;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context as _;
use futures_util::StreamExt as _;
use iroh::endpoint::TransportAddrUsage;
use iroh::{RelayUrl, TransportAddr};
use serde_json::json;
use shareloom_app_lib::runtime::catalogue::CatalogueModel;
use shareloom_app_lib::runtime::gate::Gate;
use shareloom_app_lib::runtime::lan::LanRunner;
use shareloom_app_lib::runtime::rpc_cache::{Fnv1a64, cache_dir, hash_name, read_tensor_table};
use shareloom_app_lib::runtime::{
    HeadRef, Layout, LoomState, ModelConfig, NetworkMode, Peer, RunWhen, RuntimeLoom,
};
use shareloom_relay::iroh::{IrohSettings, spawn_relay_http};

use common::lan_env::{Node, Runner, engine_log, logs, wait_for};

const LOOM: &str = "LM-3MPA-4RTV";

/// stories15M in F32: 6 layers; its `output.weight` (36,864,000 bytes) is the one tensor over the
/// engine's hash threshold that a worker holding the output layer receives.
fn fixture_f32() -> CatalogueModel {
    CatalogueModel {
        id: "fixture-stories15m-f32".into(),
        name: "stories15M F32".into(),
        family: "llama".into(),
        gguf_url: common::FIXTURE_F32_URL.into(),
        sha256: common::FIXTURE_F32_SHA256.into(),
        size_gb: common::FIXTURE_F32_SIZE as f64 / 1e9,
        layers: 6,
        memory_gb: 0.5,
        license: "MIT".into(),
    }
}

fn local_relay() -> IrohSettings {
    IrohSettings {
        http_bind: "127.0.0.1:0".parse().unwrap(),
        quic_bind: "127.0.0.1:0".parse().unwrap(),
        cert: None,
        client_rx_bytes_per_second: 2_097_152,
    }
}

fn split_loom(head: &Node, peers: Vec<Peer>) -> RuntimeLoom {
    RuntimeLoom {
        loom_id: LOOM.into(),
        network: NetworkMode::Internet,
        layout: Layout::Split,
        model_id: fixture_f32().id,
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

/// The 16-hex file names in the cache `dir` (the engine's and the pre-seeded ones), sorted.
fn files(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.len() == 16 && n.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .collect();
    names.sort();
    names
}

fn len(path: &Path) -> u64 {
    fs::metadata(path)
        .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
        .len()
}

/// The hashes `seeded.json` lists, sorted.
fn seeded_json(dir: &Path) -> Vec<String> {
    let index = fs::read(dir.join("seeded.json")).expect("the pre-seed index");
    let mut hashes: Vec<String> = serde_json::from_slice(&index).expect("a JSON array");
    hashes.sort();
    hashes
}

/// The engine's FNV-1a of the tensor `name`'s bytes in the GGUF `model`.
fn fnv_of_tensor(model: &Path, name: &str) -> anyhow::Result<u64> {
    let tensors = read_tensor_table(model)?;
    let tensor = tensors
        .iter()
        .find(|t| t.name == name)
        .with_context(|| format!("no tensor {name}"))?;
    let mut file = File::open(model)?;
    file.seek(SeekFrom::Start(tensor.offset))?;
    let mut bytes = file.take(tensor.nbytes);
    let mut hash = Fnv1a64::new();
    let mut buf = vec![0; 1 << 20];
    let mut read = 0;
    loop {
        let n = bytes.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        read += n as u64;
    }
    anyhow::ensure!(
        read == tensor.nbytes,
        "{name}: read {read} of {} bytes",
        tensor.nbytes
    );
    Ok(hash.finish())
}

/// How the head reaches the worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Route {
    /// `nodeAddr` carries the relay URL and the loopback address: iroh goes direct.
    Direct,
    /// `nodeAddr` carries the relay URL alone and the worker has no IP transports.
    RelayOnly,
}

/// A chat request to the head's `llama-server`, as one JSON answer or an event stream.
async fn chat(port: u16, key: &str, stream: bool) -> anyhow::Result<reqwest::Response> {
    let body = json!({
        "model": LOOM,
        "messages": [{ "role": "user", "content": "Once upon a time" }],
        "max_tokens": 16,
        "temperature": 0,
        "stream": stream,
    });
    Ok(reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(120))
        .build()?
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .bearer_auth(key)
        .json(&body)
        .send()
        .await?
        .error_for_status()?)
}

/// The `delta.content` pieces of an event stream's `data:` lines.
fn stream_content(events: &str) -> String {
    events
        .lines()
        .filter_map(|l| l.strip_prefix("data: "))
        .filter_map(|data| serde_json::from_str::<serde_json::Value>(data).ok())
        .filter_map(|v| {
            v["choices"][0]["delta"]["content"]
                .as_str()
                .map(str::to_owned)
        })
        .collect()
}

async fn serve_split(route: Route) -> anyhow::Result<()> {
    let model_path = common::fixture_model_f32();
    let dir = tempfile::tempdir()?;
    let engine = common::fixture_engine(&dir.path().join("engine"));
    let model = fixture_f32();
    let relay = spawn_relay_http(&local_relay()).await?;
    let url: RelayUrl =
        format!("http://{}", relay.http_addr().context("the relay address")?).parse()?;

    let head = Node::internet("machine-head", url.clone()).await?;
    let worker = match route {
        Route::Direct => Node::internet("machine-worker", url.clone()).await?,
        Route::RelayOnly => Node::relay_only("machine-worker", url.clone()).await?,
    };
    for node in [&head, &worker] {
        tokio::time::timeout(Duration::from_secs(10), node.endpoint().online())
            .await
            .with_context(|| format!("{} has no home relay within 10 s", node.machine_id))?;
    }
    let peer = |node: &Node| match route {
        Route::Direct => node.peer(1.0),
        Route::RelayOnly => node.peer_by_relay(1.0),
    };
    let head_loom = split_loom(&head, vec![peer(&worker)]);
    let worker_loom = split_loom(&head, vec![peer(&head)]);
    head.sync(&head_loom);
    worker.sync(&worker_loom);

    let worker_env = worker.env(&engine, &model_path, dir.path());
    let rpc_dir = cache_dir(&worker_env.data_dir);
    let worker_runner: Runner = Arc::new(tokio::sync::Mutex::new(LanRunner::new(
        LOOM.into(),
        worker_env,
    )));
    *worker.inbound.runner.lock().unwrap() = Some(worker_runner.clone());
    worker_runner
        .lock()
        .await
        .apply(&worker_loom, &model, &Gate::Run, true)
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
    // `rpc-server -c` made the cache dir at startup; nothing is cached before the head's Hello.
    assert_eq!(files(&rpc_dir), Vec::<String>::new());

    let head_env = head.env(&engine, &model_path, dir.path());
    let keys = head_env.keys.clone();
    let mut head_runner = LanRunner::new(LOOM.into(), head_env);
    head_runner
        .apply(&head_loom, &model, &Gate::Run, true)
        .await;
    let head_status = wait_for(
        Duration::from_secs(120),
        async || head_runner.status(),
        |s| s.0 != LoomState::Loading,
    )
    .await;
    assert_eq!(
        head_status,
        (LoomState::Serving, Some([0, 3]), true, None),
        "{}",
        logs(dir.path())
    );
    let worker_status = worker_runner.lock().await.status();
    assert_eq!(
        worker_status,
        (LoomState::Serving, Some([4, 5]), false, None),
        "the worker holds the last layers and the output"
    );

    // The worker's one hashed tensor, pre-seeded from its own copy before it answered the Hello.
    let expected = hash_name(fnv_of_tensor(&model_path, "output.weight")?);
    assert_eq!(
        files(&rpc_dir),
        slice::from_ref(&expected),
        "{}",
        logs(dir.path())
    );
    assert_eq!(len(&rpc_dir.join(&expected)), 36_864_000);
    assert_eq!(seeded_json(&rpc_dir), slice::from_ref(&expected));

    let port = head_runner.head_port().expect("the head's port");
    let key = keys.lock().unwrap()[&port].clone();
    let content = match route {
        Route::Direct => {
            let answer: serde_json::Value = chat(port, &key, false).await?.json().await?;
            answer["choices"][0]["message"]["content"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        }
        Route::RelayOnly => {
            let mut body = chat(port, &key, true).await?.bytes_stream();
            let mut events = Vec::new();
            let first = body.next().await.context("a first chunk")??;
            events.extend_from_slice(&first);
            // While the answer streams, the head reaches the worker through the relay.
            let info = head
                .endpoint()
                .remote_info(worker.id)
                .await
                .context("the head knows the worker")?;
            let paths: Vec<_> = info
                .addrs()
                .map(|a| {
                    (
                        a.addr().clone(),
                        matches!(a.usage(), TransportAddrUsage::Active),
                    )
                })
                .collect();
            assert!(
                paths.iter().any(|(addr, active)| *active
                    && matches!(addr, TransportAddr::Relay(u) if *u == url)),
                "no active relay path to the worker: {paths:?}"
            );
            while let Some(chunk) = body.next().await {
                events.extend_from_slice(&chunk?);
            }
            stream_content(&String::from_utf8_lossy(&events))
        }
    };
    assert!(!content.trim().is_empty(), "{}", logs(dir.path()));

    // Still that one file, and no cache miss: a miss rewrites the same name and logs `saved to`.
    assert_eq!(files(&rpc_dir), [expected]);
    let worker_rpc_log = engine_log(dir.path(), "worker", "rpc-server");
    assert!(
        !worker_rpc_log.contains("saved to"),
        "the head uploaded a hashed tensor:\n{worker_rpc_log}"
    );
    // `GGML_RPC_DEBUG=2` (`common::lan_env`) logs the server's side of each hashed tensor.
    assert!(
        worker_rpc_log.contains("cache hit") && !worker_rpc_log.contains("cache miss"),
        "{worker_rpc_log}"
    );
    let head_log = engine_log(dir.path(), "head", "llama-server");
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
    relay.shutdown().await?;
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture models once"]
async fn engine_split_internet_loom_serves_through_relay() -> anyhow::Result<()> {
    serve_split(Route::Direct).await
}

/// Review Focus 1: with hole punching impossible, the split still loads and answers over the relay.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture models once"]
async fn engine_split_internet_loom_relay_only_path() -> anyhow::Result<()> {
    serve_split(Route::RelayOnly).await
}

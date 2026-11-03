//! A split internet loom on loopback: a head and a worker, each with its own `Transport` and
//! `LanRunner`, over a local iroh relay, serve the F32 stories15M fixture. The head keeps the worker's
//! one tensor over the hash threshold (`output.weight`), so nothing is pre-seeded and only the hidden
//! state crosses per token. Placed as an older head does, on the last worker, the worker pre-seeds that
//! tensor, so the head never uploads it, and the logits cross. Ignored: it needs
//! `npm run sidecars -- --target <host triple>` and downloads the fixture models once.

mod common;

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};
use std::slice;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Context as _;
use futures_util::future::BoxFuture;
use futures_util::{FutureExt as _, StreamExt as _};
use iroh::endpoint::TransportAddrUsage;
use iroh::{RelayUrl, TransportAddr};
use serde_json::json;
use shareloom_app_lib::runtime::catalogue::CatalogueModel;
use shareloom_app_lib::runtime::gate::Gate;
use shareloom_app_lib::runtime::lan::LanRunner;
use shareloom_app_lib::runtime::rpc_cache::{
    Fnv1a64, cache_dir, gguf_without_tensor, hash_name, read_tensor_table,
};
use shareloom_app_lib::runtime::{
    HeadRef, Layout, LoomState, ModelConfig, NetworkMode, Peer, RunWhen, RuntimeLoom, reasons,
};
use shareloom_relay::iroh::{IrohSettings, spawn_relay_http};

use common::lan_env::{Env, Node, Runner, engine_log, logs, wait_for};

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
        // The head mustn't cover the model, or this isn't a split: each side gives 1.0 GB.
        memory_gb: 1.5,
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

/// The loom with `head` as its head, as a member that gives `given_gb` and whose peers are `peers`
/// syncs it.
fn split_loom(head: &Node, peers: Vec<Peer>, given_gb: f64) -> RuntimeLoom {
    RuntimeLoom {
        loom_id: LOOM.into(),
        network: NetworkMode::Internet,
        layout: Layout::Split,
        model_id: fixture_f32().id,
        config: ModelConfig {
            memory_gb: given_gb,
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

/// Where the split's output tensor sits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Placement {
    /// On the head (`-ot`), as this app's head places it: its `Hello`s say `output: false`.
    OnHead,
    /// On the last worker, as an older head places it: its `Hello` says `output: true`.
    OnWorker,
}

/// A chat request to the head's `llama-server`, as one JSON answer or an event stream.
async fn chat(
    port: u16,
    key: &str,
    user: &str,
    max_tokens: u32,
    stream: bool,
) -> anyhow::Result<reqwest::Response> {
    let body = json!({
        "model": LOOM,
        "messages": [{ "role": "user", "content": user }],
        "max_tokens": max_tokens,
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

/// The size of the worker's model buffer, as the head's `-lv 4` log says it.
fn rpc_model_mib(head_log: &str) -> f64 {
    head_log
        .lines()
        .find(|l| l.contains("RPC0[127.0.0.1:") && l.contains("model buffer size"))
        .and_then(|l| {
            l.split("= ")
                .nth(1)?
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        })
        .unwrap_or_else(|| panic!("no RPC0 model buffer line:\n{head_log}"))
}

/// The prompt of `serve_split`'s chat and of `engine_tied_embeddings_stay_on_the_head`.
const PROMPT: &str = "Once upon a time";
const ANSWER_TOKENS: u32 = 16;
/// A chat's reply can overtake the worker's log lines, which reach the file through a pipe reader.
const LOG_SETTLES: Duration = Duration::from_millis(500);

/// A split serving on a tempdir, a relay and nodes of its own, so engine tests can run side by side.
struct Started {
    dir: tempfile::TempDir,
    head: Node,
    worker: Node,
    head_runner: LanRunner<Env>,
    worker_runner: Runner,
    keys: Arc<Mutex<HashMap<u16, String>>>,
    rpc_dir: PathBuf,
    /// Keeps the relay alive until it is awaited: the relay's type can't be named here.
    stop_relay: BoxFuture<'static, anyhow::Result<()>>,
}

impl Started {
    fn head_log(&self) -> String {
        engine_log(self.dir.path(), "head", "llama-server")
    }

    fn worker_log(&self) -> String {
        engine_log(self.dir.path(), "worker", "rpc-server")
    }

    fn logs(&self) -> String {
        logs(self.dir.path())
    }

    /// The head's `llama-server` port and this launch's key.
    fn head_api(&self) -> (u16, String) {
        let port = self.head_runner.head_port().expect("the head's port");
        let key = self.keys.lock().unwrap()[&port].clone();
        (port, key)
    }

    /// One chat, answered as one JSON document.
    async fn answer(&self, user: &str, max_tokens: u32) -> anyhow::Result<String> {
        let (port, key) = self.head_api();
        let answer: serde_json::Value = chat(port, &key, user, max_tokens, false)
            .await?
            .json()
            .await?;
        Ok(answer["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or_default()
            .to_owned())
    }

    async fn stop(mut self) -> anyhow::Result<()> {
        self.head_runner.stop().await;
        self.worker_runner.lock().await.stop().await;
        self.stop_relay.await
    }
}

/// A head giving `head_gb` and a worker giving 1.0 GB on `model_path`, up to the head serving with the
/// output tensor at `placement`.
async fn start_split(
    route: Route,
    placement: Placement,
    model_path: &Path,
    head_extra: Vec<String>,
    head_gb: f64,
) -> anyhow::Result<Started> {
    let dir = tempfile::tempdir()?;
    let engine = common::fixture_engine(&dir.path().join("engine"));
    let model = fixture_f32();
    let relay = spawn_relay_http(&local_relay()).await?;
    let url: RelayUrl =
        format!("http://{}", relay.http_addr().context("the relay address")?).parse()?;
    let stop_relay: BoxFuture<'static, anyhow::Result<()>> =
        async move { Ok(relay.shutdown().await?) }.boxed();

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
    let peer = |node: &Node, given_gb: f64| match route {
        Route::Direct => node.peer(given_gb),
        Route::RelayOnly => node.peer_by_relay(given_gb),
    };
    let head_loom = split_loom(&head, vec![peer(&worker, 1.0)], head_gb);
    let worker_loom = split_loom(&head, vec![peer(&head, head_gb)], 1.0);
    head.sync(&head_loom);
    worker.sync(&worker_loom);

    let worker_env = worker.env(&engine, model_path, dir.path());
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

    let mut head_env = head.env(&engine, model_path, dir.path());
    head_env.output_on_worker = placement == Placement::OnWorker;
    head_env.head_extra = head_extra;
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
    anyhow::ensure!(
        head_status.0 == LoomState::Serving,
        "{head_status:?}\n{}",
        logs(dir.path())
    );
    Ok(Started {
        dir,
        head,
        worker,
        head_runner,
        worker_runner,
        keys,
        rpc_dir,
        stop_relay,
    })
}

/// Serves one chat over `route` with the output tensor at `placement`; returns the answer.
async fn serve_split(route: Route, placement: Placement) -> anyhow::Result<String> {
    let model_path = common::fixture_model_f32();
    let started = start_split(route, placement, &model_path, Vec::new(), 1.0).await?;
    let rpc_dir = started.rpc_dir.clone();
    assert_eq!(
        started.head_runner.status(),
        (LoomState::Serving, Some([0, 2]), true, None),
        "{}",
        started.logs()
    );
    let worker_status = started.worker_runner.lock().await.status();
    assert_eq!(
        worker_status,
        (LoomState::Serving, Some([3, 5]), false, None),
        "the worker holds the last layers"
    );

    // Placed on the worker, its one hashed tensor, pre-seeded from its own copy before it answered
    // the Hello.
    let expected = hash_name(fnv_of_tensor(&model_path, "output.weight")?);
    if placement == Placement::OnWorker {
        assert_eq!(
            files(&rpc_dir),
            slice::from_ref(&expected),
            "{}",
            started.logs()
        );
        assert_eq!(len(&rpc_dir.join(&expected)), 36_864_000);
        assert_eq!(seeded_json(&rpc_dir), slice::from_ref(&expected));
    }

    let content =
        match route {
            Route::Direct => started.answer(PROMPT, ANSWER_TOKENS).await?,
            Route::RelayOnly => {
                let (port, key) = started.head_api();
                let mut body = chat(port, &key, PROMPT, ANSWER_TOKENS, true)
                    .await?
                    .bytes_stream();
                let mut events = Vec::new();
                let first = body.next().await.context("a first chunk")??;
                events.extend_from_slice(&first);
                // While the answer streams, the head reaches the worker through the relay.
                let info = started
                    .head
                    .endpoint()
                    .remote_info(started.worker.id)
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
                let url = started.head.relay.as_ref().context("the head's relay")?;
                assert!(
                    paths.iter().any(|(addr, active)| *active
                        && matches!(addr, TransportAddr::Relay(u) if u == url)),
                    "no active relay path to the worker: {paths:?}"
                );
                while let Some(chunk) = body.next().await {
                    events.extend_from_slice(&chunk?);
                }
                stream_content(&String::from_utf8_lossy(&events))
            }
        };
    assert!(!content.trim().is_empty(), "{}", started.logs());
    tokio::time::sleep(LOG_SETTLES).await;

    let worker_rpc_log = started.worker_log();
    let head_log = started.head_log();
    // `GGML_RPC_DEBUG=2` (`common::lan_env`) logs each read and the server's side of each hashed
    // tensor.
    let reads: Vec<&str> = worker_rpc_log
        .lines()
        .filter(|l| l.contains("[get_tensor]"))
        .collect();
    match placement {
        Placement::OnHead => {
            assert_eq!(
                files(&rpc_dir),
                Vec::<String>::new(),
                "nothing above the threshold is left to seed"
            );
            assert!(!worker_rpc_log.contains("saved to") && !worker_rpc_log.contains("cache hit"));
            assert!(
                !reads.iter().any(|l| l.contains("size: 125.00 KiB")),
                "logits crossed"
            );
            assert!(
                reads.iter().any(|l| l.contains("size: 1.1")),
                "the hidden state crossed"
            );
            assert!(
                rpc_model_mib(&head_log) < 35.0,
                "output.weight is 35.16 MiB"
            );
        }
        Placement::OnWorker => {
            // Still that one file, and no cache miss: a miss rewrites the same name and logs
            // `saved to`.
            assert_eq!(files(&rpc_dir), [expected]);
            assert!(
                !worker_rpc_log.contains("saved to"),
                "the head uploaded a hashed tensor:\n{worker_rpc_log}"
            );
            assert!(
                worker_rpc_log.contains("cache hit") && !worker_rpc_log.contains("cache miss"),
                "{worker_rpc_log}"
            );
            assert!(
                reads.iter().any(|l| l.contains("size: 125.00 KiB")),
                "the logits come from the worker"
            );
            assert!(
                rpc_model_mib(&head_log) >= 35.0,
                "output.weight is 35.16 MiB"
            );
        }
    }
    started.stop().await?;
    Ok(content)
}

/// The `[get_tensor]` lines a prompt of several ubatches adds to the worker's log, for
/// `engine_output_on_head_adds_no_read_per_prompt_ubatch`.
async fn reads_of_a_long_prompt(placement: Placement, size: &str) -> anyhow::Result<usize> {
    let model_path = common::fixture_model_f32();
    let head_extra = ["-b", "16", "-ub", "16"].map(str::to_owned).to_vec();
    let started = start_split(Route::Direct, placement, &model_path, head_extra, 1.0).await?;
    // Two startup reads (the warmup and the probe) can land late.
    tokio::time::sleep(LOG_SETTLES).await;
    let before = started.worker_log();
    // The fixture's context caps at 128 tokens and a prompt reaching it is refused: this leaves room
    // for the chat template, and it is several ubatches.
    started.answer(&"once upon a time ".repeat(16), 1).await?;
    tokio::time::sleep(LOG_SETTLES).await;
    let after = started.worker_log();
    let new = after.strip_prefix(&before).context("the log only grows")?;
    let graphs = new.lines().filter(|l| l.contains("GRAPH_")).count();
    assert!(graphs >= 3, "{placement:?}: {graphs} graphs:\n{new}");
    let reads: Vec<&str> = new.lines().filter(|l| l.contains("[get_tensor]")).collect();
    assert!(
        reads.iter().any(|l| l.contains(size)),
        "{placement:?}: no read of {size}:\n{new}"
    );
    started.stop().await?;
    Ok(reads.len())
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture models once"]
async fn engine_split_internet_loom_serves_through_relay() -> anyhow::Result<()> {
    let on_head = serve_split(Route::Direct, Placement::OnHead).await?;
    let on_worker = serve_split(Route::Direct, Placement::OnWorker).await?;
    assert_eq!(
        on_head, on_worker,
        "the same answer wherever the tensor sits"
    );
    Ok(())
}

/// Review Focus 1: with hole punching impossible, the split still loads and answers over the relay.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture models once"]
async fn engine_split_internet_loom_relay_only_path() -> anyhow::Result<()> {
    serve_split(Route::RelayOnly, Placement::OnHead).await?;
    Ok(())
}

/// A zero-output prompt ubatch has an empty hidden tensor, so keeping the output on the head adds no
/// read per ubatch of a long prompt.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture models once"]
async fn engine_output_on_head_adds_no_read_per_prompt_ubatch() -> anyhow::Result<()> {
    let on_head = reads_of_a_long_prompt(Placement::OnHead, "size: 1.1").await?;
    let on_worker = reads_of_a_long_prompt(Placement::OnWorker, "size: 125.00 KiB").await?;
    println!("reads of the prompt: {on_head} on the head, {on_worker} on the worker");
    assert_eq!(on_head, on_worker);
    Ok(())
}

/// A tied model has no `output.weight`: `^token_embd\.weight$` catches both uses of the embedding.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture models once"]
async fn engine_tied_embeddings_stay_on_the_head() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let tied = tmp.path().join("tied.gguf");
    gguf_without_tensor(&common::fixture_model_f32(), &tied, "output.weight")?;

    let started = start_split(Route::Direct, Placement::OnHead, &tied, Vec::new(), 1.0).await?;
    let on_head = started.answer(PROMPT, ANSWER_TOKENS).await?;
    tokio::time::sleep(LOG_SETTLES).await;
    assert!(!on_head.trim().is_empty(), "{}", started.logs());
    assert!(
        !started.worker_log().contains("size: 125.00 KiB"),
        "logits crossed:\n{}",
        started.logs()
    );
    assert!(
        rpc_model_mib(&started.head_log()) < 35.0,
        "the embedding is 35.16 MiB"
    );
    started.stop().await?;

    let started = start_split(Route::Direct, Placement::OnWorker, &tied, Vec::new(), 1.0).await?;
    let on_worker = started.answer(PROMPT, ANSWER_TOKENS).await?;
    started.stop().await?;
    assert_eq!(
        on_head, on_worker,
        "the same answer wherever the tensor sits"
    );
    Ok(())
}

/// The rule end to end: the head covers the model, so no RPC device loads and the worker stands by.
/// This head runs `alone_cache_args`, so its serving also shows the pinned engine takes those flags.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture models once"]
async fn engine_split_head_that_fits_serves_alone() -> anyhow::Result<()> {
    let model_path = common::fixture_model_f32();
    let started = start_split(
        Route::Direct,
        Placement::OnHead,
        &model_path,
        Vec::new(),
        1.5,
    )
    .await?;
    assert_eq!(
        started.head_runner.status(),
        (LoomState::Serving, Some([0, 5]), true, None),
        "{}",
        started.logs()
    );
    let standing_by = (
        LoomState::Idle,
        None,
        false,
        Some(reasons::STANDING_BY.to_owned()),
    );
    let worker_status = wait_for(
        Duration::from_secs(30),
        async || started.worker_runner.lock().await.status(),
        |s| *s == standing_by,
    )
    .await;
    assert_eq!(worker_status, standing_by, "{}", started.logs());

    assert_eq!(files(&started.rpc_dir), Vec::<String>::new());
    let content = started.answer("Hi", 8).await?;
    assert!(!content.trim().is_empty(), "{}", started.logs());
    let head_log = started.head_log();
    // A log that holds the model's buffers, so "no RPC0" isn't just an empty file.
    assert!(head_log.contains("model buffer size"), "{head_log}");
    assert!(!head_log.contains("RPC0["), "{head_log}");
    started.stop().await?;
    Ok(())
}

/// stories15M has no SWA layers, so the engine turns `--swa-full` off, says so, and serves as before.
/// The flag comes through `head_extra`, not `SHARELOOM_SPLIT_SWA_FULL`: tests in this binary share the
/// process's environment.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the fetched engine; downloads the fixture models once"]
async fn engine_swa_full_is_harmless_on_a_non_swa_model() -> anyhow::Result<()> {
    let model_path = common::fixture_model_f32();
    let head_extra = ["-b", "16", "-ub", "16", "--swa-full"]
        .map(str::to_owned)
        .to_vec();
    let started = start_split(
        Route::Direct,
        Placement::OnHead,
        &model_path,
        head_extra,
        1.0,
    )
    .await?;
    assert_eq!(
        started.head_runner.status(),
        (LoomState::Serving, Some([0, 2]), true, None),
        "one worker holds the last layers:\n{}",
        started.logs()
    );

    let (port, key) = started.head_api();
    let response = chat(port, &key, PROMPT, 4, false).await?;
    assert_eq!(response.status(), 200, "{}", started.logs());
    assert!(
        started
            .head_log()
            .contains("swa_full is not supported by this model, it will be disabled"),
        "the flag never reached the engine:\n{}",
        started.logs()
    );
    started.stop().await?;
    Ok(())
}

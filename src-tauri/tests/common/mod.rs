//! Shared helpers of the ignored engine tests: the fetched engine (`npm run sidecars`) in a flat dir,
//! the fixture models, downloaded once into `src-tauri/target/fixtures/`, and the split test env
//! (`lan_env`).
#![allow(dead_code)] // Each test file uses some of them.

pub mod lan_env;

use std::env::consts::EXE_SUFFIX;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use shareloom_app_lib::runtime::engine::Engine;
use shareloom_app_lib::runtime::models::download_verified;
use tokio_util::sync::CancellationToken;

/// stories15M (Q4_0, 6 layers), pinned to a commit.
pub const FIXTURE_URL: &str = "https://huggingface.co/ggml-org/models-moved/resolve/499bc8821c6b12b4e53c5bffcb21ec206f212d81/tinyllamas/stories15M-q4_0.gguf";
pub const FIXTURE_SHA256: &str = "66967fbece6dbe97886593fdbb73589584927e29119ec31f08090732d1861739";
pub const FIXTURE_SIZE: u64 = 19_077_344;

/// stories15M in F32 (6 layers): its `output.weight` passes the engine's 10 MiB hash threshold.
pub const FIXTURE_F32_URL: &str = "https://huggingface.co/ggml-org/models-moved/resolve/499bc8821c6b12b4e53c5bffcb21ec206f212d81/tinyllamas/stories15M.gguf";
pub const FIXTURE_F32_SHA256: &str =
    "61b50d457809a5194818fd22e6724b456cd7bb9a6264c52c8110684c53f3704a";
pub const FIXTURE_F32_SIZE: u64 = 98_357_920;

/// One download at a time within a test binary.
static FIXTURE: Mutex<()> = Mutex::new(());

/// The verified fixture model, downloaded on first use. Callable from sync and async tests: the
/// download runs on its own thread and runtime.
pub fn fixture_model() -> PathBuf {
    fixture_file("stories15M-q4_0", FIXTURE_URL, FIXTURE_SHA256)
}

/// The verified F32 fixture model, as `fixture_model`.
pub fn fixture_model_f32() -> PathBuf {
    fixture_file("stories15M", FIXTURE_F32_URL, FIXTURE_F32_SHA256)
}

/// `<stem>.gguf` in `target/fixtures/`, downloaded and verified on first use.
fn fixture_file(stem: &str, url: &'static str, sha256: &'static str) -> PathBuf {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("fixtures");
    let dest = dir.join(format!("{stem}.gguf"));
    let _one = FIXTURE.lock().unwrap_or_else(|e| e.into_inner());
    if dest.is_file() {
        return dest;
    }
    let (path, meta) = (dest.clone(), dir.join(format!("{stem}.json")));
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a runtime")
            .block_on(download_verified(
                &reqwest::Client::new(),
                url,
                sha256,
                &path,
                &meta,
                |p| fs4::available_space(p),
                CancellationToken::new(),
                |_, _| {},
            ))
    })
    .join()
    .expect("the download thread")
    .expect("download the fixture model");
    dest
}

/// The fetched engine for this target, copied into `dir` as the bundle lays it out on macOS: both
/// sidecars without the target suffix, and every library next to them.
pub fn fixture_engine(dir: &Path) -> Engine {
    let triple = env!("TAURI_ENV_TARGET_TRIPLE");
    let binaries = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries");
    fs::create_dir_all(dir).expect("create the engine dir");
    let copy = |from: &Path, to: &Path| {
        fs::copy(from, to).unwrap_or_else(|e| {
            panic!(
                "copy {} (run `npm run sidecars -- --target {triple}` first): {e}",
                from.display()
            )
        });
    };
    let server = dir.join(format!("shareloom-llama-server{EXE_SUFFIX}"));
    let rpc = dir.join(format!("shareloom-rpc-server{EXE_SUFFIX}"));
    copy(
        &binaries.join(format!("shareloom-llama-server-{triple}{EXE_SUFFIX}")),
        &server,
    );
    copy(
        &binaries.join(format!("shareloom-rpc-server-{triple}{EXE_SUFFIX}")),
        &rpc,
    );
    for entry in fs::read_dir(binaries.join("lib")).expect("binaries/lib") {
        let entry = entry.expect("a binaries/lib entry");
        copy(&entry.path(), &dir.join(entry.file_name()));
    }
    // `ENGINE` is `<build> <backend>`, written by the fetch script.
    let backend = fs::read_to_string(binaries.join("ENGINE"))
        .ok()
        .and_then(|s| s.split_whitespace().nth(1).map(str::to_owned))
        .unwrap_or_else(|| "cpu".into());
    Engine {
        server,
        rpc,
        lib_dir: dir.to_owned(),
        backend,
    }
}

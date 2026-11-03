//! The llama.cpp engine: the bundled sidecars, the on-demand CUDA pack, and the devices it lists.
//! The bundled sidecars sit next to the app executable; their libraries sit next to them on macOS
//! (`Contents/MacOS`) and in the resource dir's `engine-lib/` on Windows and Linux.

use std::collections::{BTreeMap, HashMap};
use std::env::consts::EXE_SUFFIX;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

use anyhow::{Context, bail, ensure};
use regex::Regex;
use serde::Deserialize;
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use super::models::download_verified;
use super::sidecar;

/// The llama.cpp build every sidecar runs; peers refuse RPC from another build.
pub const ENGINE_BUILD: &str = "b11669";

const LOCK_JSON: &str = include_str!("../../../scripts/sidecars/sidecars.lock.json");
/// The Rust target this app was built for (tauri-build exports it).
const TARGET: &str = env!("TAURI_ENV_TARGET_TRIPLE");
/// `<app data>/engine-cuda/`: the installed CUDA pack.
const CUDA_DIR: &str = "engine-cuda";
/// `<app data>/engine-cuda.dl/`: the CUDA pack's downloads and extraction.
const CUDA_DL_DIR: &str = "engine-cuda.dl";
/// Written last into the pack dir: `<build> cuda`.
const STAMP: &str = "ENGINE";
const LIST_DEVICES_TIMEOUT: Duration = Duration::from_secs(60);

/// The parts of `scripts/sidecars/sidecars.lock.json` the app reads.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lock {
    base: BTreeMap<String, LockEngine>,
    #[serde(default)]
    cuda_packs: BTreeMap<String, Vec<LockAsset>>,
    keep: Vec<String>,
}

#[derive(Deserialize)]
struct LockEngine {
    backend: String,
}

#[derive(Deserialize)]
struct LockAsset {
    asset: String,
    sha256: String,
    size: u64,
}

static LOCK: LazyLock<Lock> =
    LazyLock::new(|| serde_json::from_str(LOCK_JSON).expect("sidecars.lock.json parses"));

/// `--list-devices` output per server binary: it doesn't change while the app runs.
static DEVICES: LazyLock<Mutex<HashMap<PathBuf, Vec<EngineDevice>>>> =
    LazyLock::new(Mutex::default);

/// One llama.cpp engine: its two executables, the dir its libraries and backends load from, and its
/// backend (`metal`, `vulkan`, `cpu` or `cuda`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Engine {
    pub server: PathBuf,
    pub rpc: PathBuf,
    pub lib_dir: PathBuf,
    pub backend: String,
}

/// One `--list-devices` entry, e.g. `MTL0: Apple M5 (12124 MiB, 12123 MiB free)`. An RPC device's
/// name is `RPC<i>` and its description the `host:port` from `--rpc`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineDevice {
    pub name: String,
    pub description: String,
    pub total_mib: u64,
    pub free_mib: u64,
}

impl EngineDevice {
    /// A local GPU (`MTL0`, `Vulkan0`, `CUDA0`): not the CPU, not BLAS, not a remote RPC device.
    pub fn is_accelerator(&self) -> bool {
        !(self.name == "CPU" || self.name == "BLAS" || self.name.starts_with("RPC"))
    }

    pub fn total_gib(&self) -> f64 {
        self.total_mib as f64 / 1024.0
    }
}

/// The device a model runs on: the first accelerator listed. `None` means the CPU only.
pub fn first_accelerator(devices: &[EngineDevice]) -> Option<&EngineDevice> {
    devices.iter().find(|d| d.is_accelerator())
}

impl Engine {
    /// The engine bundled with the app: the sidecars next to the executable, the libraries next to
    /// them on macOS and in `<resource dir>/engine-lib` on Windows and Linux.
    pub fn bundled<R: Runtime>(app: &AppHandle<R>) -> anyhow::Result<Engine> {
        let exe = std::env::current_exe().context("locate the app executable")?;
        let dir = exe
            .parent()
            .context("the app executable has no parent dir")?;
        let lib_dir = if cfg!(target_os = "macos") {
            dir.to_owned()
        } else {
            app.path().resource_dir()?.join("engine-lib")
        };
        Ok(Engine {
            server: dir.join(format!("shareloom-llama-server{EXE_SUFFIX}")),
            rpc: dir.join(format!("shareloom-rpc-server{EXE_SUFFIX}")),
            lib_dir,
            backend: LOCK
                .base
                .get(TARGET)
                .map_or("cpu", |e| e.backend.as_str())
                .to_owned(),
        })
    }

    /// The installed CUDA pack in `<data>/engine-cuda/`, when it is complete (its `ENGINE` stamp is
    /// written last) and of this build.
    pub fn cuda_pack(data_dir: &Path) -> Option<Engine> {
        let dir = data_dir.join(CUDA_DIR);
        let stamp = fs::read_to_string(dir.join(STAMP)).ok()?;
        if stamp.split_whitespace().next() != Some(ENGINE_BUILD) {
            return None;
        }
        let engine = Engine {
            server: dir.join(format!("llama-server{EXE_SUFFIX}")),
            rpc: dir.join(format!("ggml-rpc-server{EXE_SUFFIX}")),
            lib_dir: dir.clone(),
            backend: "cuda".into(),
        };
        (engine.server.is_file() && engine.rpc.is_file()).then_some(engine)
    }

    /// The devices this engine can use (`llama-server --list-devices`), cached after the first
    /// successful run.
    pub async fn devices(&self) -> anyhow::Result<Vec<EngineDevice>> {
        let mut cache = DEVICES.lock().await;
        if let Some(devices) = cache.get(&self.server) {
            return Ok(devices.clone());
        }
        let mut command = tokio::process::Command::new(&self.server);
        command
            .arg("--list-devices")
            .env_clear()
            .envs(sidecar::engine_env(self, sidecar::inherited_env()))
            .current_dir(&self.lib_dir)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        sidecar::no_window(&mut command);
        let output = tokio::time::timeout(LIST_DEVICES_TIMEOUT, command.output())
            .await
            .context("--list-devices timed out")?
            .with_context(|| format!("run {}", self.server.display()))?;
        ensure!(
            output.status.success(),
            "--list-devices failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        );
        let devices = parse_devices(&String::from_utf8_lossy(&output.stdout));
        cache.insert(self.server.clone(), devices.clone());
        Ok(devices)
    }
}

/// The device lines of `--list-devices` (after `Available devices:`); every other line, `(none)`
/// included, is ignored.
pub fn parse_devices(stdout: &str) -> Vec<EngineDevice> {
    static LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s+(\S+): (.*) \((\d+) MiB, (\d+) MiB free\)$").expect("a valid regex")
    });
    stdout
        .lines()
        .filter_map(|line| {
            let caps = LINE.captures(line.trim_end_matches('\r'))?;
            Some(EngineDevice {
                name: caps[1].to_owned(),
                description: caps[2].to_owned(),
                total_mib: caps[3].parse().ok()?,
                free_mib: caps[4].parse().ok()?,
            })
        })
        .collect()
}

/// Whether to fetch the CUDA pack: only on x64 Windows and Linux, when it isn't installed yet and
/// the bundled engine sees an NVIDIA card (`Vulkan0: NVIDIA …`).
pub fn wants_cuda_pack(devices: &[EngineDevice], target: &str, pack_present: bool) -> bool {
    !pack_present
        && matches!(
            target,
            "x86_64-pc-windows-msvc" | "x86_64-unknown-linux-gnu"
        )
        && devices.iter().any(|d| d.description.contains("NVIDIA"))
}

/// Installs the CUDA pack into `<data>/engine-cuda/` unless it is already there: downloads both of
/// the lock's archives for this target (verified, resumable) into `<data>/engine-cuda.dl/`, extracts
/// them and keeps the engine and its libraries. `on_progress(done, total)` covers both archives.
/// On failure the caller keeps using the bundled engine.
pub async fn ensure_cuda_pack(
    data_dir: &Path,
    client: &reqwest::Client,
    cancel: CancellationToken,
    on_progress: impl Fn(u64, u64) + Send + Sync,
) -> anyhow::Result<()> {
    if Engine::cuda_pack(data_dir).is_some() {
        return Ok(());
    }
    let Some(assets) = LOCK.cuda_packs.get(TARGET) else {
        bail!("no CUDA pack for {TARGET}");
    };
    let dl = data_dir.join(CUDA_DL_DIR);
    let total: u64 = assets.iter().map(|a| a.size).sum();
    let mut done_before = 0;
    let mut archives = Vec::with_capacity(assets.len());
    for asset in assets {
        let dest = dl.join(&asset.asset);
        // `download_verified` renames to `dest` only after the hash matched.
        if !dest.is_file() {
            let url = format!(
                "https://github.com/ggml-org/llama.cpp/releases/download/{ENGINE_BUILD}/{}",
                asset.asset
            );
            let offset = done_before;
            download_verified(
                client,
                &url,
                &asset.sha256,
                &dest,
                &dl.join(format!("{}.json", asset.asset)),
                |p| fs4::available_space(p),
                cancel.clone(),
                |done, _| on_progress(offset + done, total),
            )
            .await?;
        }
        done_before += asset.size;
        on_progress(done_before, total);
        archives.push(dest);
    }
    let data_dir = data_dir.to_owned();
    tokio::task::spawn_blocking(move || install_pack(&dl, &archives, &data_dir)).await?
}

/// Extracts `archives` (in `dl`) and installs the kept files as `<data>/engine-cuda/`, writing its
/// `ENGINE` stamp last, then removes `dl`.
fn install_pack(dl: &Path, archives: &[PathBuf], data_dir: &Path) -> anyhow::Result<()> {
    let keep = LOCK
        .keep
        .iter()
        .map(|k| Regex::new(k))
        .collect::<Result<Vec<_>, _>>()?;
    let server = format!("llama-server{EXE_SUFFIX}");
    let rpc = format!("ggml-rpc-server{EXE_SUFFIX}");
    let out = dl.join("engine");
    remove_dir(&out)?;
    fs::create_dir_all(&out)?;
    for (i, archive) in archives.iter().enumerate() {
        let tmp = dl.join(format!("x{i}"));
        remove_dir(&tmp)?;
        fs::create_dir_all(&tmp)?;
        untar(archive, &tmp)?;
        let root = archive_root(&tmp)?;
        let mut kept = Vec::new();
        for entry in fs::read_dir(&root)? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            if name == server || name == rpc || keep.iter().any(|re| re.is_match(&name)) {
                kept.push(name);
            }
        }
        for name in one_per_file(&root, kept)? {
            // Follows symlinks: the output is one regular file per library.
            fs::copy(root.join(&name), out.join(&name))
                .with_context(|| format!("copy {name} out of {}", archive.display()))?;
        }
        remove_dir(&tmp)?;
    }
    ensure!(
        out.join(&server).is_file() && out.join(&rpc).is_file(),
        "the CUDA pack has no {server} or {rpc}"
    );
    let dest = data_dir.join(CUDA_DIR);
    remove_dir(&dest)?;
    fs::rename(&out, &dest)?;
    fs::write(dest.join(STAMP), format!("{ENGINE_BUILD} cuda\n"))?;
    remove_dir(dl)?;
    Ok(())
}

fn remove_dir(dir: &Path) -> io::Result<()> {
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// `tar -xf <archive> -C <into>`. On Windows the system's bsdtar, which reads `.zip`; a GNU tar on
/// `PATH` doesn't.
fn untar(archive: &Path, into: &Path) -> anyhow::Result<()> {
    let tar = if cfg!(windows) {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        Path::new(&root).join("System32").join("tar.exe")
    } else {
        PathBuf::from("tar")
    };
    let mut command = std::process::Command::new(&tar);
    command
        .arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(into)
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let output = command
        .output()
        .with_context(|| format!("run {}", tar.display()))?;
    ensure!(
        output.status.success(),
        "{} -xf {} failed: {}",
        tar.display(),
        archive.display(),
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
}

/// The archive's root: its single top-level dir (`llama-b11669/`) when it has one, else the dir.
fn archive_root(dir: &Path) -> io::Result<PathBuf> {
    let entries = fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
    if let [only] = entries.as_slice()
        && only.file_type()?.is_dir()
    {
        return Ok(only.path());
    }
    Ok(dir.to_owned())
}

/// One name per file: a symlink chain (`libX.so -> libX.so.0 -> libX.so.0.9.1`) keeps its SONAME
/// (`libX.so.0`), any other group its shortest name.
fn one_per_file(root: &Path, names: Vec<String>) -> io::Result<Vec<String>> {
    static SONAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\.so\.\d+$").expect("a valid regex"));
    let mut groups: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
    for name in names {
        groups
            .entry(fs::canonicalize(root.join(&name))?)
            .or_default()
            .push(name);
    }
    Ok(groups
        .into_values()
        .filter_map(|mut group| {
            group.sort_by_key(|n| (n.len(), n.clone()));
            group
                .iter()
                .find(|n| SONAME.is_match(n))
                .or(group.first())
                .cloned()
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const METAL: &str = include_str!("../../tests/fixtures/list-devices-metal.txt");
    const VULKAN_RPC: &str = include_str!("../../tests/fixtures/list-devices-vulkan-rpc.txt");
    const NONE: &str = include_str!("../../tests/fixtures/list-devices-none.txt");

    fn device(name: &str, description: &str) -> EngineDevice {
        EngineDevice {
            name: name.into(),
            description: description.into(),
            total_mib: 8192,
            free_mib: 8000,
        }
    }

    #[test]
    fn engine_build_matches_lock() {
        let lock: serde_json::Value = serde_json::from_str(LOCK_JSON).unwrap();
        assert_eq!(lock["build"], ENGINE_BUILD);
    }

    #[test]
    fn parse_devices_reads_metal_vulkan_rpc_and_none() {
        let metal = parse_devices(METAL);
        assert_eq!(metal.len(), 2);
        assert_eq!(metal[0].name, "MTL0");
        assert_eq!(metal[0].description, "Apple M2 Max");
        assert_eq!(metal[0].total_mib, 49152);
        assert_eq!(metal[0].free_mib, 49151);
        assert_eq!(metal[1].name, "BLAS");
        assert!(metal[0].is_accelerator());
        assert!(!metal[1].is_accelerator());

        let vulkan = parse_devices(VULKAN_RPC);
        let names: Vec<&str> = vulkan.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["Vulkan0", "RPC0", "RPC1"]);
        assert_eq!(vulkan[0].description, "NVIDIA GeForce RTX 4070");
        let rpc0 = vulkan.iter().find(|d| d.name == "RPC0").unwrap();
        assert_eq!(rpc0.description, "127.0.0.1:50060");
        assert_eq!((rpc0.total_mib, rpc0.free_mib), (12124, 12123));
        assert!(vulkan[0].is_accelerator());
        assert!(!rpc0.is_accelerator());

        assert!(parse_devices(NONE).is_empty());
        assert!(parse_devices("Available devices:\n  (none)\n").is_empty());
        // Windows prints CRLF.
        assert_eq!(parse_devices(&METAL.replace('\n', "\r\n")), metal);
    }

    #[test]
    fn is_accelerator_excludes_cpu_blas_and_rpc() {
        for name in ["MTL0", "Vulkan0", "CUDA0", "Vulkan1"] {
            assert!(device(name, "x").is_accelerator(), "{name}");
        }
        for name in ["CPU", "BLAS", "RPC0", "RPC12"] {
            assert!(!device(name, "x").is_accelerator(), "{name}");
        }
    }

    #[test]
    fn wants_cuda_pack_only_for_nvidia_on_win_linux_x64() {
        let nvidia = parse_devices(VULKAN_RPC);
        let amd = [device("Vulkan0", "AMD Radeon RX 7800 XT")];
        for target in ["x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu"] {
            assert!(wants_cuda_pack(&nvidia, target, false), "{target}");
            assert!(
                !wants_cuda_pack(&nvidia, target, true),
                "{target}: already present"
            );
            assert!(!wants_cuda_pack(&amd, target, false), "{target}: no NVIDIA");
            assert!(!wants_cuda_pack(&[], target, false), "{target}: no device");
        }
        for target in [
            "aarch64-apple-darwin",
            "aarch64-unknown-linux-gnu",
            "aarch64-pc-windows-msvc",
        ] {
            assert!(!wants_cuda_pack(&nvidia, target, false), "{target}");
        }
    }

    #[test]
    fn cuda_pack_needs_both_executables_and_this_build_stamp() {
        let data = tempfile::tempdir().unwrap();
        assert_eq!(Engine::cuda_pack(data.path()), None);
        let dir = data.path().join("engine-cuda");
        fs::create_dir_all(&dir).unwrap();
        let server = dir.join(format!("llama-server{EXE_SUFFIX}"));
        let rpc = dir.join(format!("ggml-rpc-server{EXE_SUFFIX}"));
        fs::write(&server, "").unwrap();
        fs::write(&rpc, "").unwrap();
        // No `ENGINE`: an unfinished install.
        assert_eq!(Engine::cuda_pack(data.path()), None);
        fs::write(dir.join("ENGINE"), "b1 cuda\n").unwrap();
        assert_eq!(Engine::cuda_pack(data.path()), None, "another build");
        fs::write(dir.join("ENGINE"), format!("{ENGINE_BUILD} cuda\n")).unwrap();
        assert_eq!(
            Engine::cuda_pack(data.path()),
            Some(Engine {
                server,
                rpc: rpc.clone(),
                lib_dir: dir,
                backend: "cuda".into(),
            })
        );
        fs::remove_file(rpc).unwrap();
        assert_eq!(Engine::cuda_pack(data.path()), None);
    }

    /// Runs `tar` the way the test archives need it.
    #[cfg(unix)]
    fn tar_czf(archive: &Path, dir: &Path, entry: &str) {
        let status = std::process::Command::new("tar")
            .arg("-czf")
            .arg(archive)
            .arg("-C")
            .arg(dir)
            .arg(entry)
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[cfg(unix)]
    #[test]
    fn install_pack_keeps_the_engine_and_one_file_per_chain() {
        use std::os::unix::fs::symlink;

        let work = tempfile::tempdir().unwrap();
        // The engine archive: one top-level `llama-b11669/` dir, a library chain, and files to drop.
        let a = work.path().join("a");
        let top = a.join(format!("llama-{ENGINE_BUILD}"));
        fs::create_dir_all(&top).unwrap();
        for name in [
            "llama-server",
            "ggml-rpc-server",
            "llama-cli",
            "LICENSE",
            "README.md",
        ] {
            fs::write(top.join(name), name).unwrap();
        }
        fs::write(top.join("libggml-cuda.so.0.9.1"), "cuda").unwrap();
        symlink("libggml-cuda.so.0.9.1", top.join("libggml-cuda.so.0")).unwrap();
        symlink("libggml-cuda.so.0", top.join("libggml-cuda.so")).unwrap();
        // The runtime archive: flat.
        let b = work.path().join("b");
        fs::create_dir_all(&b).unwrap();
        fs::write(b.join("libcudart.so.12.8.90"), "cudart").unwrap();
        symlink("libcudart.so.12.8.90", b.join("libcudart.so.12")).unwrap();
        symlink("libcudart.so.12", b.join("libcudart.so")).unwrap();

        let data = work.path().join("data");
        let dl = data.join("engine-cuda.dl");
        fs::create_dir_all(&dl).unwrap();
        let archives = [dl.join("a.tar.gz"), dl.join("b.tar.gz")];
        tar_czf(&archives[0], &a, &format!("llama-{ENGINE_BUILD}"));
        tar_czf(&archives[1], &b, ".");

        install_pack(&dl, &archives, &data).unwrap();

        let dir = data.join("engine-cuda");
        let mut names: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                "ENGINE",
                "LICENSE",
                "ggml-rpc-server",
                "libcudart.so.12",
                "libggml-cuda.so.0",
                "llama-server"
            ]
        );
        assert_eq!(
            fs::read_to_string(dir.join("libggml-cuda.so.0")).unwrap(),
            "cuda"
        );
        assert!(
            !fs::symlink_metadata(dir.join("libcudart.so.12"))
                .unwrap()
                .is_symlink()
        );
        assert_eq!(
            fs::read_to_string(dir.join("ENGINE")).unwrap(),
            format!("{ENGINE_BUILD} cuda\n")
        );
        assert!(!dl.exists(), "the download dir is removed");
        assert_eq!(Engine::cuda_pack(&data).unwrap().lib_dir, dir);
    }

    #[cfg(unix)]
    #[test]
    fn install_pack_without_an_engine_fails_and_installs_nothing() {
        let work = tempfile::tempdir().unwrap();
        let b = work.path().join("b");
        fs::create_dir_all(&b).unwrap();
        fs::write(b.join("libcudart.so.12"), "cudart").unwrap();
        let data = work.path().join("data");
        let dl = data.join("engine-cuda.dl");
        fs::create_dir_all(&dl).unwrap();
        let archive = dl.join("b.tar.gz");
        tar_czf(&archive, &b, ".");

        assert!(install_pack(&dl, &[archive], &data).is_err());
        assert!(!data.join("engine-cuda").exists());
        assert_eq!(Engine::cuda_pack(&data), None);
    }
}

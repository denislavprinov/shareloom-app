//! What `machine_probe` reports about this machine: the spec's `MachineSnapshot` without `speed` and
//! `appVersion`. The memory limit follows the webview's rule (`src/checks/memory.ts`) exactly, except
//! after a failed device list, which keeps the older rule of `usable_model_memory_gb`.

use std::path::Path;
use std::sync::Arc;

use serde::Serialize;
use sysinfo::{CpuRefreshKind, Disks, MemoryRefreshKind, RefreshKind, System};
use tauri::{AppHandle, Runtime, State};

use super::gpu::{self, GpuInfo};
use super::{disk, identity};
use crate::error::CommandError;
use crate::lan::netid::current_network;
use crate::runtime::engine::{EngineDevice, first_accelerator};

pub(super) const APPLE_FACTOR: f64 = 0.75;
const RAM_FACTOR: f64 = 0.6;
/// The share of the RAM a machine's limit can take.
const LIMIT_FACTOR: f64 = 0.8;
const GIB: f64 = (1u64 << 30) as f64;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub machine_id: String,
    pub name: String,
    pub os: String, // "macos" | "windows" | "linux" (std::env::consts::OS)
    pub os_version: String,
    pub cpu_model: String,
    pub cpu_cores: u32,
    pub gpu_model: Option<String>,
    #[serde(rename = "vramGB")]
    pub vram_gb: Option<f64>,
    pub unified_memory: bool,
    #[serde(rename = "ramGB")]
    pub ram_gb: f64,
    #[serde(rename = "usableModelMemoryGB")]
    pub usable_model_memory_gb: f64,
    #[serde(rename = "freeDiskGB")]
    pub free_disk_gb: f64,
    pub network_id: Option<String>,
    pub network_name: Option<String>,
}

/// Waits for the engine's device list, up to 60 s while the engine is wedged: answering early with
/// the older rule could stamp a write-once amount above the real limit. A listed result also sets the
/// core's limit, because a failure isn't cached and this can succeed after `Runtime::start`'s one try.
#[tauri::command]
pub async fn machine_probe<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Arc<crate::runtime::Runtime>>,
) -> Result<ProbeResult, CommandError> {
    let id = identity::load_or_create(&app)?;
    let dir = disk::model_dir(&app)?;
    let listed = match state.engine_devices().await {
        Ok(devices) => Some(devices),
        Err(e) => {
            log::warn!("engine devices: {e:#}");
            None
        }
    };
    let is_listed = listed.is_some();
    let probe = tauri::async_runtime::spawn_blocking(move || {
        collect(&id.machine_id, &dir, listed.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?;
    if is_listed {
        state.set_memory_limit(probe.usable_model_memory_gb);
    }
    Ok(probe)
}

/// Probes this machine, measuring free disk space where `model_dir` is. `listed` is the engine's
/// device list, `None` when it failed. Blocking: it runs subprocesses (`system_profiler`, the network
/// lookup) and loads NVML.
pub fn collect(machine_id: &str, model_dir: &Path, listed: Option<&[EngineDevice]>) -> ProbeResult {
    let sys = System::new_with_specifics(
        RefreshKind::nothing()
            .with_cpu(CpuRefreshKind::nothing())
            .with_memory(MemoryRefreshKind::nothing().with_ram()),
    );
    let os = std::env::consts::OS;
    let cpu_model = sys
        .cpus()
        .first()
        .map(|cpu| cpu.brand().trim().to_owned())
        .unwrap_or_default();
    let cpu_cores = System::physical_core_count()
        .filter(|&n| n > 0)
        .unwrap_or(sys.cpus().len());
    let ram_gb = gib_rounded(sys.total_memory());
    let (gpu, limit_gb) = gpu_and_limit(gpu::detect(ram_gb), ram_gb, listed);
    let gpu_model = gpu
        .model
        .or_else(|| gpu.unified.then(|| format!("{cpu_model} GPU")));
    let disks: Vec<_> = Disks::new_with_refreshed_list()
        .iter()
        .map(|d| (d.mount_point().to_path_buf(), d.available_space()))
        .collect();
    let free_disk_gb =
        disk::free_space_for(model_dir, &disks).map_or(0.0, |bytes| round1(bytes as f64 / GIB));
    let (network_id, network_name) = current_network();
    ProbeResult {
        machine_id: machine_id.to_owned(),
        name: device_name(),
        os: os.to_owned(),
        os_version: os_version_label(os, System::long_os_version()),
        cpu_model,
        cpu_cores: u32::try_from(cpu_cores).unwrap_or(u32::MAX),
        gpu_model,
        vram_gb: gpu.vram_gb,
        unified_memory: gpu.unified,
        ram_gb,
        usable_model_memory_gb: limit_gb,
        free_disk_gb,
        network_id,
        network_name,
    }
}

/// The GPU to report and the machine's limit, from what `detect` found and the engine's device list
/// (`None`: it failed, and NVML's VRAM stands in for the accelerator in the limit only).
fn gpu_and_limit(gpu: GpuInfo, ram_gb: f64, listed: Option<&[EngineDevice]>) -> (GpuInfo, f64) {
    match listed {
        Some(devices) => {
            let accel = first_accelerator(devices);
            let limit = memory_limit_gb(ram_gb, accel, gpu.unified, false);
            (gpu::with_accelerator(gpu, accel), limit)
        }
        None => {
            let nvml = gpu.vram_gb.map(|gb| {
                let mib = (gb * 1024.0).round() as u64;
                EngineDevice {
                    name: "NVML".into(),
                    description: String::new(),
                    total_mib: mib,
                    free_mib: mib,
                }
            });
            let limit = memory_limit_gb(ram_gb, nvml.as_ref(), gpu.unified, true);
            (gpu, limit)
        }
    }
}

/// The name people gave the machine ("Mira's MacBook Pro"), else its host name.
fn device_name() -> String {
    whoami::devicename()
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| System::host_name().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "This machine".to_owned())
}

/// Bytes to the nearest whole GiB: a 16 GB machine that reports 15.6 GiB counts as 16.
pub fn gib_rounded(bytes: u64) -> f64 {
    (bytes as f64 / GIB).round()
}

pub fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// Rounds to 0.001 first, then floors to 0.1, as `floorTenth` in `src/checks/memory.ts`: a bare floor
/// turns `0.6 × 36` (21.599999999999998) into 21.5.
pub(super) fn floor_tenth(x: f64) -> f64 {
    ((x * 1000.0).round() / 100.0).floor() / 10.0
}

/// The machine's memory limit, floored to 0.1 GB. A Mac: `0.8 × RAM`, capped at the accelerator's
/// total; a PC with an accelerator: its total; none: `0.8 × RAM`. An accelerator too small to hold a
/// tenth of a GB counts as none, because the limit is never 0. With `list_failed`, `accel` is NVML's
/// VRAM, if any, and the older rule of `usable_model_memory_gb` applies. GiB against the catalogue's
/// decimal `memoryGB` makes this about 7% conservative, which is accepted.
pub fn memory_limit_gb(
    ram_gb: f64,
    accel: Option<&EngineDevice>,
    unified: bool,
    list_failed: bool,
) -> f64 {
    let total_gib = accel
        .map(EngineDevice::total_gib)
        .filter(|&gib| floor_tenth(gib) > 0.0);
    if list_failed {
        return usable_model_memory_gb(ram_gb, total_gib, unified);
    }
    let share = LIMIT_FACTOR * ram_gb;
    floor_tenth(match total_gib {
        Some(gib) if unified => gib.min(share),
        Some(gib) => gib,
        None => share,
    })
}

/// Apple Silicon: `0.75 × RAM`; an NVIDIA GPU: its VRAM; otherwise `0.6 × RAM`. Floored to 0.1 GB.
/// The limit when the engine's device list failed, and the seed until it answers.
pub fn usable_model_memory_gb(ram_gb: f64, vram_gb: Option<f64>, unified: bool) -> f64 {
    if unified {
        floor_tenth(APPLE_FACTOR * ram_gb)
    } else if let Some(vram) = vram_gb.filter(|&vram| vram > 0.0) {
        floor_tenth(vram)
    } else {
        floor_tenth(RAM_FACTOR * ram_gb)
    }
}

/// sysinfo's long OS version with the OS name spelled the usual way ("MacOS 15.4" → "macOS 15.4");
/// just the OS name when there's none.
pub fn os_version_label(family: &str, long: Option<String>) -> String {
    let name = match family {
        "macos" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        other => other,
    };
    let Some(long) = long.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) else {
        return name.to_owned();
    };
    match long.get(..name.len()) {
        Some(head) if head.eq_ignore_ascii_case(name) => format!("{name}{}", &long[name.len()..]),
        _ => long,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gib_rounding() {
        assert_eq!(gib_rounded(38_654_705_664), 36.0);
        assert_eq!(gib_rounded(16_756_838_400), 16.0);
        assert_eq!(gib_rounded(25_757_220_864), 24.0);
    }

    #[test]
    fn usable_apple() {
        assert_eq!(usable_model_memory_gb(36.0, Some(27.0), true), 27.0);
    }

    #[test]
    fn usable_gpu() {
        assert_eq!(usable_model_memory_gb(64.0, Some(24.0), false), 24.0);
    }

    #[test]
    fn usable_cpu_only() {
        assert_eq!(usable_model_memory_gb(32.0, None, false), 19.2);
        assert_eq!(usable_model_memory_gb(20.0, None, false), 12.0);
        assert_eq!(usable_model_memory_gb(3.0, None, false), 1.8);
    }

    fn device(name: &str, total_mib: u64) -> EngineDevice {
        EngineDevice {
            name: name.into(),
            description: format!("{name} card"),
            total_mib,
            free_mib: total_mib,
        }
    }

    #[test]
    fn limit_rules() {
        let limit = |ram, mib, unified| {
            let accel = device("X0", mib);
            memory_limit_gb(ram, Some(&accel), unified, false)
        };
        // A Mac: 80% of the RAM, capped at what Metal says.
        assert_eq!(limit(36.0, 27648, true), 27.0);
        assert_eq!(limit(16.0, 12124, true), 11.8);
        assert_eq!(limit(16.0, 16384, true), 12.8);
        // A PC with an accelerator: its total, whatever the RAM.
        assert_eq!(limit(64.0, 8192, false), 8.0);
        assert_eq!(limit(16.0, 24576, false), 24.0);
        // No accelerator: 80% of the RAM.
        assert_eq!(memory_limit_gb(16.0, None, false, false), 12.8);
        assert_eq!(memory_limit_gb(16.0, None, true, false), 12.8);
        // One too small to hold a tenth of a GB counts as none, or the limit would be 0.
        assert_eq!(limit(16.0, 0, false), 12.8);
        assert_eq!(limit(16.0, 64, true), 12.8);
        // The list failed: today's rule.
        assert_eq!(memory_limit_gb(16.0, None, false, true), 9.6);
        assert_eq!(memory_limit_gb(16.0, None, true, true), 12.0);
        let nvml = device("NVML", 24576);
        assert_eq!(memory_limit_gb(64.0, Some(&nvml), false, true), 24.0);
    }

    #[test]
    fn a_listed_device_sets_the_limit_and_the_gpu() {
        let mac = GpuInfo {
            model: None,
            vram_gb: Some(12.0),
            unified: true,
        };
        // BLAS lists first here and at 0 MiB, and a second card doesn't count.
        let listed = [device("BLAS", 0), device("MTL0", 12124), device("X1", 4096)];
        let (gpu, limit) = gpu_and_limit(mac.clone(), 16.0, Some(&listed));
        assert_eq!(limit, 11.8);
        assert_eq!(gpu.vram_gb, Some(11.8));
        assert_eq!(gpu.model.as_deref(), Some("MTL0 card"));

        // Nothing to accelerate: 80% of the RAM, and the GPU stays as `detect` found it.
        let (gpu, limit) = gpu_and_limit(GpuInfo::default(), 16.0, Some(&[device("CPU", 16384)]));
        assert_eq!(limit, 12.8);
        assert_eq!(gpu, GpuInfo::default());
    }

    #[test]
    fn a_failed_list_keeps_todays_rule_and_the_detected_gpu() {
        let nvidia = GpuInfo {
            model: Some("NVIDIA GeForce RTX 4090".into()),
            vram_gb: Some(24.0),
            unified: false,
        };
        assert_eq!(
            gpu_and_limit(nvidia.clone(), 64.0, None),
            (nvidia.clone(), 24.0)
        );
        let mac = GpuInfo {
            model: None,
            vram_gb: Some(12.0),
            unified: true,
        };
        assert_eq!(gpu_and_limit(mac.clone(), 16.0, None), (mac.clone(), 12.0));
        assert_eq!(
            gpu_and_limit(GpuInfo::default(), 16.0, None),
            (GpuInfo::default(), 9.6)
        );
    }

    #[test]
    fn os_labels() {
        assert_eq!(
            os_version_label("macos", Some("MacOS 15.4".into())),
            "macOS 15.4"
        );
        assert_eq!(os_version_label("linux", None), "Linux");
    }

    // Plan 1's memory.test.ts vectors.
    #[test]
    fn usable_floors_like_the_webview() {
        assert_eq!(usable_model_memory_gb(36.0, None, false), 21.6);
        assert_eq!(usable_model_memory_gb(18.0, None, false), 10.8);
        assert_eq!(usable_model_memory_gb(15.999, None, false), 9.5);
    }

    #[test]
    fn probe_result_json_keys() {
        let sample = ProbeResult {
            machine_id: "m".into(),
            name: "Mira's MacBook Pro".into(),
            os: "macos".into(),
            os_version: "macOS 26.6.2 Tahoe".into(),
            cpu_model: "Apple M3 Pro".into(),
            cpu_cores: 12,
            gpu_model: Some("Apple M3 Pro, 18-core GPU".into()),
            vram_gb: Some(27.0),
            unified_memory: true,
            ram_gb: 36.0,
            usable_model_memory_gb: 27.0,
            free_disk_gb: 412.3,
            network_id: None,
            network_name: None,
        };
        let value = serde_json::to_value(sample).unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        let mut expected = vec![
            "machineId",
            "name",
            "os",
            "osVersion",
            "cpuModel",
            "cpuCores",
            "gpuModel",
            "vramGB",
            "unifiedMemory",
            "ramGB",
            "usableModelMemoryGB",
            "freeDiskGB",
            "networkId",
            "networkName",
        ];
        expected.sort_unstable();
        assert_eq!(keys, expected);
    }
}

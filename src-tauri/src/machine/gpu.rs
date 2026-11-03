//! The GPU the probe counts: what the OS says (Apple Silicon's unified memory, NVIDIA through NVML),
//! then the accelerator the engine lists, which also covers AMD and Intel. With no device list, any
//! other GPU, or NVML failing to load, reports no GPU, and the machine uses the CPU-only memory rule.

use crate::runtime::engine::EngineDevice;

/// `model: None` with `unified: true` means Apple Silicon whose name `system_profiler` didn't give.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GpuInfo {
    pub model: Option<String>,
    pub vram_gb: Option<f64>,
    pub unified: bool,
}

/// Apple Silicon: the GPU shares RAM, and `0.75 × RAM` of it is usable for models.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub fn detect(ram_gb: f64) -> GpuInfo {
    use std::process::Command;
    use std::time::Duration;

    use super::probe::{APPLE_FACTOR, floor_tenth};
    use crate::lan::netid::run_with_timeout;

    let profiler = run_with_timeout(
        Command::new("system_profiler").args(["SPDisplaysDataType", "-json"]),
        Duration::from_secs(5),
    );
    GpuInfo {
        model: profiler.as_deref().and_then(apple_gpu_label),
        vram_gb: Some(floor_tenth(APPLE_FACTOR * ram_gb)),
        unified: true,
    }
}

#[cfg(any(windows, target_os = "linux"))]
pub fn detect(_ram_gb: f64) -> GpuInfo {
    nvidia().unwrap_or_default()
}

#[cfg(not(any(
    windows,
    target_os = "linux",
    all(target_os = "macos", target_arch = "aarch64")
)))]
pub fn detect(_ram_gb: f64) -> GpuInfo {
    GpuInfo::default()
}

/// `gpu` with the memory of the accelerator the engine listed, and its name when the OS gave none.
/// `accel` is a listed device, never one made up from NVML's figure after a failed list.
pub fn with_accelerator(gpu: GpuInfo, accel: Option<&EngineDevice>) -> GpuInfo {
    let Some(accel) = accel else {
        return gpu;
    };
    GpuInfo {
        model: gpu.model.or_else(|| Some(accel.description.clone())),
        vram_gb: Some(super::probe::floor_tenth(accel.total_gib())),
        unified: gpu.unified,
    }
}

/// The NVIDIA VRAM, for what can't wait on `detect`, which runs `system_profiler` on a Mac.
#[cfg(any(windows, target_os = "linux"))]
pub fn nvml_vram_gb() -> Option<f64> {
    nvidia().and_then(|g| g.vram_gb)
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn nvml_vram_gb() -> Option<f64> {
    None
}

/// Every NVIDIA device's name and total memory; `None` without a driver or a device.
#[cfg(any(windows, target_os = "linux"))]
fn nvidia() -> Option<GpuInfo> {
    use nvml_wrapper::Nvml;

    let nvml = Nvml::init();
    // Some distributions ship only the unversioned name.
    #[cfg(target_os = "linux")]
    let nvml = nvml.or_else(|_| {
        Nvml::builder()
            .lib_path(std::ffi::OsStr::new("libnvidia-ml.so"))
            .init()
    });
    let nvml = nvml.ok()?;
    let mut names = Vec::new();
    let mut total = 0u64;
    for index in 0..nvml.device_count().ok()? {
        let device = nvml.device_by_index(index).ok()?;
        names.push(device.name().ok()?);
        total += device.memory_info().ok()?.total;
    }
    if names.is_empty() {
        return None;
    }
    Some(GpuInfo {
        model: Some(nvidia_label(&names)),
        vram_gb: Some(super::probe::gib_rounded(total)),
        unified: false,
    })
}

/// `"Apple M3 Pro, 18-core GPU"` from `system_profiler SPDisplaysDataType -json`, without the core
/// count when it's missing; `None` without a GPU model.
pub fn apple_gpu_label(profiler_json: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(profiler_json).ok()?;
    json.get("SPDisplaysDataType")?
        .as_array()?
        .iter()
        .find_map(|gpu| {
            let model = gpu.get("sppci_model")?.as_str()?.trim();
            if model.is_empty() {
                return None;
            }
            let cores = gpu
                .get("sppci_cores")
                .and_then(|c| c.as_str())
                .map(str::trim)
                .filter(|c| !c.is_empty());
            Some(match cores {
                Some(cores) => format!("{model}, {cores}-core GPU"),
                None => model.to_owned(),
            })
        })
}

/// `"2× NVIDIA GeForce RTX 3090"` for identical cards, `"A + B"` for different ones.
pub fn nvidia_label(names: &[String]) -> String {
    match names {
        [first, rest @ ..] if !rest.is_empty() && rest.iter().all(|n| n == first) => {
            format!("{}× {first}", names.len())
        }
        _ => names.join(" + "),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apple_label() {
        assert_eq!(
            apple_gpu_label(
                r#"{"SPDisplaysDataType":[{"sppci_model":"Apple M3 Pro","sppci_cores":"18"}]}"#
            ),
            Some("Apple M3 Pro, 18-core GPU".into())
        );
        assert_eq!(
            apple_gpu_label(r#"{"SPDisplaysDataType":[{"sppci_model":"Apple M3 Pro"}]}"#),
            Some("Apple M3 Pro".into())
        );
        assert_eq!(apple_gpu_label("{}"), None);
    }

    #[test]
    fn probe_reports_the_accelerator() {
        let amd = EngineDevice {
            name: "Vulkan0".into(),
            description: "AMD Radeon RX 7800 XT".into(),
            total_mib: 8192,
            free_mib: 8000,
        };
        // AMD and Intel used to read as "no GPU".
        assert_eq!(
            with_accelerator(GpuInfo::default(), Some(&amd)),
            GpuInfo {
                model: Some("AMD Radeon RX 7800 XT".into()),
                vram_gb: Some(8.0),
                unified: false,
            }
        );

        // What the OS calls it stays; the memory is the engine's.
        let mac = GpuInfo {
            model: Some("Apple M5, 10-core GPU".into()),
            vram_gb: Some(12.0),
            unified: true,
        };
        let mtl = EngineDevice {
            name: "MTL0".into(),
            description: "Apple M5".into(),
            total_mib: 12124,
            free_mib: 12123,
        };
        assert_eq!(
            with_accelerator(mac.clone(), Some(&mtl)),
            GpuInfo {
                model: Some("Apple M5, 10-core GPU".into()),
                vram_gb: Some(11.8),
                unified: true,
            }
        );

        assert_eq!(with_accelerator(mac.clone(), None), mac);
    }

    #[test]
    fn nvidia_labels() {
        assert_eq!(
            nvidia_label(&vec!["NVIDIA GeForce RTX 3090".to_owned(); 2]),
            "2× NVIDIA GeForce RTX 3090"
        );
        assert_eq!(nvidia_label(&["A".into(), "B".into()]), "A + B");
        assert_eq!(nvidia_label(&["A".into()]), "A");
    }
}

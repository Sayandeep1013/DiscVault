//! How the window is drawn, and switches for tracking down screen flicker.
//!
//! The window is drawn by wgpu on the power-saving GPU: through Vulkan when
//! that GPU is AMD's, through Direct3D 12 otherwise. Up to 0.1.1 it used
//! OpenGL, and on a laptop whose 144 Hz screen is driven by AMD Radeon graphics
//! the whole screen flickered while DiscVault was open (README, "Known issues";
//! `docs/desktop/evidence/2026-12-15-flicker-tray-resume.md`). On that laptop
//! AMD's Direct3D 12 driver also kept a processor core busy whenever the app
//! stopped drawing, even in the tray; its Vulkan driver doesn't.
//!
//! Switches to compare ways of drawing without a new build. Set one before
//! starting DiscVault (the `claude-workspace` test scripts do):
//!
//! - `DISCVAULT_GPU=low|high|software`: the power-saving GPU (default), the
//!   gaming GPU, or Windows' software renderer (WARP, drawn by the processor).
//! - `DISCVAULT_COMPOSED=1`: a see-through window presented through
//!   DirectComposition, which Windows always blends itself rather than handing
//!   the screen to the app.
//! - `DISCVAULT_STEADY_FPS=n`: redraw n times a second while the window shows,
//!   so the frame rate never jumps between 0 and the screen's rate.
//!
//! wgpu's own `WGPU_BACKEND` (`dx12` or `vulkan` forces one), `WGPU_POWER_PREF`
//! (`high` is the same as `DISCVAULT_GPU=high`) and
//! `WGPU_DX12_PRESENTATION_SYSTEM` work too. What each start used is written to
//! `graphics.txt` in the data folder.

use std::{
    path::Path,
    sync::{Arc, OnceLock},
};

use eframe::egui_wgpu::{self, wgpu, WgpuSetup, WgpuSetupCreateNew};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gpu {
    Low,
    High,
    Software,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Switches {
    pub gpu: Gpu,
    pub composed: bool,
    pub steady_fps: Option<f32>,
}

impl Switches {
    fn read(var: impl Fn(&str) -> Option<String>) -> Self {
        let gpu = match var("DISCVAULT_GPU").map(|v| v.trim().to_lowercase()).as_deref() {
            Some("high") => Gpu::High,
            Some("software") | Some("warp") => Gpu::Software,
            _ => Gpu::Low,
        };
        let composed = var("DISCVAULT_COMPOSED").is_some_and(|v| v.trim() == "1");
        let steady_fps = var("DISCVAULT_STEADY_FPS")
            .and_then(|v| v.trim().parse::<f32>().ok())
            .filter(|fps| (1.0..=500.0).contains(fps));
        Self {
            gpu,
            composed,
            steady_fps,
        }
    }
}

/// The switches for this run, read once.
pub fn switches() -> &'static Switches {
    static S: OnceLock<Switches> = OnceLock::new();
    S.get_or_init(|| Switches::read(|name| std::env::var(name).ok().filter(|v| !v.is_empty())))
}

/// AMD's PCI vendor id.
const AMD: u32 = 0x1002;

/// Which adapter to draw with: the index into `adapters`, or `None` if none fits.
///
/// The wanted kind of GPU first (power-saving or gaming), then the other GPU,
/// and software drawing only when asked or when there is nothing else. Between
/// two ways to reach the same GPU: Vulkan for AMD, Direct3D 12 for the rest.
fn choose(adapters: &[wgpu::AdapterInfo], gpu: Gpu) -> Option<usize> {
    use wgpu::{Backend, DeviceType};
    let rank = |a: &wgpu::AdapterInfo| {
        let kind = match (gpu, a.device_type) {
            (Gpu::Software, DeviceType::Cpu) => 0,
            (Gpu::Software, _) => 3,
            (Gpu::Low, DeviceType::IntegratedGpu) | (Gpu::High, DeviceType::DiscreteGpu) => 0,
            (_, DeviceType::IntegratedGpu | DeviceType::DiscreteGpu) => 1,
            (_, DeviceType::Cpu) => 3,
            _ => 2,
        };
        let way = match (a.vendor == AMD, a.backend) {
            (true, Backend::Vulkan) | (false, Backend::Dx12) => 0,
            _ => 1,
        };
        (kind, way)
    };
    (0..adapters.len()).min_by_key(|&i| rank(&adapters[i]))
}

pub fn wgpu_options() -> egui_wgpu::WgpuConfiguration {
    let s = switches();
    let mut setup = WgpuSetupCreateNew::without_display_handle();
    setup.instance_descriptor.backends =
        wgpu::Backends::from_env().unwrap_or(wgpu::Backends::DX12 | wgpu::Backends::VULKAN);
    if s.composed {
        setup.instance_descriptor.backend_options.dx12.presentation_system = wgpu::Dx12SwapchainKind::DxgiFromVisual;
    }
    let gpu = match (s.gpu, wgpu::PowerPreference::from_env()) {
        (Gpu::Low, Some(wgpu::PowerPreference::HighPerformance)) => Gpu::High,
        (gpu, _) => gpu,
    };
    setup.native_adapter_selector = Some(Arc::new(move |adapters, surface| {
        let usable: Vec<&wgpu::Adapter> = adapters
            .iter()
            .filter(|a| surface.is_none_or(|surface| a.is_surface_supported(surface)))
            .collect();
        let infos: Vec<wgpu::AdapterInfo> = usable.iter().map(|a| a.get_info()).collect();
        choose(&infos, gpu)
            .map(|i| usable[i].clone())
            .ok_or_else(|| "no graphics adapter can draw this window".to_owned())
    }));
    egui_wgpu::WgpuConfiguration {
        wgpu_setup: WgpuSetup::CreateNew(setup),
        // keep eframe's own choice of surface settings (low latency, vsync)
        ..eframe::NativeOptions::default().wgpu_options
    }
}

/// Writes what this start drew with to `graphics.txt`, for tracing flicker back.
pub fn record(dir: &Path, state: Option<&egui_wgpu::RenderState>) {
    let s = switches();
    let mut text = format!("DiscVault {}\nswitches: {s:?}\n", env!("CARGO_PKG_VERSION"));
    for name in ["WGPU_BACKEND", "WGPU_POWER_PREF", "WGPU_DX12_PRESENTATION_SYSTEM"] {
        if let Ok(v) = std::env::var(name) {
            text.push_str(&format!("{name}={v}\n"));
        }
    }
    match state {
        Some(state) => {
            let info = state.adapter.get_info();
            text.push_str(&format!(
                "adapter: {} ({:?}, {:?}), driver {} {}\n",
                info.name, info.device_type, info.backend, info.driver, info.driver_info
            ));
            for a in &state.available_adapters {
                let i = a.get_info();
                text.push_str(&format!(
                    "available: {} ({:?}, {:?})\n",
                    i.name, i.device_type, i.backend
                ));
            }
        }
        None => text.push_str("adapter: none (no wgpu render state)\n"),
    }
    let _ = std::fs::create_dir_all(dir);
    let _ = std::fs::write(dir.join("graphics.txt"), text);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(pairs: &[(&str, &str)]) -> Switches {
        Switches::read(|name| pairs.iter().find(|(k, _)| *k == name).map(|(_, v)| (*v).to_owned()))
    }

    #[test]
    fn defaults_are_the_power_saving_gpu_drawn_on_demand() {
        assert_eq!(
            read(&[]),
            Switches {
                gpu: Gpu::Low,
                composed: false,
                steady_fps: None
            }
        );
    }

    fn adapter(name: &str, vendor: u32, device_type: wgpu::DeviceType, backend: wgpu::Backend) -> wgpu::AdapterInfo {
        wgpu::AdapterInfo {
            name: name.to_owned(),
            vendor,
            device: 0,
            device_type,
            device_pci_bus_id: String::new(),
            driver: String::new(),
            driver_info: String::new(),
            backend,
            subgroup_min_size: 0,
            subgroup_max_size: 0,
            transient_saves_memory: None,
        }
    }

    #[test]
    fn amd_draws_through_vulkan_and_others_through_direct3d() {
        use wgpu::{Backend::*, DeviceType::*};
        // the owner's laptop: AMD built in, NVIDIA for games, and WARP
        let laptop = [
            adapter("AMD Radeon", AMD, IntegratedGpu, Dx12),
            adapter("NVIDIA GTX 1650 Ti", 0x10de, DiscreteGpu, Dx12),
            adapter("Microsoft Basic Render Driver", 0x1414, Cpu, Dx12),
            adapter("AMD Radeon", AMD, IntegratedGpu, Vulkan),
            adapter("NVIDIA GTX 1650 Ti", 0x10de, DiscreteGpu, Vulkan),
        ];
        let pick = |gpu| choose(&laptop, gpu).map(|i| (&*laptop[i].name, laptop[i].backend));
        assert_eq!(pick(Gpu::Low), Some(("AMD Radeon", Vulkan)));
        assert_eq!(pick(Gpu::High), Some(("NVIDIA GTX 1650 Ti", Dx12)));
        assert_eq!(pick(Gpu::Software), Some(("Microsoft Basic Render Driver", Dx12)));

        // Intel built in: Direct3D 12
        let intel = [
            adapter("Intel UHD", 0x8086, IntegratedGpu, Vulkan),
            adapter("Intel UHD", 0x8086, IntegratedGpu, Dx12),
        ];
        assert_eq!(choose(&intel, Gpu::Low), Some(1));

        // an AMD without a Vulkan driver still gets Direct3D 12
        assert_eq!(choose(&laptop[..3], Gpu::Low), Some(0));
        // a desktop with only a gaming GPU uses it; software only as a last resort
        assert_eq!(choose(&laptop[1..3], Gpu::Low), Some(0));
        assert_eq!(choose(&laptop[2..3], Gpu::Low), Some(0));
        assert_eq!(choose(&[], Gpu::Low), None);
    }

    #[test]
    fn switches_are_read() {
        let s = read(&[
            ("DISCVAULT_GPU", "Software"),
            ("DISCVAULT_COMPOSED", "1"),
            ("DISCVAULT_STEADY_FPS", "60"),
        ]);
        assert_eq!(s.gpu, Gpu::Software);
        assert!(s.composed);
        assert_eq!(s.steady_fps, Some(60.0));
        assert_eq!(read(&[("DISCVAULT_GPU", "high")]).gpu, Gpu::High);
        assert_eq!(read(&[("DISCVAULT_STEADY_FPS", "0")]).steady_fps, None, "out of range");
        assert_eq!(read(&[("DISCVAULT_STEADY_FPS", "fast")]).steady_fps, None);
    }
}

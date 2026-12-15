//! How the window is drawn, and switches for tracking down screen flicker.
//!
//! The window is drawn by wgpu on Direct3D 12, on the power-saving GPU. Up to
//! 0.1.1 it used OpenGL, and on a laptop whose 144 Hz screen is driven by AMD
//! Radeon graphics the whole screen flickered while DiscVault was open
//! (README, "Known issues"; `docs/desktop/evidence/2026-12-15-flicker-tray-resume.md`).
//! Direct3D 12 made it rarer but did not end it on that laptop, so these
//! switches let the owner compare ways of drawing without a new build. Set one
//! before starting DiscVault (the `claude-workspace` test scripts do):
//!
//! - `DISCVAULT_GPU=low|high|software`: the power-saving GPU (default), the
//!   gaming GPU, or Windows' software renderer (WARP, drawn by the processor).
//! - `DISCVAULT_COMPOSED=1`: a see-through window presented through
//!   DirectComposition, which Windows always blends itself rather than handing
//!   the screen to the app.
//! - `DISCVAULT_STEADY_FPS=n`: redraw n times a second while the window shows,
//!   so the frame rate never jumps between 0 and the screen's rate.
//!
//! wgpu's own `WGPU_BACKEND`, `WGPU_POWER_PREF` and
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

pub fn wgpu_options() -> egui_wgpu::WgpuConfiguration {
    let s = switches();
    let mut setup = WgpuSetupCreateNew::without_display_handle();
    setup.instance_descriptor.backends = wgpu::Backends::from_env().unwrap_or(wgpu::Backends::DX12);
    if s.composed {
        setup.instance_descriptor.backend_options.dx12.presentation_system = wgpu::Dx12SwapchainKind::DxgiFromVisual;
    }
    setup.power_preference = wgpu::PowerPreference::from_env().unwrap_or(match s.gpu {
        Gpu::High => wgpu::PowerPreference::HighPerformance,
        _ => wgpu::PowerPreference::LowPower,
    });
    if s.gpu == Gpu::Software {
        setup.native_adapter_selector = Some(Arc::new(|adapters, _surface| {
            adapters
                .iter()
                .find(|a| a.get_info().device_type == wgpu::DeviceType::Cpu)
                .cloned()
                .ok_or_else(|| "Windows' software renderer (WARP) isn't available".to_owned())
        }));
    }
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

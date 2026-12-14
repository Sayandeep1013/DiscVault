//! The two looks (plan D3): Blueprint (the website's drafting sheet) and Discord
//! (Discord's dark client). Same layout, same widgets; only colour, type and
//! corner shapes change.

use std::sync::Arc;

use eframe::egui::{
    self, Color32, CornerRadius, FontData, FontDefinitions, FontFamily, FontId, Stroke, TextStyle, Theme,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum Skin {
    #[default]
    Blueprint,
    Discord,
}

impl Skin {
    pub fn label(self) -> &'static str {
        match self {
            Skin::Blueprint => "Blueprint",
            Skin::Discord => "Discord",
        }
    }
}

/// Every colour and shape a screen needs. Screens never use literal colours.
#[derive(Debug, Clone, Copy)]
pub struct Palette {
    pub skin: Skin,
    /// Far left strip (Discord's server list).
    pub rail: Color32,
    pub sidebar: Color32,
    pub main: Color32,
    /// Raised things: cards, inputs, rows.
    pub raised: Color32,
    pub hover: Color32,
    pub line: Color32,
    pub line_strong: Color32,
    pub text: Color32,
    pub muted: Color32,
    pub accent: Color32,
    /// Text on an accent fill.
    pub on_accent: Color32,
    pub danger: Color32,
    pub warn: Color32,
    pub ok: Color32,
    pub radius: u8,
    /// Blueprint draws grid paper behind the main area.
    pub grid: bool,
}

pub const BLUEPRINT: Palette = Palette {
    skin: Skin::Blueprint,
    rail: Color32::from_rgb(0x0E, 0x33, 0x6E),
    sidebar: Color32::from_rgb(0x13, 0x3D, 0x80),
    main: Color32::from_rgb(0x17, 0x44, 0x8C),
    raised: Color32::from_rgb(0x1C, 0x4E, 0x9C),
    hover: Color32::from_rgb(0x24, 0x5A, 0xAC),
    line: Color32::from_rgb(0x5E, 0x7D, 0xB0),
    line_strong: Color32::from_rgb(0xF2, 0xF6, 0xFF),
    text: Color32::from_rgb(0xF2, 0xF6, 0xFF),
    muted: Color32::from_rgb(0xA9, 0xBD, 0xE0),
    accent: Color32::from_rgb(0xF2, 0xF6, 0xFF),
    on_accent: Color32::from_rgb(0x17, 0x44, 0x8C),
    danger: Color32::from_rgb(0xFF, 0x8A, 0x7A),
    warn: Color32::from_rgb(0xFF, 0xD2, 0x7A),
    ok: Color32::from_rgb(0xA8, 0xF0, 0xC8),
    radius: 2,
    grid: true,
};

/// Measured from the Discord client (evidence file, section 5).
pub const DISCORD: Palette = Palette {
    skin: Skin::Discord,
    rail: Color32::from_rgb(0x12, 0x12, 0x14),
    sidebar: Color32::from_rgb(0x1A, 0x1A, 0x1E),
    main: Color32::from_rgb(0x20, 0x20, 0x24),
    raised: Color32::from_rgb(0x24, 0x24, 0x29),
    hover: Color32::from_rgb(0x2C, 0x2C, 0x32),
    line: Color32::from_rgb(0x2E, 0x2E, 0x35),
    line_strong: Color32::from_rgb(0x3F, 0x3F, 0x46),
    text: Color32::from_rgb(0xEF, 0xEF, 0xF1),
    muted: Color32::from_rgb(0x96, 0x97, 0x9E),
    accent: Color32::from_rgb(0x58, 0x65, 0xF2),
    on_accent: Color32::WHITE,
    danger: Color32::from_rgb(0xDA, 0x37, 0x3C),
    warn: Color32::from_rgb(0xF0, 0xB2, 0x32),
    ok: Color32::from_rgb(0x23, 0xA5, 0x5A),
    radius: 8,
    grid: false,
};

impl Palette {
    pub fn of(skin: Skin) -> &'static Palette {
        match skin {
            Skin::Blueprint => &BLUEPRINT,
            Skin::Discord => &DISCORD,
        }
    }

    pub fn r(&self) -> CornerRadius {
        CornerRadius::same(self.radius)
    }

    pub fn hairline(&self) -> Stroke {
        Stroke::new(1.0, self.line)
    }

    /// Body text.
    pub fn body(&self, size: f32) -> FontId {
        FontId::new(size, FontFamily::Proportional)
    }

    /// Buttons, names, emphasis.
    pub fn strong(&self, size: f32) -> FontId {
        FontId::new(size, FontFamily::Name(STRONG.into()))
    }

    /// Screen titles (condensed in Blueprint, like a drawing's title block).
    pub fn title(&self, size: f32) -> FontId {
        FontId::new(size, FontFamily::Name(TITLE.into()))
    }

    /// Sizes, counts, dates.
    pub fn mono(&self, size: f32) -> FontId {
        FontId::new(size, FontFamily::Monospace)
    }
}

const STRONG: &str = "strong";
const TITLE: &str = "title";

static BARLOW: &[u8] = include_bytes!("../assets/fonts/Barlow-Regular.ttf");
static BARLOW_SEMIBOLD: &[u8] = include_bytes!("../assets/fonts/Barlow-SemiBold.ttf");
static BARLOW_CONDENSED: &[u8] = include_bytes!("../assets/fonts/BarlowCondensed-SemiBold.ttf");
static PLEX_MONO: &[u8] = include_bytes!("../assets/fonts/IBMPlexMono-Regular.ttf");

/// Fonts for a look. Blueprint uses the embedded drafting fonts; Discord uses
/// Segoe UI from Windows (closest to Discord's own face) and falls back to the
/// embedded ones. Scripts none of these cover (Japanese, Hindi…) come from the
/// system on demand (eframe's `system_fonts`).
pub fn fonts(skin: Skin) -> FontDefinitions {
    let mut defs = FontDefinitions::default();
    let fallbacks = defs
        .families
        .get(&FontFamily::Proportional)
        .cloned()
        .unwrap_or_default();
    let mono_fallbacks = defs.families.get(&FontFamily::Monospace).cloned().unwrap_or_default();

    let mut add = |name: &str, data: FontData| {
        defs.font_data.insert(name.to_owned(), Arc::new(data));
        name.to_owned()
    };
    let barlow = add("Barlow", FontData::from_static(BARLOW));
    let barlow_semibold = add("Barlow SemiBold", FontData::from_static(BARLOW_SEMIBOLD));
    let barlow_condensed = add("Barlow Condensed SemiBold", FontData::from_static(BARLOW_CONDENSED));
    let plex = add("IBM Plex Mono", FontData::from_static(PLEX_MONO));

    let (body, strong, title, mono) = match skin {
        Skin::Blueprint => (barlow, barlow_semibold, barlow_condensed, plex),
        Skin::Discord => {
            let segoe = windows_font("segoeui.ttf").map(|d| add("Segoe UI", d));
            let segoe_sb = windows_font("seguisb.ttf").map(|d| add("Segoe UI Semibold", d));
            let consolas = windows_font("consola.ttf").map(|d| add("Consolas", d));
            let strong = segoe_sb.unwrap_or(barlow_semibold);
            (
                segoe.unwrap_or(barlow),
                strong.clone(),
                strong,
                consolas.unwrap_or(plex),
            )
        }
    };

    let chain = |first: String, rest: &[String]| {
        let mut v = vec![first];
        v.extend(rest.iter().cloned());
        v
    };
    defs.families.insert(FontFamily::Proportional, chain(body, &fallbacks));
    defs.families
        .insert(FontFamily::Name(STRONG.into()), chain(strong, &fallbacks));
    defs.families
        .insert(FontFamily::Name(TITLE.into()), chain(title, &fallbacks));
    defs.families
        .insert(FontFamily::Monospace, chain(mono, &mono_fallbacks));
    defs
}

fn windows_font(file: &str) -> Option<FontData> {
    let dir = std::env::var_os("WINDIR").map(std::path::PathBuf::from)?;
    std::fs::read(dir.join("Fonts").join(file))
        .ok()
        .map(FontData::from_owned)
}

/// Applies a look to the whole app: fonts, text sizes, widget colours.
pub fn apply(ctx: &egui::Context, skin: Skin) {
    let p = Palette::of(skin);
    ctx.set_fonts(fonts(skin));
    ctx.set_theme(Theme::Dark);
    ctx.style_mut_of(Theme::Dark, |style| {
        style.text_styles = [
            (TextStyle::Heading, p.title(26.0)),
            (TextStyle::Body, p.body(15.0)),
            (TextStyle::Button, p.strong(14.0)),
            (TextStyle::Small, p.body(12.5)),
            (TextStyle::Monospace, p.mono(13.0)),
        ]
        .into();
        style.spacing.item_spacing = egui::vec2(8.0, 8.0);
        style.spacing.button_padding = egui::vec2(14.0, 7.0);
        style.spacing.interact_size.y = 32.0;

        let v = &mut style.visuals;
        v.dark_mode = true;
        v.override_text_color = Some(p.text);
        v.weak_text_color = Some(p.muted);
        v.panel_fill = p.main;
        v.window_fill = p.sidebar;
        v.window_stroke = Stroke::new(1.0, p.line_strong);
        v.window_corner_radius = CornerRadius::same(p.radius.saturating_add(2));
        v.extreme_bg_color = p.rail;
        v.faint_bg_color = p.raised;
        v.hyperlink_color = if p.grid {
            p.text
        } else {
            Color32::from_rgb(0x00, 0xA8, 0xFC)
        };
        v.selection.bg_fill = if p.grid { p.hover } else { p.accent };
        v.selection.stroke = Stroke::new(1.0, p.text);
        v.error_fg_color = p.danger;
        v.warn_fg_color = p.warn;
        v.text_cursor.stroke = Stroke::new(2.0, p.text);
        for w in [
            &mut v.widgets.noninteractive,
            &mut v.widgets.inactive,
            &mut v.widgets.hovered,
            &mut v.widgets.active,
            &mut v.widgets.open,
        ] {
            w.corner_radius = p.r();
            w.fg_stroke = Stroke::new(1.0, p.text);
            w.expansion = 0.0;
        }
        v.widgets.noninteractive.bg_fill = p.main;
        v.widgets.noninteractive.weak_bg_fill = p.main;
        v.widgets.noninteractive.bg_stroke = p.hairline();
        v.widgets.inactive.bg_fill = p.raised;
        v.widgets.inactive.weak_bg_fill = p.raised;
        v.widgets.inactive.bg_stroke = if p.grid {
            Stroke::new(1.0, p.line_strong)
        } else {
            Stroke::NONE
        };
        v.widgets.hovered.bg_fill = p.hover;
        v.widgets.hovered.weak_bg_fill = p.hover;
        v.widgets.hovered.bg_stroke = Stroke::new(1.0, p.line_strong);
        v.widgets.active.bg_fill = p.hover;
        v.widgets.active.weak_bg_fill = p.hover;
        v.widgets.active.bg_stroke = Stroke::new(1.0, p.text);
        v.widgets.open.bg_fill = p.hover;
        v.widgets.open.weak_bg_fill = p.hover;
        v.widgets.open.bg_stroke = Stroke::new(1.0, p.text);
    });
}

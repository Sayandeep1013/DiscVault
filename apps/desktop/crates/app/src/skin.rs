//! The four looks. Same layout, same widgets; only colour, type and shapes change.
//!
//! - Blueprint: the website's drafting sheet (plan D3).
//! - Discord: Discord's dark client (plan D3).
//! - Midnight: the website's first look, a navy night grid with a cyan accent,
//!   corner brackets and monospace type.
//! - Graphite: the charcoal Windows 11 look File Pilot and Argus share, with
//!   hairlines, a teal accent and files as a details list.
//!
//! Blueprint and Midnight are drawn in ink (outlines on paper, `Form::Drafting`);
//! Discord and Graphite are made of filled surfaces (`Form::Flat`).

use std::sync::Arc;

use eframe::egui::{
    self, Color32, CornerRadius, FontData, FontDefinitions, FontFamily, FontId, Stroke, TextStyle, Theme,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum Skin {
    Blueprint,
    Discord,
    Midnight,
    #[default]
    Graphite,
}

impl Skin {
    /// In the order Settings shows them.
    pub const ALL: [Skin; 4] = [Skin::Graphite, Skin::Blueprint, Skin::Midnight, Skin::Discord];

    pub fn label(self) -> &'static str {
        match self {
            Skin::Blueprint => "Blueprint",
            Skin::Discord => "Discord",
            Skin::Midnight => "Midnight",
            Skin::Graphite => "Graphite",
        }
    }
}

/// How a look draws things: outlines in ink, or filled surfaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Form {
    Drafting,
    Flat,
}

/// What is printed on the main area's background.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Paper {
    Plain,
    /// A fine grid with a stronger line every fifth (Blueprint).
    Lines,
    /// A dot every 28 px (Midnight, as the first website had).
    Dots,
}

/// Every colour and shape a screen needs. Screens never use literal colours.
#[derive(Debug, Clone, Copy)]
pub struct Palette {
    pub skin: Skin,
    pub form: Form,
    pub paper: Paper,
    /// Hairlines between the side panels, the status line and settings sections.
    pub rules: bool,
    /// Cyan corner brackets on cards and file sheets (Midnight).
    pub brackets: bool,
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
    /// The accent under the pointer.
    pub accent_lit: Color32,
    /// Text on an accent fill.
    pub on_accent: Color32,
    pub link: Color32,
    pub danger: Color32,
    /// Text on a danger fill.
    pub on_danger: Color32,
    pub warn: Color32,
    pub ok: Color32,
    pub radius: u8,
    /// The big heading on the first screens.
    pub display: f32,
    /// A page's title (Library, Transfers, Settings).
    pub heading: f32,
}

pub const BLUEPRINT: Palette = Palette {
    skin: Skin::Blueprint,
    form: Form::Drafting,
    paper: Paper::Lines,
    rules: true,
    brackets: false,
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
    accent_lit: Color32::from_rgb(0xA9, 0xBD, 0xE0),
    on_accent: Color32::from_rgb(0x17, 0x44, 0x8C),
    link: Color32::from_rgb(0xF2, 0xF6, 0xFF),
    danger: Color32::from_rgb(0xFF, 0x8A, 0x7A),
    on_danger: Color32::from_rgb(0x17, 0x44, 0x8C),
    warn: Color32::from_rgb(0xFF, 0xD2, 0x7A),
    ok: Color32::from_rgb(0xA8, 0xF0, 0xC8),
    radius: 2,
    display: 34.0,
    heading: 32.0,
};

/// Measured from the Discord client (evidence file, section 5).
pub const DISCORD: Palette = Palette {
    skin: Skin::Discord,
    form: Form::Flat,
    paper: Paper::Plain,
    rules: false,
    brackets: false,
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
    accent_lit: Color32::from_rgb(0x4D, 0x58, 0xD4),
    on_accent: Color32::WHITE,
    link: Color32::from_rgb(0x00, 0xA8, 0xFC),
    danger: Color32::from_rgb(0xDA, 0x37, 0x3C),
    on_danger: Color32::WHITE,
    warn: Color32::from_rgb(0xF0, 0xB2, 0x32),
    ok: Color32::from_rgb(0x23, 0xA5, 0x5A),
    radius: 8,
    display: 28.0,
    heading: 24.0,
};

/// The website as it first looked (before the Blueprint pass, commit 6b6760e):
/// navy night paper with a dot grid, sky-blue lines and a cyan accent. Its
/// muted grey is lifted a little so small text stays readable.
pub const MIDNIGHT: Palette = Palette {
    skin: Skin::Midnight,
    form: Form::Drafting,
    paper: Paper::Dots,
    rules: true,
    brackets: true,
    rail: Color32::from_rgb(0x07, 0x0B, 0x17),
    sidebar: Color32::from_rgb(0x0D, 0x15, 0x29),
    main: Color32::from_rgb(0x0A, 0x0F, 0x1E),
    raised: Color32::from_rgb(0x0F, 0x1A, 0x2E),
    hover: Color32::from_rgb(0x15, 0x25, 0x40),
    line: Color32::from_rgb(0x1E, 0x3A, 0x5F),
    line_strong: Color32::from_rgb(0x2F, 0x5B, 0x8C),
    text: Color32::from_rgb(0xE2, 0xE8, 0xF0),
    muted: Color32::from_rgb(0x8A, 0x9A, 0xB2),
    accent: Color32::from_rgb(0x38, 0xBD, 0xF8),
    accent_lit: Color32::from_rgb(0x7D, 0xD3, 0xFC),
    on_accent: Color32::from_rgb(0x0A, 0x0F, 0x1E),
    link: Color32::from_rgb(0x38, 0xBD, 0xF8),
    danger: Color32::from_rgb(0xF8, 0x71, 0x71),
    on_danger: Color32::from_rgb(0x0A, 0x0F, 0x1E),
    warn: Color32::from_rgb(0xFB, 0xBF, 0x24),
    ok: Color32::from_rgb(0x34, 0xD3, 0x99),
    radius: 0,
    display: 26.0,
    heading: 24.0,
};

/// File Pilot's surfaces (measured from its window: #191B1C, #1F2223, rows
/// #202324, hairlines #343A3B, accent #0079A6) with Argus's dark tokens for
/// text, states and the bright accent used for links.
pub const GRAPHITE: Palette = Palette {
    skin: Skin::Graphite,
    form: Form::Flat,
    paper: Paper::Plain,
    rules: true,
    brackets: false,
    rail: Color32::from_rgb(0x1F, 0x22, 0x23),
    sidebar: Color32::from_rgb(0x1F, 0x22, 0x23),
    main: Color32::from_rgb(0x19, 0x1B, 0x1C),
    raised: Color32::from_rgb(0x20, 0x23, 0x24),
    hover: Color32::from_rgb(0x2B, 0x2F, 0x31),
    line: Color32::from_rgb(0x34, 0x3A, 0x3B),
    line_strong: Color32::from_rgb(0x4A, 0x50, 0x53),
    text: Color32::from_rgb(0xDD, 0xDE, 0xE0),
    muted: Color32::from_rgb(0x8E, 0x91, 0x96),
    accent: Color32::from_rgb(0x00, 0x79, 0xA6),
    accent_lit: Color32::from_rgb(0x0A, 0x8B, 0xBD),
    on_accent: Color32::WHITE,
    link: Color32::from_rgb(0x4C, 0xC2, 0xFF),
    danger: Color32::from_rgb(0xFF, 0x6A, 0x5C),
    on_danger: Color32::from_rgb(0x2A, 0x04, 0x00),
    warn: Color32::from_rgb(0xF4, 0xB4, 0x46),
    ok: Color32::from_rgb(0x4F, 0xD1, 0x8B),
    radius: 4,
    display: 28.0,
    heading: 24.0,
};

impl Palette {
    pub fn of(skin: Skin) -> &'static Palette {
        match skin {
            Skin::Blueprint => &BLUEPRINT,
            Skin::Discord => &DISCORD,
            Skin::Midnight => &MIDNIGHT,
            Skin::Graphite => &GRAPHITE,
        }
    }

    pub fn drafting(&self) -> bool {
        self.form == Form::Drafting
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

/// Fonts for a look. Blueprint uses the embedded drafting fonts. Discord and
/// Graphite use Segoe UI from Windows (Discord's and Windows 11's own face);
/// Midnight sets everything in Consolas, as the first website set everything in
/// a monospace. Each falls back to the embedded fonts. Scripts none of these
/// cover (Japanese, Hindi…) come from the system on demand (eframe's
/// `system_fonts`).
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
        Skin::Discord | Skin::Graphite => {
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
        Skin::Midnight => {
            let consolas = windows_font("consola.ttf").map(|d| add("Consolas", d)).unwrap_or(plex);
            let bold = windows_font("consolab.ttf")
                .map(|d| add("Consolas Bold", d))
                .unwrap_or_else(|| consolas.clone());
            (consolas.clone(), bold.clone(), bold, consolas)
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
    // a monospace face runs wide; its body text is set a size smaller
    let body = if skin == Skin::Midnight { 14.0 } else { 15.0 };
    ctx.style_mut_of(Theme::Dark, |style| {
        style.text_styles = [
            (TextStyle::Heading, p.title(26.0)),
            (TextStyle::Body, p.body(body)),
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
        v.hyperlink_color = p.link;
        v.selection.bg_fill = if p.drafting() { p.hover } else { p.accent };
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
        // inputs: inked in the drafting looks, a hairline in Graphite (as
        // Windows 11 draws them), none in Discord
        v.widgets.inactive.bg_stroke = match skin {
            Skin::Blueprint | Skin::Midnight => Stroke::new(1.0, p.line_strong),
            Skin::Graphite => p.hairline(),
            Skin::Discord => Stroke::NONE,
        };
        v.widgets.hovered.bg_fill = p.hover;
        v.widgets.hovered.weak_bg_fill = p.hover;
        v.widgets.hovered.bg_stroke = Stroke::new(1.0, p.line_strong);
        v.widgets.active.bg_fill = p.hover;
        v.widgets.active.weak_bg_fill = p.hover;
        v.widgets.active.bg_stroke = Stroke::new(1.0, if p.drafting() { p.text } else { p.accent });
        v.widgets.open.bg_fill = p.hover;
        v.widgets.open.weak_bg_fill = p.hover;
        v.widgets.open.bg_stroke = Stroke::new(1.0, if p.drafting() { p.text } else { p.accent });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// WCAG contrast ratio of two opaque colours.
    fn contrast(a: Color32, b: Color32) -> f32 {
        fn lum(c: Color32) -> f32 {
            let ch = |v: u8| {
                let s = v as f32 / 255.0;
                if s <= 0.039_28 {
                    s / 12.92
                } else {
                    ((s + 0.055) / 1.055).powf(2.4)
                }
            };
            0.2126 * ch(c.r()) + 0.7152 * ch(c.g()) + 0.0722 * ch(c.b())
        }
        let (x, y) = (lum(a), lum(b));
        (x.max(y) + 0.05) / (x.min(y) + 0.05)
    }

    #[test]
    fn every_look_keeps_text_readable() {
        for skin in Skin::ALL {
            let p = Palette::of(skin);
            assert_eq!(p.skin, skin);
            for bg in [p.main, p.sidebar, p.raised] {
                assert!(contrast(p.text, bg) >= 7.0, "{skin:?} text on {bg:?}");
            }
            // muted text sits on the panels, not on raised fills
            for bg in [p.main, p.sidebar] {
                assert!(contrast(p.muted, bg) >= 4.5, "{skin:?} muted on {bg:?}");
            }
            assert!(contrast(p.on_accent, p.accent) >= 4.5, "{skin:?} label on accent");
        }
    }

    #[test]
    fn settings_from_older_versions_keep_their_look() {
        for (saved, skin) in [("\"Blueprint\"", Skin::Blueprint), ("\"Discord\"", Skin::Discord)] {
            assert_eq!(serde_json::from_str::<Skin>(saved).unwrap(), skin);
        }
    }
}

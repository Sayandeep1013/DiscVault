//! Painted pieces every look shares: buttons, switches, paper, dimension
//! lines, progress lines, corner brackets, the vault drawing and the icons.

use std::sync::Arc;

use eframe::egui::{
    self, pos2, text::LayoutJob, vec2, Align2, Color32, CornerRadius, FontId, Galley, Painter, Pos2, Rect, Response,
    Role, Sense, Stroke, StrokeKind, TextFormat, Ui, WidgetInfo,
};

use crate::{
    motion,
    skin::{Palette, Paper, Skin},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    /// The one main action on a screen.
    Primary,
    Quiet,
    Danger,
}

/// A button drawn the same way in every state of every screen.
pub fn button(ui: &mut Ui, p: &Palette, text: &str, tone: Tone) -> Response {
    button_sized(ui, p, text, tone, None)
}

pub fn button_sized(ui: &mut Ui, p: &Palette, text: &str, tone: Tone, width: Option<f32>) -> Response {
    let font = p.strong(14.5);
    let enabled = ui.is_enabled();
    // PLACEHOLDER: the colour comes from the tone when painted (ink below)
    let galley = ui.painter().layout_no_wrap(text.to_owned(), font, Color32::PLACEHOLDER);
    let height = 36.0;
    let w = width.unwrap_or(galley.size().x + 32.0).max(galley.size().x + 24.0);
    let (rect, response) = ui.allocate_exact_size(vec2(w, height), Sense::click());
    response.widget_info(|| WidgetInfo::labeled(Role::Button, enabled, text));
    if !ui.is_rect_visible(rect) {
        return response;
    }
    let hot = enabled && (response.hovered() || response.has_focus());
    // (rest, hovered) fill, stroke, label colour
    let (rest, lit, stroke, ink) = match (p.skin, tone) {
        (_, Tone::Primary) => (p.accent, p.accent_lit, Stroke::NONE, p.on_accent),
        (Skin::Blueprint | Skin::Midnight, Tone::Quiet) => {
            (Color32::TRANSPARENT, p.hover, Stroke::new(1.5, p.line_strong), p.text)
        }
        (Skin::Blueprint | Skin::Midnight, Tone::Danger) => {
            (Color32::TRANSPARENT, p.hover, Stroke::new(1.5, p.danger), p.danger)
        }
        (Skin::Discord, Tone::Quiet) => (p.hover, p.line_strong, Stroke::NONE, p.text),
        // Windows 11's standard button: a faint fill with a hairline edge
        (Skin::Graphite, Tone::Quiet) => (p.raised, p.hover, Stroke::new(1.0, p.line), p.text),
        (Skin::Discord | Skin::Graphite, Tone::Danger) => (p.danger, darken(p.danger, 0.12), Stroke::NONE, p.on_danger),
    };
    let lift = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
    let pressed = enabled && response.is_pointer_button_down_on();
    let squeeze = motion::toggle(ui, response.id.with("press"), pressed, motion::PRESS);
    let focus = motion::fade(ui, response.id.with("focus"), response.has_focus(), motion::HOVER);
    let alpha = if enabled { 1.0 } else { 0.45 };
    // held down: 3 % smaller, around its centre
    let body = rect.shrink2(rect.size() * 0.015 * squeeze);
    let painter = ui.painter();
    painter.rect(
        body,
        p.r(),
        motion::mix(rest, lit, lift).gamma_multiply(alpha),
        stroke,
        StrokeKind::Inside,
    );
    if focus > 0.0 {
        painter.rect_stroke(
            body.expand(3.0),
            p.r(),
            Stroke::new(1.5, p.text.gamma_multiply(focus)),
            StrokeKind::Outside,
        );
    }
    let text_pos = body.center() - galley.size() / 2.0;
    // a greyed-out label still has to be readable
    painter.galley(text_pos, galley, ink.gamma_multiply(if enabled { 1.0 } else { 0.8 }));
    response
}

/// An on/off switch and its label; the whole row is clickable. The knob slides
/// across and the track's colour fades.
pub fn switch(ui: &mut Ui, p: &Palette, on: &mut bool, label: &str) -> Response {
    let galley = ui
        .painter()
        .layout_no_wrap(label.to_owned(), p.body(15.0), Color32::PLACEHOLDER);
    let track = vec2(40.0, 24.0);
    let gap = 12.0;
    let size = vec2(track.x + gap + galley.size().x, track.y.max(galley.size().y) + 6.0);
    let (rect, mut response) = ui.allocate_exact_size(size, Sense::click());
    if response.clicked() {
        *on = !*on;
        response.mark_changed();
    }
    let now = *on;
    response.widget_info(|| WidgetInfo::selected(Role::CheckBox, true, now, label));
    if !ui.is_rect_visible(rect) {
        return response;
    }
    let hot = response.hovered() || response.has_focus();
    let lit = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
    let colour = motion::fade(ui, response.id.with("on-colour"), now, motion::HOVER);
    let slide = motion::toggle(ui, response.id.with("knob"), now, motion::MOVE);
    let focus = motion::fade(ui, response.id.with("focus"), response.has_focus(), motion::HOVER);
    let t = Rect::from_min_size(pos2(rect.left(), rect.center().y - track.y / 2.0), track);
    let round = CornerRadius::same((track.y / 2.0) as u8);
    let knob = pos2(
        motion::lerp(t.left() + track.y / 2.0, t.right() - track.y / 2.0, slide),
        t.center().y,
    );
    let painter = ui.painter();
    match p.skin {
        Skin::Blueprint | Skin::Midnight => {
            // drawn in ink: an outlined track, filled in when on
            let edge = Stroke::new(1.5, motion::mix(p.line_strong, p.accent, lit.max(colour)));
            painter.rect(
                t,
                round,
                motion::mix(Color32::TRANSPARENT, p.accent, colour),
                edge,
                StrokeKind::Inside,
            );
            painter.circle_filled(knob, 7.0, motion::mix(p.text, p.main, colour));
        }
        Skin::Discord => {
            let off = motion::mix(darken(p.muted, 0.35), darken(p.muted, 0.2), lit);
            painter.rect_filled(t, round, motion::mix(off, p.ok, colour));
            painter.circle_filled(knob, 9.0, Color32::WHITE);
        }
        Skin::Graphite => {
            // Windows 11's toggle: outlined with a small grey knob when off,
            // filled with the accent and a larger light knob when on
            let off_edge = motion::mix(p.muted, p.text, lit);
            let edge = Stroke::new(1.0, motion::mix(off_edge, p.accent, colour));
            let fill = motion::mix(Color32::TRANSPARENT, motion::mix(p.accent, p.accent_lit, lit), colour);
            painter.rect(t, round, fill, edge, StrokeKind::Inside);
            let size = motion::lerp(5.5, 7.0, colour) + lit * 0.5;
            painter.circle_filled(knob, size, motion::mix(off_edge, p.on_accent, colour));
        }
    }
    if focus > 0.0 {
        painter.rect_stroke(
            t.expand(3.0),
            round,
            Stroke::new(1.5, p.text.gamma_multiply(focus)),
            StrokeKind::Outside,
        );
    }
    painter.galley(
        pos2(t.right() + gap, rect.center().y - galley.size().y / 2.0),
        galley,
        p.text,
    );
    response
}

fn darken(c: Color32, by: f32) -> Color32 {
    let f = 1.0 - by;
    Color32::from_rgb(
        (c.r() as f32 * f) as u8,
        (c.g() as f32 * f) as u8,
        (c.b() as f32 * f) as u8,
    )
}

/// The look's paper behind the main area: Blueprint's grid or Midnight's dots.
pub fn grid_paper(painter: &Painter, rect: Rect, p: &Palette) {
    match p.paper {
        Paper::Plain => {}
        Paper::Lines => line_grid(painter, rect, p),
        Paper::Dots => dot_grid(painter, rect, p),
    }
}

/// A dot every 28 px, as on the first website (small squares: cheaper to draw
/// than circles and the same at this size).
fn dot_grid(painter: &Painter, rect: Rect, p: &Palette) {
    let step = 28.0;
    let dot = p.line.gamma_multiply(0.75);
    let mut y = rect.top() + step / 2.0;
    while y <= rect.bottom() {
        let mut x = rect.left() + step / 2.0;
        while x <= rect.right() {
            painter.rect_filled(
                Rect::from_center_size(pos2(x, y), vec2(2.0, 2.0)),
                CornerRadius::ZERO,
                dot,
            );
            x += step;
        }
        y += step;
    }
}

/// Corner brackets on two opposite corners, as the first website marked its
/// panels.
pub fn brackets(painter: &Painter, rect: Rect, color: Color32) {
    let s = Stroke::new(2.0, color);
    let arm = 12.0;
    let (a, b) = (rect.left_top(), rect.right_bottom());
    painter.line_segment([a, a + vec2(arm, 0.0)], s);
    painter.line_segment([a, a + vec2(0.0, arm)], s);
    painter.line_segment([b, b - vec2(arm, 0.0)], s);
    painter.line_segment([b, b - vec2(0.0, arm)], s);
}

/// Blueprint grid paper: a fine grid with a stronger line every fifth.
fn line_grid(painter: &Painter, rect: Rect, p: &Palette) {
    let fine = Stroke::new(1.0, p.line_strong.gamma_multiply(0.06));
    let major = Stroke::new(1.0, p.line_strong.gamma_multiply(0.13));
    let step = 16.0;
    let mut i: u32 = 0;
    let mut x = rect.left();
    while x <= rect.right() {
        painter.vline(x, rect.y_range(), if i.is_multiple_of(5) { major } else { fine });
        x += step;
        i += 1;
    }
    i = 0;
    let mut y = rect.top();
    while y <= rect.bottom() {
        painter.hline(rect.x_range(), y, if i.is_multiple_of(5) { major } else { fine });
        y += step;
        i += 1;
    }
}

/// Text cut to one line with an ellipsis.
pub fn one_line(ui: &Ui, text: &str, font: FontId, color: Color32, width: f32) -> Arc<Galley> {
    let mut job = LayoutJob::single_section(text.to_owned(), TextFormat::simple(font, color));
    job.wrap = egui::text::TextWrapping::truncate_at_width(width.max(10.0));
    ui.painter().layout_job(job)
}

/// A drafting dimension line from `x0` to `x1` with end ticks and the label in a gap.
pub fn dimension_line(painter: &Painter, x0: f32, x1: f32, y: f32, label: &str, font: FontId, p: &Palette) {
    let stroke = Stroke::new(1.0, p.line_strong.gamma_multiply(0.85));
    let galley = painter.layout_no_wrap(label.to_owned(), font, p.text);
    let mid = (x0 + x1) / 2.0;
    let gap = galley.size().x / 2.0 + 8.0;
    painter.hline(x0..=(mid - gap), y, stroke);
    painter.hline((mid + gap)..=x1, y, stroke);
    for x in [x0, x1] {
        painter.vline(x, (y - 6.0)..=(y + 6.0), stroke);
    }
    // arrowheads, drafting style: two short strokes
    for (x, dir) in [(x0, 1.0), (x1, -1.0)] {
        painter.line_segment([pos2(x, y), pos2(x + 7.0 * dir, y - 3.0)], stroke);
        painter.line_segment([pos2(x, y), pos2(x + 7.0 * dir, y + 3.0)], stroke);
    }
    painter.galley(
        pos2(mid - galley.size().x / 2.0, y - galley.size().y / 2.0),
        galley,
        p.text,
    );
}

/// A thin progress line.
pub fn progress_line(painter: &Painter, rect: Rect, fraction: f32, color: Color32, p: &Palette) {
    let track = if p.drafting() {
        p.line_strong.gamma_multiply(0.2)
    } else {
        p.line_strong
    };
    let r = CornerRadius::same((rect.height() / 2.0) as u8);
    painter.rect_filled(rect, r, track);
    let mut done = rect;
    done.set_width(rect.width() * fraction.clamp(0.0, 1.0));
    if done.width() > 0.5 {
        painter.rect_filled(done, r, color);
    }
}

/// The vault drawing on the welcome screen: a safe door in elevation, drawn
/// with outlines, centre marks and two dimension lines in the drafting looks;
/// a flat rounded vault with a dial in the others.
pub fn vault_drawing(painter: &Painter, center: Pos2, size: f32, p: &Palette) {
    let half = size / 2.0;
    let body = Rect::from_center_size(center, vec2(size, size * 0.86));
    let ink = p.line_strong;
    if !p.drafting() {
        painter.rect_filled(body, CornerRadius::same(18), p.raised);
        painter.rect_stroke(
            body,
            CornerRadius::same(18),
            Stroke::new(1.0, p.line_strong),
            StrokeKind::Inside,
        );
        let dial = body.center();
        painter.circle_filled(dial, half * 0.42, p.accent);
        painter.circle_filled(dial, half * 0.16, p.raised);
        for k in 0..8 {
            let a = k as f32 * std::f32::consts::TAU / 8.0;
            let dir = vec2(a.cos(), a.sin());
            painter.circle_filled(dial + dir * half * 0.29, 3.0, p.on_accent.gamma_multiply(0.8));
        }
        let handle = Rect::from_center_size(pos2(body.right() - 20.0, dial.y), vec2(8.0, 30.0));
        painter.rect_filled(handle, CornerRadius::same(4), p.line_strong);
        return;
    }
    let thick = Stroke::new(2.0, ink);
    let thin = Stroke::new(1.0, ink.gamma_multiply(0.7));
    painter.rect_stroke(body, CornerRadius::same(3), thick, StrokeKind::Middle);
    painter.rect_stroke(body.shrink(10.0), CornerRadius::same(2), thin, StrokeKind::Middle);
    let dial = body.center();
    let r = size * 0.2;
    painter.circle_stroke(dial, r, thick);
    painter.circle_stroke(dial, r * 0.55, thin);
    for k in 0..12u32 {
        let a = k as f32 * std::f32::consts::TAU / 12.0;
        let dir = vec2(a.cos(), a.sin());
        painter.line_segment(
            [
                dial + dir * r,
                dial + dir * (r + if k.is_multiple_of(3) { 9.0 } else { 5.0 }),
            ],
            thin,
        );
    }
    // centre mark
    let dash = Stroke::new(1.0, ink.gamma_multiply(0.45));
    painter.hline((body.left() - 14.0)..=(body.right() + 14.0), dial.y, dash);
    painter.vline(dial.x, (body.top() - 14.0)..=(body.bottom() + 14.0), dash);
    // hinges and handle
    for y in [body.top() + body.height() * 0.22, body.bottom() - body.height() * 0.22] {
        let hinge = Rect::from_center_size(pos2(body.left() - 3.0, y), vec2(6.0, 18.0));
        painter.rect_stroke(hinge, CornerRadius::ZERO, thin, StrokeKind::Middle);
    }
    let handle = Rect::from_center_size(pos2(body.right() - 22.0, dial.y), vec2(8.0, 34.0));
    painter.rect_stroke(handle, CornerRadius::same(4), thin, StrokeKind::Middle);
    // dimension lines: width under, height to the right
    let font = p.mono(11.0);
    dimension_line(
        painter,
        body.left(),
        body.right(),
        body.bottom() + 26.0,
        "9 MiB per piece",
        font.clone(),
        p,
    );
    let x = body.right() + 30.0;
    let stroke = Stroke::new(1.0, ink.gamma_multiply(0.85));
    painter.vline(x, body.y_range(), stroke);
    for y in [body.top(), body.bottom()] {
        painter.hline((x - 6.0)..=(x + 6.0), y, stroke);
    }
    painter.text(pos2(x + 8.0, dial.y), Align2::LEFT_CENTER, "any size", font, p.text);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Glyph {
    Library,
    Transfers,
    Settings,
    Up,
    Down,
    Remove,
    File,
    Folder,
}

/// Simple line icons, so no icon font is needed.
pub fn glyph(painter: &Painter, g: Glyph, center: Pos2, size: f32, color: Color32) {
    let s = Stroke::new(1.6, color);
    let h = size / 2.0;
    match g {
        Glyph::Library => {
            let cell = size * 0.42;
            for (dx, dy) in [(-1.0, -1.0), (1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)] {
                let c = center + vec2(dx, dy) * (cell / 2.0 + 1.5);
                painter.rect_stroke(
                    Rect::from_center_size(c, vec2(cell, cell)),
                    CornerRadius::same(2),
                    s,
                    StrokeKind::Middle,
                );
            }
        }
        Glyph::Transfers => {
            arrow(painter, center + vec2(-h * 0.4, 0.0), size, true, s);
            arrow(painter, center + vec2(h * 0.4, 0.0), size, false, s);
        }
        Glyph::Up => arrow(painter, center, size, true, s),
        Glyph::Down => arrow(painter, center, size, false, s),
        Glyph::Settings => {
            painter.circle_stroke(center, h * 0.36, s);
            for k in 0..8 {
                let a = k as f32 * std::f32::consts::TAU / 8.0;
                let dir = vec2(a.cos(), a.sin());
                painter.line_segment([center + dir * h * 0.58, center + dir * h * 0.92], s);
            }
        }
        Glyph::Remove => {
            let r = Rect::from_center_size(center + vec2(0.0, h * 0.12), vec2(size * 0.56, size * 0.66));
            painter.rect_stroke(r, CornerRadius::same(2), s, StrokeKind::Middle);
            painter.hline((center.x - h * 0.45)..=(center.x + h * 0.45), r.top() - 3.0, s);
        }
        Glyph::File => {
            let r = Rect::from_center_size(center, vec2(size * 0.72, size * 0.92));
            let fold = size * 0.22;
            let pts = vec![
                r.left_top(),
                pos2(r.right() - fold, r.top()),
                pos2(r.right(), r.top() + fold),
                r.right_bottom(),
                r.left_bottom(),
                r.left_top(),
            ];
            painter.add(egui::Shape::line(pts, s));
            painter.line_segment(
                [pos2(r.right() - fold, r.top()), pos2(r.right() - fold, r.top() + fold)],
                s,
            );
            painter.line_segment(
                [pos2(r.right() - fold, r.top() + fold), pos2(r.right(), r.top() + fold)],
                s,
            );
        }
        Glyph::Folder => {
            // a folder with its tab, seen from the front
            let r = Rect::from_center_size(center + vec2(0.0, h * 0.06), vec2(size * 0.94, size * 0.7));
            let tab = size * 0.36;
            let step = size * 0.12;
            let pts = vec![
                r.left_bottom(),
                r.left_top(),
                pos2(r.left() + tab, r.top()),
                pos2(r.left() + tab + step, r.top() + step),
                pos2(r.right(), r.top() + step),
                r.right_bottom(),
                r.left_bottom(),
            ];
            painter.add(egui::Shape::line(pts, s));
        }
    }
}

fn arrow(painter: &Painter, center: Pos2, size: f32, up: bool, s: Stroke) {
    let h = size * 0.42;
    let dir = if up { -1.0 } else { 1.0 };
    let tip = center + vec2(0.0, h * dir);
    painter.line_segment([center - vec2(0.0, h * dir), tip], s);
    painter.line_segment([tip, tip + vec2(-h * 0.5, -h * 0.5 * dir)], s);
    painter.line_segment([tip, tip + vec2(h * 0.5, -h * 0.5 * dir)], s);
}

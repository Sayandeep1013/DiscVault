//! Motion: every animation in the app goes through here, so the timings, the
//! easing and "Reduce motion" live in one place.
//!
//! Each helper asks egui for another frame only while its value is still moving,
//! so a still window draws nothing (the idle budget is 0 % CPU).
//!
//! Timings follow common UI practice: hover and colour 120 ms, press 100 ms,
//! things appearing 220 ms, moves 240 ms, all ease-out (fast start, soft end).
//! With Reduce motion on, positions and sizes jump at once; colour changes
//! still fade quickly, so state is never shown by movement alone.

use std::hash::{DefaultHasher, Hash, Hasher};

use eframe::egui::{emath::easing, Color32, Context, Id, Ui};

/// Switching between the two looks.
pub const LOOK: f32 = 0.28;
/// Hover, focus and colour changes.
pub const HOVER: f32 = 0.12;
/// A button held down.
pub const PRESS: f32 = 0.10;
/// Something appearing: a page, a step, the selection bar.
pub const ENTER: f32 = 0.22;
/// Something moving to a new place: the filter highlight.
pub const MOVE: f32 = 0.24;
/// Progress lines catching up with the transfer.
pub const PROGRESS: f32 = 0.45;

fn reduce_id() -> Id {
    Id::unique("discvault-reduce-motion")
}

/// Set once per frame from the user's setting.
pub fn set_reduced(ctx: &Context, on: bool) {
    ctx.data_mut(|d| d.insert_temp(reduce_id(), on));
}

pub fn reduced(ctx: &Context) -> bool {
    ctx.data(|d| d.get_temp::<bool>(reduce_id()).unwrap_or(false))
}

fn freeze_id() -> Id {
    Id::unique("discvault-motion-frozen")
}

/// No motion at all, not even fades: for screen snapshots, which are taken
/// once the window stops asking for frames.
pub fn freeze(ctx: &Context) {
    ctx.data_mut(|d| d.insert_temp(freeze_id(), true));
}

fn frozen(ctx: &Context) -> bool {
    ctx.data(|d| d.get_temp::<bool>(freeze_id()).unwrap_or(false))
}

/// Nothing may move: Reduce motion is on, or a snapshot is being taken.
fn still(ctx: &Context) -> bool {
    reduced(ctx) || frozen(ctx)
}

/// 0..1, easing towards 1 while `on` and back to 0 when not.
/// Reduce motion keeps colour fades (short), as they move nothing.
pub fn fade(ui: &Ui, id: Id, on: bool, secs: f32) -> f32 {
    if frozen(ui.ctx()) {
        return if on { 1.0 } else { 0.0 };
    }
    let secs = if reduced(ui.ctx()) { secs.min(0.06) } else { secs };
    ui.ctx()
        .animate_bool_with_time_and_easing(id, on, secs, easing::cubic_out)
}

/// 0..1 for things that move or change size: instant with Reduce motion.
pub fn toggle(ui: &Ui, id: Id, on: bool, secs: f32) -> f32 {
    if still(ui.ctx()) {
        return if on { 1.0 } else { 0.0 };
    }
    ui.ctx()
        .animate_bool_with_time_and_easing(id, on, secs, easing::cubic_out)
}

/// Follows `target` smoothly: exponential ease-out, independent of frame rate,
/// and it re-aims from wherever it is when the target changes mid-way.
/// `secs` is roughly the time to get there.
pub fn follow(ui: &Ui, id: Id, target: f32, secs: f32) -> f32 {
    let ctx = ui.ctx();
    if still(ctx) {
        ctx.data_mut(|d| d.insert_temp(id, target));
        return target;
    }
    let dt = ctx.input(|i| i.stable_dt).clamp(0.0, 0.1);
    let now = ctx.data_mut(|d| {
        let cur = d.get_temp_mut_or(id, target);
        // reaches 99 % of the way in `secs`
        let k = 1.0 - (-4.6 * dt / secs.max(0.01)).exp();
        *cur += (target - *cur) * k;
        if (target - *cur).abs() <= 1e-3 * (1.0 + target.abs()) {
            *cur = target;
        }
        *cur
    });
    if now != target {
        ctx.request_repaint();
    }
    now
}

/// Seconds since `key` last changed (a page, a filter). The first time a key is
/// seen counts as long ago, so the window opening doesn't animate everything.
pub fn since_change(ui: &Ui, id: Id, key: impl Hash) -> f32 {
    let key = {
        let mut h = DefaultHasher::new();
        key.hash(&mut h);
        h.finish()
    };
    let now = ui.input(|i| i.time);
    let start = ui.ctx().data_mut(|d| {
        let slot = d.get_temp_mut_or(id, (key, f64::NEG_INFINITY));
        if slot.0 != key {
            *slot = (key, now);
        }
        slot.1
    });
    (now - start).min(60.0) as f32
}

/// 0..1 eased, `secs` after `key` changed; `delay` holds it at 0 first (staggers).
pub fn enter(ui: &Ui, id: Id, key: impl Hash, secs: f32, delay: f32) -> f32 {
    // still record the key, so turning motion back on doesn't replay an old change
    let since = since_change(ui, id, key);
    if still(ui.ctx()) {
        return 1.0;
    }
    let t = ((since - delay) / secs).clamp(0.0, 1.0);
    if t < 1.0 {
        ui.ctx().request_repaint();
    }
    easing::cubic_out(t)
}

/// Blends two colours (and their opacity) in egui's gamma space.
pub fn mix(a: Color32, b: Color32, t: f32) -> Color32 {
    let t = t.clamp(0.0, 1.0);
    let ch = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
    Color32::from_rgba_premultiplied(ch(a.r(), b.r()), ch(a.g(), b.g()), ch(a.b(), b.b()), ch(a.a(), b.a()))
}

/// Linear blend of two numbers.
pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// A position in 0..1 of a slow back-and-forth (1.6 s), for "something is
/// happening" lines. Keeps the frame loop going only while it is drawn.
pub fn sweep(ui: &Ui) -> Option<f32> {
    if still(ui.ctx()) {
        return None;
    }
    ui.ctx().request_repaint();
    let t = (ui.input(|i| i.time) / 1.6).fract() as f32;
    // ease in and out on each pass
    Some(easing::cubic_in_out(if t < 0.5 { t * 2.0 } else { 2.0 - t * 2.0 }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_blend_end_to_end() {
        let a = Color32::from_rgb(0, 0, 0);
        let b = Color32::from_rgb(200, 100, 50);
        assert_eq!(mix(a, b, 0.0), a);
        assert_eq!(mix(a, b, 1.0), b);
        assert_eq!(mix(a, b, 0.5), Color32::from_rgb(100, 50, 25));
        assert_eq!(mix(a, b, 7.0), b, "clamped");
    }
}

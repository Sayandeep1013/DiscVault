//! Every screen. `draw` reads the model, changes view state, and returns what
//! the user asked for; it never touches the network or disk.

use eframe::egui::{
    self, pos2, vec2, Align, Align2, CentralPanel, Color32, CornerRadius, Frame, Id, Layout, Margin, Modal, Rect,
    RichText, Role, ScrollArea, Sense, Shape, Stroke, StrokeKind, TextEdit, Ui, WidgetInfo,
};

use crate::{
    model::{
        human_size, time_left, type_tag, Action, AppUpdate, Direction, FileRow, Gate, Kind, Model, Page, Status, Step,
        TransferRow, TransferState,
    },
    motion::{self, mix},
    skin::{Palette, Skin},
    widgets::{
        brackets, button, button_sized, dimension_line, glyph, grid_paper, one_line, progress_line, switch,
        vault_drawing, Glyph, Tone,
    },
};

pub fn draw(ui: &mut Ui, m: &mut Model) -> Vec<Action> {
    let p = Palette::of(m.prefs.skin);
    motion::set_reduced(ui.ctx(), m.prefs.reduce_motion);
    let mut out = Vec::new();
    let look = motion::enter(ui, Id::unique("look"), m.prefs.skin, motion::LOOK, 0.0);
    match m.gate.clone() {
        Gate::Ready => shell(ui, m, p, &mut out),
        Gate::Welcome(step) => gate_screen(ui, p, "welcome", |ui| welcome(ui, p, &step, &mut out)),
        Gate::ChooseChannel(step) => gate_screen(ui, p, "channel", |ui| choose_channel(ui, p, &step, &mut out)),
    }
    if look < 1.0 {
        // a new look rises out of its own background colour, which also covers
        // the one frame drawn before its fonts arrive
        let veil = ui
            .ctx()
            .layer_painter(egui::LayerId::new(egui::Order::Foreground, Id::unique("look-veil")));
        veil.rect_filled(ui.max_rect(), CornerRadius::ZERO, p.main.gamma_multiply(1.0 - look));
    }
    out
}

// ---------------------------------------------------------------- small text

fn text(ui: &mut Ui, s: impl Into<String>, font: egui::FontId, color: Color32) -> egui::Response {
    ui.label(RichText::new(s).font(font).color(color))
}

fn muted(ui: &mut Ui, p: &Palette, s: impl Into<String>) -> egui::Response {
    text(ui, s, p.body(14.0), p.muted)
}

fn page_title(ui: &mut Ui, p: &Palette, s: &str) {
    text(ui, s, p.title(p.heading), p.text);
}

// ---------------------------------------------------------------- before the library

fn gate_screen(ui: &mut Ui, p: &Palette, screen: &str, add: impl FnOnce(&mut Ui)) {
    CentralPanel::default().frame(Frame::new().fill(p.main)).show(ui, |ui| {
        grid_paper(ui.painter(), ui.max_rect(), p);
        // a new screen (welcome, then the channel) fades in and settles upward
        let t = motion::enter(ui, Id::unique("gate-screen"), screen, motion::ENTER, 0.0);
        ui.multiply_opacity(t);
        let top = ((ui.available_height() - 560.0) / 2.0).max(28.0);
        ui.add_space(top + (1.0 - t) * 12.0);
        ui.vertical_centered(|ui| {
            ui.set_max_width(540.0);
            add(ui);
        });
    });
}

/// A thin line with a short dash gliding back and forth: "working on it".
/// With Reduce motion the dash sits still in the middle; the words say the rest.
fn working_line(ui: &mut Ui, p: &Palette, width: f32) {
    let (rect, _) = ui.allocate_exact_size(vec2(width, 3.0), Sense::hover());
    let painter = ui.painter();
    let track = if p.drafting() {
        p.line_strong.gamma_multiply(0.25)
    } else {
        p.line_strong
    };
    painter.rect_filled(rect, CornerRadius::same(1), track);
    let dash = rect.width() * 0.28;
    let at = motion::sweep(ui).unwrap_or(0.5);
    let x = rect.left() + (rect.width() - dash) * at;
    painter.rect_filled(
        Rect::from_min_size(pos2(x, rect.top()), vec2(dash, rect.height())),
        CornerRadius::same(1),
        p.accent,
    );
}

fn welcome(ui: &mut Ui, p: &Palette, step: &Step, out: &mut Vec<Action>) {
    let (rect, _) = ui.allocate_exact_size(vec2(320.0, 230.0), Sense::hover());
    vault_drawing(ui.painter(), rect.center() - vec2(16.0, 14.0), 150.0, p);
    ui.add_space(14.0);
    // each look sets its own size: Segoe UI and Consolas run wider than Barlow Condensed
    text(
        ui,
        "Keep big files in your own Discord server",
        p.title(p.display),
        p.text,
    );
    ui.add_space(2.0);
    text(
        ui,
        "DiscVault cuts each file into pieces, keeps them in a channel you own, and puts them back together \
         when you download.",
        p.body(16.0),
        p.muted,
    );
    ui.add_space(24.0);
    gate_step(
        ui,
        p,
        step,
        "Sign in with Discord",
        "Opens your browser.",
        Action::SignIn,
        out,
    );
}

/// The button and the line under it, for each step state.
fn gate_step(ui: &mut Ui, p: &Palette, step: &Step, label: &str, hint: &str, go: Action, out: &mut Vec<Action>) {
    // each new step (waking, waiting, failed) fades in where the button was
    let t = motion::enter(
        ui,
        Id::unique(("gate-step", label)),
        format!("{step:?}"),
        motion::ENTER,
        0.0,
    );
    let before = ui.opacity();
    ui.multiply_opacity(t);
    step_body(ui, p, step, label, hint, go, out);
    ui.set_opacity(before);
}

fn step_body(ui: &mut Ui, p: &Palette, step: &Step, label: &str, hint: &str, go: Action, out: &mut Vec<Action>) {
    match step {
        Step::Idle => {
            if button_sized(ui, p, label, Tone::Primary, Some(260.0)).clicked() {
                out.push(go);
            }
            muted(ui, p, hint);
        }
        Step::Waking => {
            text(ui, "Waking up DiscVault…", p.strong(17.0), p.text);
            working_line(ui, p, 200.0);
            muted(
                ui,
                p,
                "DiscVault's server sleeps when nobody is using it. Waking it takes up to a minute.",
            );
        }
        Step::WaitingForBrowser => {
            text(ui, "Finish in your browser", p.strong(17.0), p.text);
            working_line(ui, p, 200.0);
            muted(
                ui,
                p,
                "Approve DiscVault on Discord's page. This window carries on by itself.",
            );
            ui.add_space(6.0);
            if button_sized(ui, p, "Cancel", Tone::Quiet, Some(140.0)).clicked() {
                out.push(Action::CancelWait);
            }
        }
        Step::Failed(message) => {
            text(ui, message, p.body(15.0), p.danger);
            ui.add_space(6.0);
            if button_sized(ui, p, "Try again", Tone::Primary, Some(200.0)).clicked() {
                out.push(go);
            }
        }
    }
}

fn choose_channel(ui: &mut Ui, p: &Palette, step: &Step, out: &mut Vec<Action>) {
    text(ui, "Choose your vault channel", p.title(34.0), p.text);
    ui.add_space(2.0);
    text(
        ui,
        "DiscVault keeps your files in a channel of a Discord server you own. Anyone who can see that channel \
         can see the pieces, so use a server only you are in.",
        p.body(16.0),
        p.muted,
    );
    ui.add_space(20.0);
    step_card(
        ui,
        p,
        "1",
        "Make a server and a channel",
        "In Discord, press the plus button in the server list, then Create My Own. Add a text channel called \
         discvault. Already have one? Skip this step.",
        |ui, out| {
            if button(ui, p, "Open Discord", Tone::Quiet).clicked() {
                out.push(Action::OpenDiscord);
            }
        },
        out,
    );
    ui.add_space(14.0);
    step_card(
        ui,
        p,
        "2",
        "Connect the channel",
        "Your browser opens Discord's \"Add a webhook to\" page. Choose your server and the discvault channel, \
         then press Authorize.",
        |ui, out| {
            gate_step(
                ui,
                p,
                step,
                "Pick the channel",
                "Opens your browser.",
                Action::PickChannel,
                out,
            )
        },
        out,
    );
}

fn step_card(
    ui: &mut Ui,
    p: &Palette,
    number: &str,
    title: &str,
    body: &str,
    add: impl FnOnce(&mut Ui, &mut Vec<Action>),
    out: &mut Vec<Action>,
) {
    let card = card_frame(p).show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.with_layout(Layout::top_down(Align::Min), |ui| {
            ui.horizontal(|ui| {
                let (r, _) = ui.allocate_exact_size(vec2(26.0, 26.0), Sense::hover());
                let ink = if p.drafting() {
                    ui.painter()
                        .circle_stroke(r.center(), 12.0, Stroke::new(1.5, p.line_strong));
                    p.text
                } else {
                    ui.painter().circle_filled(r.center(), 13.0, p.accent);
                    p.on_accent
                };
                ui.painter()
                    .text(r.center(), Align2::CENTER_CENTER, number, p.strong(14.0), ink);
                text(ui, title, p.strong(17.0), p.text);
            });
            text(ui, body, p.body(15.0), p.muted);
            ui.add_space(4.0);
            add(ui, out);
        });
    });
    if p.brackets {
        brackets(ui.painter(), card.response.rect, p.accent);
    }
}

fn card_frame(p: &Palette) -> Frame {
    match p.skin {
        Skin::Blueprint | Skin::Midnight => Frame::new()
            .fill(p.main)
            .stroke(Stroke::new(1.0, p.line_strong))
            .corner_radius(p.r())
            .inner_margin(Margin::same(18)),
        Skin::Discord => Frame::new()
            .fill(p.raised)
            .corner_radius(p.r())
            .inner_margin(Margin::same(18)),
        Skin::Graphite => Frame::new()
            .fill(p.raised)
            .stroke(p.hairline())
            .corner_radius(p.r())
            .inner_margin(Margin::same(18)),
    }
}

// ---------------------------------------------------------------- the shell

fn shell(ui: &mut Ui, m: &mut Model, p: &Palette, out: &mut Vec<Action>) {
    rail(ui, m, p);
    sidebar(ui, m, p);
    status_line(ui, m, p);
    CentralPanel::default().frame(Frame::new().fill(p.main)).show(ui, |ui| {
        grid_paper(ui.painter(), ui.max_rect(), p);
        Frame::new().inner_margin(Margin::symmetric(28, 22)).show(ui, |ui| {
            // a new page fades in and settles 10 px upward
            let t = motion::enter(ui, Id::unique("page"), format!("{:?}", m.page), motion::ENTER, 0.0);
            ui.multiply_opacity(t);
            ui.add_space((1.0 - t) * 10.0);
            match m.page {
                Page::Library => library(ui, m, p, out),
                Page::Transfers => transfers(ui, m, p, out),
                Page::Settings => settings(ui, m, p, out),
            }
        });
    });
    confirm_delete(ui, m, p, out);
    quit_prompt(ui, m, p, out);
    drop_veil(ui, m, p);
}

/// Plan 4.4 step 5: closing the window while uploads run asks first.
fn quit_prompt(ui: &mut Ui, m: &mut Model, p: &Palette, out: &mut Vec<Action>) {
    let Some(n) = m.quit_prompt else { return };
    let what = if n == 1 {
        "1 upload is still running.".to_owned()
    } else {
        format!("{n} uploads are still running.")
    };
    let modal = Modal::new(Id::unique("quit-prompt")).show(ui.ctx(), |ui| {
        ui.set_width(400.0);
        text(ui, format!("{what} Quit anyway?"), p.strong(18.0), p.text);
        muted(ui, p, "It continues next time you open DiscVault.");
        ui.add_space(10.0);
        ui.horizontal(|ui| {
            if button(ui, p, "Quit", Tone::Danger).clicked() {
                out.push(Action::QuitAnyway);
            }
            if button(ui, p, "Keep running", Tone::Quiet).clicked() {
                ui.close();
            }
        });
    });
    if modal.should_close() && m.quit_prompt.is_some() {
        out.push(Action::KeepRunning);
    }
}

/// Files dragged over the window: the whole window becomes the drop target.
fn drop_veil(ui: &mut Ui, m: &Model, p: &Palette) {
    let shown = motion::fade(ui, Id::unique("drop-veil"), m.dropping, motion::HOVER);
    if shown <= 0.0 {
        return;
    }
    let painter = ui.ctx().layer_painter(egui::LayerId::new(
        egui::Order::Foreground,
        Id::unique("drop-veil-layer"),
    ));
    let screen = ui.max_rect();
    painter.rect_filled(screen, CornerRadius::ZERO, p.main.gamma_multiply(0.86 * shown));
    let zone = screen.shrink(24.0);
    let edge = Stroke::new(2.0, p.line_strong.gamma_multiply(shown));
    if p.drafting() {
        let pts = [
            zone.left_top(),
            zone.right_top(),
            zone.right_bottom(),
            zone.left_bottom(),
            zone.left_top(),
        ];
        painter.extend(Shape::dashed_line(&pts, edge, 10.0, 6.0));
    } else {
        painter.rect_stroke(zone, p.r(), edge, StrokeKind::Inside);
    }
    // the arrow rises into place as the veil appears
    let c = zone.center() - vec2(0.0, (1.0 - shown) * -10.0);
    glyph(
        &painter,
        Glyph::Up,
        c - vec2(0.0, 40.0),
        38.0,
        p.text.gamma_multiply(shown),
    );
    painter.text(
        c + vec2(0.0, 10.0),
        Align2::CENTER_CENTER,
        "Drop to upload",
        p.title(28.0),
        p.text.gamma_multiply(shown),
    );
}

fn rail(ui: &mut Ui, m: &mut Model, p: &Palette) {
    egui::Panel::left("rail")
        .exact_size(72.0)
        .resizable(false)
        .show_separator_line(p.rules)
        .frame(Frame::new().fill(p.rail))
        .show(ui, |ui| {
            ui.add_space(12.0);
            let (r, _) = ui.allocate_exact_size(vec2(72.0, 52.0), Sense::hover());
            let mark = Rect::from_center_size(r.center(), vec2(46.0, 46.0));
            let ink = if p.drafting() {
                let edge = if p.brackets { p.accent } else { p.line_strong };
                ui.painter()
                    .rect_stroke(mark, p.r(), Stroke::new(1.5, edge), StrokeKind::Inside);
                ui.painter()
                    .rect_stroke(mark.shrink(4.0), p.r(), p.hairline(), StrokeKind::Inside);
                p.text
            } else {
                // Discord's rounded square, Windows 11's tighter corners in Graphite
                ui.painter()
                    .rect_filled(mark, CornerRadius::same(p.radius * 2), p.accent);
                p.on_accent
            };
            ui.painter()
                .text(mark.center(), Align2::CENTER_CENTER, "DV", p.title(19.0), ink);
            let (r, _) = ui.allocate_exact_size(vec2(72.0, 14.0), Sense::hover());
            ui.painter().hline(
                (r.center().x - 16.0)..=(r.center().x + 16.0),
                r.center().y,
                Stroke::new(2.0, p.line),
            );
            let busy = m.active_transfers();
            for (page, g, label, badge) in [
                (Page::Library, Glyph::Library, "Library", 0),
                (Page::Transfers, Glyph::Transfers, "Transfers", busy),
                (Page::Settings, Glyph::Settings, "Settings", 0),
            ] {
                if rail_item(ui, p, g, label, m.page == page, badge).clicked() {
                    m.page = page;
                }
            }
        });
}

fn rail_item(ui: &mut Ui, p: &Palette, g: Glyph, label: &str, selected: bool, badge: usize) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(72.0, 58.0), Sense::click());
    response.widget_info(|| WidgetInfo::selected(Role::Tab, true, selected, label));
    let hot = response.hovered() || response.has_focus();
    let lit = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
    let on = motion::toggle(ui, response.id.with("on"), selected, motion::ENTER);
    let on_colour = motion::fade(ui, response.id.with("on-colour"), selected, motion::ENTER);
    let icon = Rect::from_center_size(rect.center(), vec2(46.0, 46.0));
    let painter = ui.painter();
    let ink = match p.skin {
        Skin::Blueprint | Skin::Midnight => {
            let fill = mix(mix(p.rail, p.hover, lit), p.accent, on_colour);
            let mut edge = p.hairline();
            edge.color = edge.color.gamma_multiply(1.0 - on_colour);
            painter.rect(icon, p.r(), fill, edge, StrokeKind::Inside);
            mix(p.text, p.on_accent, on_colour)
        }
        Skin::Discord => {
            // Discord's server icons: a circle that rounds into a squircle, and a
            // pill on the left edge that grows from hover height to full
            let shape = on.max(lit);
            let round = motion::lerp(23.0, 16.0, shape).round() as u8;
            let fill = mix(p.main, p.accent, on_colour.max(lit));
            painter.rect_filled(icon, CornerRadius::same(round), fill);
            let h = motion::lerp(20.0 * lit, 40.0, on);
            if h > 0.5 {
                let pill = Rect::from_min_size(pos2(rect.left(), rect.center().y - h / 2.0), vec2(4.0, h));
                painter.rect_filled(
                    pill,
                    CornerRadius {
                        nw: 0,
                        sw: 0,
                        ne: 4,
                        se: 4,
                    },
                    p.text,
                );
            }
            mix(p.text, p.on_accent, on_colour.max(lit))
        }
        Skin::Graphite => {
            // Windows 11's navigation: a faint fill under the pointer or the
            // current page, and a short accent pill on its left edge
            let fill = p.hover.gamma_multiply(lit.max(on_colour));
            painter.rect_filled(icon, p.r(), fill);
            let h = motion::lerp(0.0, 18.0, on);
            if h > 0.5 {
                let pill = Rect::from_center_size(pos2(icon.left() + 1.5, icon.center().y), vec2(3.0, h));
                painter.rect_filled(pill, CornerRadius::same(2), p.link);
            }
            mix(p.muted, p.text, lit.max(on_colour))
        }
    };
    glyph(painter, g, icon.center(), 22.0, ink);
    // the badge grows in when transfers start and shrinks away when they end
    let shown = motion::toggle(ui, response.id.with("badge"), badge > 0, motion::ENTER);
    if shown > 0.01 {
        let c = pos2(icon.right() - 4.0, icon.bottom() - 4.0);
        let fill = if p.drafting() { p.warn } else { p.danger };
        let r = 9.0 * shown;
        painter.circle_filled(c, r, fill);
        painter.circle_stroke(c, r, Stroke::new(2.5 * shown, p.rail));
        if badge > 0 && shown > 0.6 {
            let ink = if p.drafting() { p.on_accent } else { p.on_danger };
            painter.text(c, Align2::CENTER_CENTER, badge.min(9).to_string(), p.strong(11.0), ink);
        }
    }
    response.on_hover_text(label)
}

fn sidebar(ui: &mut Ui, m: &mut Model, p: &Palette) {
    egui::Panel::left("sidebar")
        .exact_size(248.0)
        .resizable(false)
        .show_separator_line(p.rules)
        .frame(Frame::new().fill(p.sidebar).inner_margin(Margin::symmetric(12, 14)))
        .show(ui, |ui| {
            if p.drafting() {
                text(ui, "DiscVault", p.title(24.0), p.text);
            } else {
                text(ui, "DiscVault", p.strong(16.0), p.text);
            }
            ui.add_space(4.0);
            let label = text(ui, "Find a file", p.body(12.5), p.muted);
            ui.add(
                TextEdit::singleline(&mut m.search)
                    .hint_text("Name contains…")
                    .desired_width(f32::INFINITY),
            )
            .labelled_by(label.id);
            ui.add_space(8.0);

            // the chosen row's background is one shape that slides between rows;
            // it is painted under them, in a slot reserved before the rows
            let slot = ui.painter().add(Shape::Noop);
            let mut chosen = None;
            let total = m.files.len();
            let r = filter_row(ui, p, "All files", total, m.kind.is_none());
            if m.kind.is_none() {
                chosen = Some(r.rect);
            }
            if r.clicked() {
                m.kind = None;
                m.page = Page::Library;
            }
            for kind in Kind::ALL {
                let n = m.count_of(kind);
                if n == 0 {
                    continue;
                }
                let r = filter_row(ui, p, kind.label(), n, m.kind == Some(kind));
                if m.kind == Some(kind) {
                    chosen = Some(r.rect);
                }
                if r.clicked() {
                    m.kind = Some(kind);
                    m.page = Page::Library;
                }
            }
            if let Some(row) = chosen {
                let y = motion::follow(ui, Id::unique("filter-highlight"), row.top(), motion::MOVE);
                let at = Rect::from_min_size(pos2(row.left(), y), row.size());
                let mut shapes = vec![Shape::rect_filled(at, CornerRadius::same(p.radius.min(4)), p.hover)];
                match p.skin {
                    Skin::Blueprint | Skin::Midnight => shapes.push(Shape::rect_filled(
                        Rect::from_min_size(at.min, vec2(3.0, at.height())),
                        CornerRadius::ZERO,
                        p.accent,
                    )),
                    Skin::Graphite => shapes.push(Shape::rect_filled(
                        Rect::from_center_size(pos2(at.left() + 1.5, at.center().y), vec2(3.0, 16.0)),
                        CornerRadius::same(2),
                        p.link,
                    )),
                    Skin::Discord => {}
                }
                ui.painter().set(slot, Shape::Vec(shapes));
            }

            ui.with_layout(Layout::bottom_up(Align::Min), |ui| account_block(ui, m, p));
        });
}

fn filter_row(ui: &mut Ui, p: &Palette, label: &str, count: usize, selected: bool) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(ui.available_width(), 34.0), Sense::click());
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, selected, label));
    let hot = (response.hovered() || response.has_focus()) && !selected;
    let lit = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
    let on = motion::fade(ui, response.id.with("on"), selected, motion::ENTER);
    let painter = ui.painter();
    if lit > 0.0 {
        painter.rect_filled(rect, CornerRadius::same(p.radius.min(4)), p.raised.gamma_multiply(lit));
    }
    let ink = mix(p.muted, p.text, on);
    painter.text(
        pos2(rect.left() + 12.0, rect.center().y),
        Align2::LEFT_CENTER,
        label,
        p.body(15.0),
        ink,
    );
    painter.text(
        pos2(rect.right() - 10.0, rect.center().y),
        Align2::RIGHT_CENTER,
        count.to_string(),
        p.mono(12.5),
        ink,
    );
    response
}

fn account_block(ui: &mut Ui, m: &Model, p: &Palette) {
    let Some(account) = &m.account else { return };
    let vault = account.vault.as_deref().unwrap_or("No vault channel yet");
    if p.drafting() {
        // a drawing's title block
        let rows = [
            ("Account", account.username.clone()),
            ("Vault", vault.to_owned()),
            (
                "Stored",
                format!("{} in {} files", human_size(m.total_size()), m.files.len()),
            ),
        ];
        let h = 26.0 * rows.len() as f32;
        let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), h), Sense::hover());
        let painter = ui.painter();
        painter.rect_stroke(
            rect,
            CornerRadius::ZERO,
            Stroke::new(1.0, p.line_strong),
            StrokeKind::Inside,
        );
        let split = rect.left() + 64.0;
        painter.vline(split, rect.y_range(), p.hairline());
        for (i, (k, v)) in rows.iter().enumerate() {
            let top = rect.top() + 26.0 * i as f32;
            if i > 0 {
                painter.hline(rect.x_range(), top, p.hairline());
            }
            let y = top + 13.0;
            painter.text(
                pos2(rect.left() + 8.0, y),
                Align2::LEFT_CENTER,
                *k,
                p.body(12.0),
                p.muted,
            );
            let g = one_line(ui, v, p.mono(12.0), p.text, rect.right() - split - 14.0);
            painter.galley(pos2(split + 8.0, y - g.size().y / 2.0), g, p.text);
        }
    } else {
        let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 52.0), Sense::hover());
        let painter = ui.painter();
        // Discord's darker user panel; a raised card in Graphite, whose rail and sidebar match
        if p.skin == Skin::Graphite {
            painter.rect(rect, p.r(), p.raised, p.hairline(), StrokeKind::Inside);
        } else {
            painter.rect_filled(rect, p.r(), p.rail);
        }
        let c = pos2(rect.left() + 26.0, rect.center().y);
        painter.circle_filled(c, 16.0, p.accent);
        let initial = account
            .username
            .chars()
            .next()
            .unwrap_or('?')
            .to_uppercase()
            .to_string();
        painter.text(c, Align2::CENTER_CENTER, initial, p.strong(15.0), p.on_accent);
        let w = rect.right() - c.x - 30.0;
        let name = one_line(ui, &account.username, p.strong(14.0), p.text, w);
        painter.galley(pos2(c.x + 24.0, rect.top() + 9.0), name, p.text);
        let v = one_line(ui, vault, p.body(12.0), p.muted, w);
        painter.galley(pos2(c.x + 24.0, rect.top() + 28.0), v, p.muted);
    }
}

fn status_line(ui: &mut Ui, m: &Model, p: &Palette) {
    egui::Panel::bottom("status")
        .exact_size(30.0)
        .resizable(false)
        .show_separator_line(p.rules)
        .frame(
            Frame::new()
                .fill(if p.drafting() { p.sidebar } else { p.rail })
                .inner_margin(Margin::symmetric(16, 6)),
        )
        .show(ui, |ui| {
            ui.horizontal_centered(|ui| {
                let (s, color) = match &m.status {
                    Status::Quiet => ("Up to date".to_owned(), p.muted),
                    Status::Updating => ("Updating…".to_owned(), p.muted),
                    Status::Note(s) => (s.clone(), p.text),
                    Status::Problem(s) => (s.clone(), p.danger),
                };
                let t = motion::enter(ui, Id::unique("status-text"), &s, motion::ENTER, 0.0);
                text(ui, s, p.body(13.0), color.gamma_multiply(t));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let n = m.active_transfers();
                    if n > 0 {
                        let s = if n == 1 {
                            "1 transfer running".to_owned()
                        } else {
                            format!("{n} transfers running")
                        };
                        text(ui, s, p.body(13.0), p.text);
                    }
                });
            });
        });
}

// ---------------------------------------------------------------- library

fn library(ui: &mut Ui, m: &mut Model, p: &Palette, out: &mut Vec<Action>) {
    ui.horizontal(|ui| {
        page_title(ui, p, "Library");
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if button(ui, p, "Upload files", Tone::Primary).clicked() {
                out.push(Action::Upload);
            }
        });
    });

    let selected = m
        .selected
        .as_ref()
        .and_then(|id| m.files.iter().find(|f| &f.id == id))
        .cloned();
    let bar = motion::enter(ui, Id::unique("selection-bar"), &m.selected, motion::ENTER, 0.0);
    match &selected {
        Some(f) => {
            ui.horizontal(|ui| {
                ui.multiply_opacity(bar);
                text(ui, &f.name, p.strong(15.0), p.text);
                text(ui, human_size(f.size), p.mono(13.0), p.muted);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if !f.can_delete {
                        ui.add_enabled_ui(false, |ui| button(ui, p, "Delete", Tone::Danger))
                            .response
                            .on_disabled_hover_text("Only the person who uploaded this file can delete it.");
                    } else if button(ui, p, "Delete", Tone::Danger).clicked() {
                        m.confirm_delete = Some(f.id.clone());
                    }
                    if button(ui, p, "Download", Tone::Quiet).clicked() {
                        out.push(Action::Download(f.id.clone()));
                    }
                });
            });
        }
        None if !m.files.is_empty() => {
            muted(
                ui,
                p,
                format!(
                    "{} files, {}. Drop files anywhere in this window to upload them.",
                    m.files.len(),
                    human_size(m.total_size())
                ),
            );
        }
        None => {}
    }
    ui.add_space(10.0);

    if m.files.is_empty() {
        empty_library(ui, p);
        return;
    }
    let rows: Vec<FileRow> = m.visible_files().into_iter().cloned().collect();
    if rows.is_empty() {
        ui.add_space(30.0);
        let what = if m.search.trim().is_empty() {
            "No files of this kind.".to_owned()
        } else {
            format!("No files match \"{}\".", m.search.trim())
        };
        text(ui, what, p.strong(17.0), p.text);
        if button(ui, p, "Show all files", Tone::Quiet).clicked() {
            m.search.clear();
            m.kind = None;
        }
        return;
    }
    if p.skin == Skin::Graphite {
        details(ui, m, p, &rows, out);
    } else {
        tiles(ui, m, p, &rows, out);
    }
}

/// Files as tiles: drawing sheets in the drafting looks, attachment cards in Discord.
fn tiles(ui: &mut Ui, m: &mut Model, p: &Palette, rows: &[FileRow], out: &mut Vec<Action>) {
    ScrollArea::vertical().auto_shrink(false).show(ui, |ui| {
        // as many tiles as fit at their smallest, then shared out to fill the row
        const GAP: f32 = 16.0;
        let smallest = if p.drafting() { 228.0 } else { 300.0 };
        let avail = ui.available_width() - 1.0;
        let across = ((avail + GAP) / (smallest + GAP)).floor().max(1.0);
        let width = ((avail - GAP * (across - 1.0)) / across)
            .floor()
            .max(smallest.min(avail));
        // choosing another kind of file brings the tiles in one after another
        // (25 ms apart, the last no later than 150 ms); typing a search doesn't,
        // as it changes on every key
        let shown_for = m.kind;
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(GAP, GAP);
            for (i, f) in rows.iter().enumerate() {
                let is_selected = m.selected.as_deref() == Some(f.id.as_str());
                let delay = (i as f32 * 0.025).min(0.15);
                let appear = motion::enter(ui, Id::unique("tiles"), shown_for, motion::ENTER, delay);
                let response = if p.drafting() {
                    sheet(ui, p, f, is_selected, width, appear)
                } else {
                    attachment_card(ui, p, f, is_selected, width, appear)
                };
                if response.double_clicked() {
                    out.push(Action::Download(f.id.clone()));
                } else if response.clicked() {
                    m.selected = if is_selected { None } else { Some(f.id.clone()) };
                }
            }
        });
    });
}

/// Graphite: files as a details list, the way File Pilot shows a folder.
/// Click a row to choose it, double-click to download, as with the tiles.
fn details(ui: &mut Ui, m: &mut Model, p: &Palette, rows: &[FileRow], out: &mut Vec<Action>) {
    const ROW: f32 = 32.0;
    let width = ui.available_width();
    let cols = Columns::new(width);
    let (head, _) = ui.allocate_exact_size(vec2(width, 30.0), Sense::hover());
    let painter = ui.painter();
    let label = |x: f32, s: &str, align: Align2| {
        painter.text(pos2(x, head.center().y), align, s, p.body(13.0), p.muted);
    };
    label(head.left() + cols.name, "Name", Align2::LEFT_CENTER);
    if let Some(x) = cols.kind {
        label(head.left() + x, "Type", Align2::LEFT_CENTER);
    }
    if let Some(x) = cols.added {
        label(head.left() + x, "Added", Align2::LEFT_CENTER);
    }
    label(head.left() + cols.pieces, "Pieces", Align2::RIGHT_CENTER);
    label(head.left() + cols.size, "Size", Align2::RIGHT_CENTER);
    painter.hline(head.x_range(), head.bottom(), p.hairline());

    // choosing another kind of file brings the rows in one after another, as the tiles do
    let shown_for = m.kind;
    ScrollArea::vertical().auto_shrink(false).show(ui, |ui| {
        ui.spacing_mut().item_spacing.y = 0.0;
        for (i, f) in rows.iter().enumerate() {
            let selected = m.selected.as_deref() == Some(f.id.as_str());
            let (rect, response) = ui.allocate_exact_size(vec2(width, ROW), Sense::click());
            response.widget_info(|| WidgetInfo::selected(Role::Button, true, selected, &f.name));
            if ui.is_rect_visible(rect) {
                let delay = (i as f32 * 0.015).min(0.15);
                let appear = motion::enter(ui, Id::unique("rows"), shown_for, motion::ENTER, delay);
                let hot = response.hovered() || response.has_focus();
                let lit = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
                let on = motion::fade(ui, response.id.with("on"), selected, motion::HOVER);
                let mut painter = ui.painter().clone();
                painter.multiply_opacity(appear);
                let rest = if i % 2 == 1 { p.raised } else { p.main };
                let fill = mix(mix(rest, p.hover, lit), mix(p.main, p.accent, 0.22), on);
                let edge = Stroke::new(1.0, p.accent.gamma_multiply(on));
                painter.rect(rect.shrink(1.0), CornerRadius::same(2), fill, edge, StrokeKind::Inside);
                details_row(ui, &painter, p, f, rect, &cols);
            }
            if response.double_clicked() {
                out.push(Action::Download(f.id.clone()));
            } else if response.clicked() {
                m.selected = if selected { None } else { Some(f.id.clone()) };
            }
        }
    });
}

/// Where each column of the details list starts (left-aligned ones) or ends
/// (the numbers, right-aligned). Narrow windows drop Type and Added.
struct Columns {
    name: f32,
    name_width: f32,
    kind: Option<f32>,
    added: Option<f32>,
    pieces: f32,
    size: f32,
}

impl Columns {
    fn new(width: f32) -> Self {
        let size = width - 12.0;
        let pieces = size - 104.0;
        let roomy = width >= 620.0;
        let added = roomy.then_some(pieces - 70.0 - 130.0);
        let kind = roomy.then_some(pieces - 70.0 - 130.0 - 110.0);
        let name_end = kind.unwrap_or(pieces - 70.0) - 16.0;
        Self {
            name: 38.0,
            name_width: name_end - 38.0,
            kind,
            added,
            pieces,
            size,
        }
    }
}

fn details_row(ui: &Ui, painter: &egui::Painter, p: &Palette, f: &FileRow, rect: Rect, cols: &Columns) {
    let y = rect.center().y;
    let at = |x: f32| pos2(rect.left() + x, y);
    glyph(painter, Glyph::File, at(19.0), 16.0, p.muted);
    let name = one_line(ui, &f.name, p.body(14.5), p.text, cols.name_width);
    painter.galley(at(cols.name) - vec2(0.0, name.size().y / 2.0), name, p.text);
    if let Some(x) = cols.kind {
        let (kind, ink) = if f.elsewhere {
            ("Older channel".to_owned(), p.warn)
        } else {
            (format!("{} file", type_tag(&f.name)), p.muted)
        };
        painter.text(at(x), Align2::LEFT_CENTER, kind, p.body(13.0), ink);
    }
    if let Some(x) = cols.added {
        painter.text(at(x), Align2::LEFT_CENTER, &f.added, p.mono(12.5), p.muted);
    }
    painter.text(
        at(cols.pieces),
        Align2::RIGHT_CENTER,
        f.pieces.to_string(),
        p.mono(12.5),
        p.muted,
    );
    painter.text(
        at(cols.size),
        Align2::RIGHT_CENTER,
        human_size(f.size),
        p.mono(12.5),
        p.text,
    );
}

fn empty_library(ui: &mut Ui, p: &Palette) {
    let avail = ui.available_rect_before_wrap();
    let zone = Rect::from_min_size(
        avail.min + vec2(0.0, 8.0),
        vec2(avail.width(), (avail.height() - 24.0).min(320.0)),
    );
    ui.allocate_rect(zone, Sense::hover());
    let painter = ui.painter();
    if p.drafting() {
        let s = Stroke::new(1.5, p.line_strong.gamma_multiply(0.8));
        let pts = [
            zone.left_top(),
            zone.right_top(),
            zone.right_bottom(),
            zone.left_bottom(),
            zone.left_top(),
        ];
        painter.extend(Shape::dashed_line(&pts, s, 10.0, 6.0));
        if p.brackets {
            brackets(painter, zone, p.accent);
        }
    } else {
        painter.rect(
            zone,
            p.r(),
            p.sidebar,
            Stroke::new(if p.rules { 1.0 } else { 2.0 }, p.line_strong),
            StrokeKind::Inside,
        );
    }
    let c = zone.center();
    glyph(painter, Glyph::Up, c - vec2(0.0, 52.0), 34.0, p.muted);
    painter.text(
        c - vec2(0.0, 4.0),
        Align2::CENTER_CENTER,
        "Nothing here yet",
        p.title(26.0),
        p.text,
    );
    painter.text(
        c + vec2(0.0, 28.0),
        Align2::CENTER_CENTER,
        "Drop files anywhere in this window, or press Upload files.",
        p.body(15.0),
        p.muted,
    );
}

/// A file as a small drawing sheet: type, a dimension line for its size, and a
/// title block with its name, date and piece count.
fn sheet(ui: &mut Ui, p: &Palette, f: &FileRow, selected: bool, width: f32, appear: f32) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(width, 156.0), Sense::click());
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, selected, &f.name));
    if !ui.is_rect_visible(rect) {
        return response;
    }
    let hot = response.hovered() || response.has_focus();
    let lit = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
    let on = motion::fade(ui, response.id.with("on"), selected, motion::HOVER);
    // coming in: fades up from 8 px lower
    let rect = rect.translate(vec2(0.0, (1.0 - appear) * 8.0));
    let mut painter = ui.painter().clone();
    painter.multiply_opacity(appear);
    let painter = &painter;
    let fill = mix(mix(p.main, p.raised, lit), p.hover, on);
    let edge = Stroke::new(
        motion::lerp(1.0, 2.0, on),
        mix(p.line_strong.gamma_multiply(0.8), p.accent, on),
    );
    painter.rect(rect, p.r(), fill, edge, StrokeKind::Inside);
    let inner = rect.shrink(6.0);
    painter.rect_stroke(inner, CornerRadius::ZERO, p.hairline(), StrokeKind::Inside);
    if p.brackets {
        brackets(painter, rect, mix(p.accent.gamma_multiply(0.7), p.accent, lit.max(on)));
    }

    painter.text(
        inner.left_top() + vec2(10.0, 6.0),
        Align2::LEFT_TOP,
        type_tag(&f.name),
        p.title(28.0),
        p.text,
    );
    if f.elsewhere {
        painter.text(
            inner.right_top() + vec2(-8.0, 10.0),
            Align2::RIGHT_TOP,
            "older channel",
            p.body(11.5),
            p.warn,
        );
    }
    dimension_line(
        painter,
        inner.left() + 12.0,
        inner.right() - 12.0,
        inner.top() + 66.0,
        &human_size(f.size),
        p.mono(12.0),
        p,
    );

    let band = Rect::from_min_max(pos2(inner.left(), inner.bottom() - 46.0), inner.right_bottom());
    let split = band.right() - 70.0;
    painter.hline(band.x_range(), band.top(), p.hairline());
    painter.vline(split, band.y_range(), p.hairline());
    let name = one_line(ui, &f.name, p.strong(14.5), p.text, split - band.left() - 14.0);
    painter.galley(pos2(band.left() + 8.0, band.top() + 5.0), name, p.text);
    painter.text(
        pos2(band.left() + 8.0, band.bottom() - 6.0),
        Align2::LEFT_BOTTOM,
        &f.added,
        p.mono(11.0),
        p.muted,
    );
    painter.text(
        pos2(split + 8.0, band.top() + 5.0),
        Align2::LEFT_TOP,
        f.pieces.to_string(),
        p.mono(14.0),
        p.text,
    );
    let unit = if f.pieces == 1 { "piece" } else { "pieces" };
    painter.text(
        pos2(split + 8.0, band.bottom() - 6.0),
        Align2::LEFT_BOTTOM,
        unit,
        p.body(11.0),
        p.muted,
    );
    response
}

/// A file as a Discord attachment card.
fn attachment_card(ui: &mut Ui, p: &Palette, f: &FileRow, selected: bool, width: f32, appear: f32) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(width, 74.0), Sense::click());
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, selected, &f.name));
    if !ui.is_rect_visible(rect) {
        return response;
    }
    let hot = response.hovered() || response.has_focus();
    let lit = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
    let on = motion::fade(ui, response.id.with("on"), selected, motion::HOVER);
    let rect = rect.translate(vec2(0.0, (1.0 - appear) * 8.0));
    let mut painter = ui.painter().clone();
    painter.multiply_opacity(appear);
    let painter = &painter;
    let edge = Stroke::new(motion::lerp(1.0, 2.0, on), mix(p.line, p.accent, on));
    painter.rect(rect, p.r(), mix(p.raised, p.hover, lit), edge, StrokeKind::Inside);
    glyph(
        painter,
        Glyph::File,
        pos2(rect.left() + 32.0, rect.center().y),
        36.0,
        p.accent,
    );
    let w = rect.width() - 64.0 - 44.0;
    let link = p.link;
    let name = one_line(ui, &f.name, p.strong(15.0), link, w);
    painter.galley(pos2(rect.left() + 62.0, rect.top() + 15.0), name, link);
    let meta = if f.elsewhere {
        format!("{}, older channel", human_size(f.size))
    } else {
        format!("{}, {}", human_size(f.size), f.added)
    };
    painter.text(
        pos2(rect.left() + 62.0, rect.top() + 40.0),
        Align2::LEFT_TOP,
        meta,
        p.body(13.0),
        p.muted,
    );
    glyph(
        painter,
        Glyph::Down,
        pos2(rect.right() - 24.0, rect.center().y),
        18.0,
        mix(p.muted, p.text, lit),
    );
    response
}

fn confirm_delete(ui: &mut Ui, m: &mut Model, p: &Palette, out: &mut Vec<Action>) {
    let Some(id) = m.confirm_delete.clone() else { return };
    let name = m
        .files
        .iter()
        .find(|f| f.id == id)
        .map(|f| f.name.clone())
        .unwrap_or_default();
    let modal = Modal::new(Id::unique("confirm-delete")).show(ui.ctx(), |ui| {
        ui.set_width(400.0);
        text(ui, format!("Delete {name}?"), p.strong(18.0), p.text);
        muted(ui, p, "It is removed from Discord too. This cannot be undone.");
        ui.add_space(10.0);
        ui.horizontal(|ui| {
            if button(ui, p, "Delete", Tone::Danger).clicked() {
                out.push(Action::Delete(id.clone()));
                ui.close();
            }
            if button(ui, p, "Cancel", Tone::Quiet).clicked() {
                ui.close();
            }
        });
    });
    if modal.should_close() {
        m.confirm_delete = None;
    }
}

// ---------------------------------------------------------------- transfers

fn transfers(ui: &mut Ui, m: &mut Model, p: &Palette, out: &mut Vec<Action>) {
    page_title(ui, p, "Transfers");
    ui.add_space(6.0);
    if m.transfers.is_empty() {
        text(ui, "No uploads or downloads right now.", p.strong(17.0), p.text);
        muted(ui, p, "Files you upload or download show up here with their progress.");
        return;
    }
    let rows = m.transfers.clone();
    ScrollArea::vertical().auto_shrink(false).show(ui, |ui| {
        for t in &rows {
            transfer_row(ui, p, t, out);
            if p.drafting() {
                let y = ui.cursor().top() - 4.0;
                ui.painter().hline(ui.max_rect().x_range(), y, p.hairline());
            }
        }
    });
}

fn transfer_row(ui: &mut Ui, p: &Palette, t: &TransferRow, out: &mut Vec<Action>) {
    let frame = match p.skin {
        Skin::Blueprint | Skin::Midnight => Frame::new().inner_margin(Margin::symmetric(4, 12)),
        Skin::Discord => Frame::new()
            .fill(p.raised)
            .corner_radius(p.r())
            .inner_margin(Margin::symmetric(14, 12)),
        Skin::Graphite => Frame::new()
            .fill(p.raised)
            .stroke(p.hairline())
            .corner_radius(p.r())
            .inner_margin(Margin::symmetric(14, 12)),
    };
    // an empty file counts as all done
    let pct = |done: u64| done.saturating_mul(100).checked_div(t.size).unwrap_or(100).min(100);
    let (line, ink, fraction, bar) = match &t.state {
        TransferState::Running { done, bytes_per_sec } => {
            let mut s = format!("{}% of {}", pct(*done), human_size(t.size));
            if *bytes_per_sec > 0 {
                let left = t.size.saturating_sub(*done) / bytes_per_sec;
                s.push_str(&format!(", {}/s, {}", human_size(*bytes_per_sec), time_left(left)));
            } else {
                s.push_str(", starting…");
            }
            (s, p.muted, frac(*done, t.size), p.accent)
        }
        TransferState::Paused { done } => (
            format!("Paused at {}% of {}", pct(*done), human_size(t.size)),
            p.warn,
            frac(*done, t.size),
            p.warn,
        ),
        TransferState::Failed { done, message } => (message.clone(), p.danger, frac(*done, t.size), p.danger),
        TransferState::Removing { fraction } => (
            format!("Removing from Discord ({:.0}%)", fraction * 100.0),
            p.muted,
            *fraction,
            p.muted,
        ),
        TransferState::RemoveFailed { left } => {
            let pieces = if *left == 1 {
                "1 piece".to_owned()
            } else {
                format!("{left} pieces")
            };
            (
                format!("Couldn't remove {pieces} from Discord."),
                p.danger,
                0.0,
                p.danger,
            )
        }
    };
    let g = match (&t.state, t.direction) {
        (TransferState::Removing { .. } | TransferState::RemoveFailed { .. }, _) => Glyph::Remove,
        (_, Direction::Up) => Glyph::Up,
        (_, Direction::Down) => Glyph::Down,
    };
    frame.show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.horizontal(|ui| {
            let (r, _) = ui.allocate_exact_size(vec2(30.0, 44.0), Sense::hover());
            glyph(ui.painter(), g, r.center(), 22.0, p.text);
            let width = (ui.available_width() - 230.0).max(160.0);
            ui.vertical(|ui| {
                ui.set_width(width);
                let name = one_line(ui, &t.name, p.strong(15.0), p.text, width);
                let (r, _) = ui.allocate_exact_size(vec2(width, name.size().y), Sense::hover());
                ui.painter().galley(r.min, name, p.text);
                text(ui, line, p.body(13.5), ink);
                let (bar_rect, _) = ui.allocate_exact_size(vec2(width, 4.0), Sense::hover());
                // glides between the engine's updates (a few a second) instead of jumping
                let shown = motion::follow(ui, Id::unique(("progress", t.id.as_str())), fraction, motion::PROGRESS);
                progress_line(ui.painter(), bar_rect, shown, bar, p);
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let id = || t.id.clone();
                match &t.state {
                    TransferState::Running { .. } => {
                        if button(ui, p, "Cancel", Tone::Quiet).clicked() {
                            out.push(Action::Cancel(id()));
                        }
                        if button(ui, p, "Pause", Tone::Quiet).clicked() {
                            out.push(Action::Pause(id()));
                        }
                    }
                    TransferState::Paused { .. } => {
                        if button(ui, p, "Cancel", Tone::Quiet).clicked() {
                            out.push(Action::Cancel(id()));
                        }
                        if button(ui, p, "Resume", Tone::Primary).clicked() {
                            out.push(Action::Resume(id()));
                        }
                    }
                    TransferState::Failed { .. } => {
                        if button(ui, p, "Cancel", Tone::Quiet).clicked() {
                            out.push(Action::Cancel(id()));
                        }
                        if button(ui, p, "Try again", Tone::Primary).clicked() {
                            out.push(Action::Retry(id()));
                        }
                    }
                    TransferState::RemoveFailed { .. } => {
                        if button(ui, p, "Try again", Tone::Primary).clicked() {
                            out.push(Action::Retry(id()));
                        }
                    }
                    TransferState::Removing { .. } => {}
                }
            });
        });
    });
    if !p.drafting() {
        ui.add_space(8.0);
    }
}

fn frac(done: u64, size: u64) -> f32 {
    if size == 0 {
        1.0
    } else {
        (done as f64 / size as f64) as f32
    }
}

// ---------------------------------------------------------------- settings

fn settings(ui: &mut Ui, m: &mut Model, p: &Palette, out: &mut Vec<Action>) {
    page_title(ui, p, "Settings");
    ui.add_space(4.0);
    ScrollArea::vertical().auto_shrink(false).show(ui, |ui| {
        ui.set_max_width(640.0);
        section(ui, p, "Look", |ui| {
            ui.horizontal_wrapped(|ui| {
                for skin in Skin::ALL {
                    if look_choice(ui, p, skin, m.prefs.skin == skin).clicked() && m.prefs.skin != skin {
                        out.push(Action::SetSkin(skin));
                    }
                }
            });
            ui.add_space(4.0);
            let mut calm = m.prefs.reduce_motion;
            if switch(ui, p, &mut calm, "Reduce motion").changed() {
                out.push(Action::SetReduceMotion(calm));
            }
        });
        section(ui, p, "Downloads folder", |ui| {
            ui.horizontal(|ui| {
                let shown = if m.prefs.downloads.is_empty() {
                    "Downloads"
                } else {
                    m.prefs.downloads.as_str()
                };
                text(ui, shown, p.mono(13.0), p.text);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if button(ui, p, "Change folder", Tone::Quiet).clicked() {
                        out.push(Action::ChooseDownloads);
                    }
                });
            });
        });
        section(ui, p, "Transfers", |ui| {
            ui.horizontal(|ui| {
                text(ui, "Pieces at once", p.body(15.0), p.text);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    // right to left: add 3, 2, 1
                    for n in [3u8, 2, 1] {
                        if segment(ui, p, n, m.prefs.pieces_at_once == n).clicked() && m.prefs.pieces_at_once != n {
                            out.push(Action::SetPiecesAtOnce(n));
                        }
                    }
                });
            });
            muted(
                ui,
                p,
                "More pieces at once is faster on a fast connection. 2 suits most.",
            );
            ui.add_space(4.0);
            let mut awake = m.prefs.keep_awake;
            if switch(ui, p, &mut awake, "Keep this PC awake during transfers").changed() {
                out.push(Action::SetKeepAwake(awake));
            }
        });
        section(ui, p, "Closing the window", |ui| {
            let mut quits = m.prefs.close_quits;
            if switch(ui, p, &mut quits, "Quit DiscVault when the window closes").changed() {
                out.push(Action::SetCloseQuits(quits));
            }
            muted(
                ui,
                p,
                "Off: DiscVault keeps running in the system tray, by the clock, so uploads and downloads carry on. Quit it from its icon there.",
            );
        });
        section(ui, p, "Vault channel", |ui| {
            ui.horizontal(|ui| {
                let vault = m
                    .account
                    .as_ref()
                    .and_then(|a| a.vault.clone())
                    .unwrap_or_else(|| "Not chosen yet".into());
                text(ui, vault, p.body(15.0), p.text);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if button(ui, p, "Change channel", Tone::Quiet).clicked() {
                        out.push(Action::ChangeChannel);
                    }
                });
            });
            muted(ui, p, "Files you already stored stay downloadable after a change.");
        });
        section(ui, p, "Account", |ui| {
            ui.horizontal(|ui| {
                let who = m
                    .account
                    .as_ref()
                    .map(|a| format!("Signed in as {}", a.username))
                    .unwrap_or_default();
                text(ui, who, p.body(15.0), p.text);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if button(ui, p, "Sign out of this PC", Tone::Danger).clicked() {
                        out.push(Action::SignOut);
                    }
                });
            });
            muted(ui, p, "Transfers stop. Your files stay in your Discord channel.");
        });
        section(ui, p, "About", |ui| {
            let busy = m.active_transfers() > 0;
            ui.horizontal(|ui| {
                text(ui, format!("DiscVault {}", m.version), p.body(15.0), p.text);
                let offer = match &m.update {
                    AppUpdate::Ready(_) if !busy => Some(("Restart to update", Tone::Primary, Action::RestartToUpdate)),
                    AppUpdate::Idle => Some(("Check for updates", Tone::Quiet, Action::CheckForUpdates)),
                    _ => None,
                };
                if let Some((label, tone, action)) = offer {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if button(ui, p, label, tone).clicked() {
                            out.push(action);
                        }
                    });
                }
            });
            match &m.update {
                AppUpdate::Idle => {}
                AppUpdate::Checking => {
                    muted(ui, p, "Checking for a new version…");
                }
                AppUpdate::Downloading(percent) => {
                    muted(ui, p, format!("Downloading the new version: {percent}%"));
                }
                AppUpdate::Ready(version) if busy => {
                    muted(
                        ui,
                        p,
                        format!("DiscVault {version} is ready. It installs when your transfers finish and DiscVault starts again."),
                    );
                }
                AppUpdate::Ready(version) => {
                    muted(
                        ui,
                        p,
                        format!("DiscVault {version} is ready. It installs the next time DiscVault starts, or now."),
                    );
                }
                AppUpdate::Restarting => {
                    muted(ui, p, "Installing the new version. DiscVault opens again in a moment.");
                }
            }
        });
    });
}

fn section(ui: &mut Ui, p: &Palette, title: &str, add: impl FnOnce(&mut Ui)) {
    ui.add_space(10.0);
    if p.rules {
        let y = ui.cursor().top();
        ui.painter().hline(ui.max_rect().x_range(), y, p.hairline());
        ui.add_space(10.0);
    }
    text(ui, title, p.strong(16.5), p.text);
    ui.add_space(2.0);
    add(ui);
    ui.add_space(8.0);
}

/// One look in Settings: a tiny picture of the window in that look, and its name.
fn look_choice(ui: &mut Ui, p: &Palette, skin: Skin, selected: bool) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(148.0, 116.0), Sense::click());
    response.widget_info(|| WidgetInfo::selected(Role::RadioButton, true, selected, skin.label()));
    let painter = ui.painter();
    let hot = response.hovered() || response.has_focus();
    let preview = Rect::from_min_size(rect.min, vec2(rect.width(), 86.0));
    let them = Palette::of(skin);
    let clip = painter.with_clip_rect(preview);
    clip.rect_filled(preview, p.r(), them.main);
    // a tiny version of the layout: rail, sidebar, the files
    let rail = Rect::from_min_size(preview.min, vec2(16.0, preview.height()));
    clip.rect_filled(rail, CornerRadius::ZERO, them.rail);
    let side = Rect::from_min_size(pos2(rail.right(), preview.top()), vec2(38.0, preview.height()));
    clip.rect_filled(side, CornerRadius::ZERO, them.sidebar);
    if them.rules {
        clip.vline(side.left(), side.y_range(), them.hairline());
        clip.vline(side.right(), side.y_range(), them.hairline());
    }
    let files = Rect::from_min_max(pos2(side.right(), preview.top()), preview.max);
    grid_paper(&clip, files, them);
    let area = files.shrink2(vec2(8.0, 12.0));
    match skin {
        Skin::Graphite => {
            // a details list: striped rows, one chosen
            for i in 0..5 {
                let row = Rect::from_min_size(
                    pos2(area.left(), area.top() + i as f32 * 12.0),
                    vec2(area.width(), 11.0),
                );
                if i % 2 == 1 {
                    clip.rect_filled(row, CornerRadius::ZERO, them.raised);
                }
                if i == 1 {
                    clip.rect_stroke(
                        row,
                        CornerRadius::same(1),
                        Stroke::new(1.0, them.accent),
                        StrokeKind::Inside,
                    );
                }
                clip.hline(
                    (row.left() + 4.0)..=(row.left() + 4.0 + row.width() * 0.45),
                    row.center().y,
                    Stroke::new(2.0, them.muted),
                );
            }
        }
        _ => {
            let w = (area.width() - 8.0) / 2.0;
            for i in 0..2 {
                let item = Rect::from_min_size(pos2(area.left() + i as f32 * (w + 8.0), area.top()), vec2(w, 34.0));
                if them.drafting() {
                    clip.rect_stroke(
                        item,
                        CornerRadius::same(them.radius.min(1)),
                        Stroke::new(1.0, them.line_strong),
                        StrokeKind::Inside,
                    );
                    if them.brackets {
                        let s = Stroke::new(1.5, them.accent);
                        clip.line_segment([item.left_top(), item.left_top() + vec2(6.0, 0.0)], s);
                        clip.line_segment([item.left_top(), item.left_top() + vec2(0.0, 6.0)], s);
                    }
                } else {
                    clip.rect_filled(item, CornerRadius::same(4), them.raised);
                }
            }
        }
    }
    let dot = pos2(rail.center().x, preview.top() + 12.0);
    match skin {
        Skin::Blueprint | Skin::Midnight => {
            let mark = Rect::from_center_size(dot, vec2(10.0, 10.0));
            let edge = if them.brackets { them.accent } else { them.line_strong };
            clip.rect_stroke(mark, CornerRadius::ZERO, Stroke::new(1.0, edge), StrokeKind::Inside);
        }
        Skin::Discord => {
            clip.circle_filled(dot, 5.5, them.accent);
        }
        Skin::Graphite => {
            clip.rect_filled(
                Rect::from_center_size(dot, vec2(10.0, 10.0)),
                CornerRadius::same(2),
                them.accent,
            );
        }
    }
    let lit = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
    let on = motion::fade(ui, response.id.with("on"), selected, motion::ENTER);
    let edge = Stroke::new(
        motion::lerp(1.0, 2.0, on),
        mix(mix(p.line, p.line_strong, lit), p.accent, on),
    );
    painter.rect_stroke(preview, p.r(), edge, StrokeKind::Inside);
    painter.text(
        pos2(rect.left() + 2.0, preview.bottom() + 8.0),
        Align2::LEFT_TOP,
        skin.label(),
        if selected { p.strong(14.0) } else { p.body(14.0) },
        if selected { p.text } else { p.muted },
    );
    response
}

fn segment(ui: &mut Ui, p: &Palette, n: u8, selected: bool) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(42.0, 34.0), Sense::click());
    let label = n.to_string();
    response.widget_info(|| WidgetInfo::selected(Role::RadioButton, true, selected, format!("{label} at once")));
    let painter = ui.painter();
    let hot = response.hovered() || response.has_focus();
    let lit = motion::fade(ui, response.id.with("hot"), hot, motion::HOVER);
    let on = motion::fade(ui, response.id.with("on"), selected, motion::ENTER);
    let fill = mix(mix(p.raised, p.hover, lit), p.accent, on);
    let ink = mix(p.text, p.on_accent, on);
    painter.rect(
        rect,
        p.r(),
        fill,
        match p.skin {
            Skin::Blueprint | Skin::Midnight => Stroke::new(1.0, p.line_strong),
            Skin::Graphite => p.hairline(),
            Skin::Discord => Stroke::NONE,
        },
        StrokeKind::Inside,
    );
    painter.text(rect.center(), Align2::CENTER_CENTER, label, p.mono(14.0), ink);
    response
}

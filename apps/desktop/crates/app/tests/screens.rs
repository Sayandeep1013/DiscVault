//! Every screen in every look, as snapshots (plan A1-A4, A6), plus checks that
//! buttons ask for the right thing. Snapshots render with wgpu (WARP on the
//! Windows runner). A missing or changed picture fails the test and leaves
//! `name.new.png` next to the baseline; CI uploads them for review.

use std::{cell::RefCell, sync::Arc};

use discvault::{
    model::{
        Account, Action, AppUpdate, Direction, FileRow, Gate, Model, Page, Status, Step, TransferRow, TransferState,
    },
    motion,
    skin::{self, Skin},
    view,
};
use eframe::egui;
use egui_kittest::{kittest::Queryable, Harness};

const SIZE: egui::Vec2 = egui::vec2(1040.0, 680.0);

fn harness<'a>(model: &'a mut Model, actions: &'a RefCell<Vec<Action>>) -> Harness<'a> {
    let skin = model.prefs.skin;
    // Fonts set during a frame arrive in the next one, so the first frame only
    // sets the look (as the app does before its first frame) and draws nothing.
    let mut first = true;
    let mut h = Harness::builder().with_size(SIZE).build_ui(move |ui| {
        if std::mem::take(&mut first) {
            ui.ctx()
                .add_font_provider(Arc::new(egui_system_font_provider::SystemFontProvider::new()));
            skin::apply(ui.ctx(), skin);
            // snapshots show where things settle, so nothing moves in them
            motion::freeze(ui.ctx());
            ui.ctx().request_repaint();
            return;
        }
        actions.borrow_mut().extend(view::draw(ui, model));
    });
    h.run();
    h
}

/// Snapshots one state in every look; reports every failure at the end.
fn check(name: &str, build: impl Fn() -> Model) {
    check_at(name, None, build);
}

/// Like `check`, with the widget labelled `at` scrolled into view first.
fn check_at(name: &str, at: Option<&str>, build: impl Fn() -> Model) {
    let mut errors = Vec::new();
    for skin in Skin::ALL {
        let mut m = build();
        m.prefs.skin = skin;
        let actions = RefCell::new(Vec::new());
        let mut h = harness(&mut m, &actions);
        if let Some(label) = at {
            h.get_by_label(label).scroll_to_me();
            h.run();
        }
        let file = format!("{}_{name}", skin.label().to_lowercase());
        if let Err(e) = h.try_snapshot(&file) {
            errors.push(format!("{file}: {e}"));
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

fn signed_in() -> Model {
    let mut m = Model::new();
    m.version = "0.1.0".into();
    m.gate = Gate::Ready;
    m.account = Some(Account {
        username: "riverstone".into(),
        vault: Some("#discvault in My Files".into()),
    });
    m.prefs.downloads = r"C:\Users\River\Downloads".into();
    m
}

/// Twelve files with long names, Japanese, Hindi and emoji (plan A3).
fn library() -> Model {
    let mut m = signed_in();
    let rows = [
        ("vv_a1", "Holiday in Goa 2026.mp4", 1_420_000_000, "12 Dec 2026"),
        ("vv_a2", "旅行の写真まとめ.zip", 2_380_000_000, "11 Dec 2026"),
        ("vv_a3", "परिवार की तस्वीरें.jpg", 8_400_000, "10 Dec 2026"),
        ("vv_a4", "Tax return 2025-26.pdf", 2_100_000, "9 Dec 2026"),
        ("vv_a5", "🎸 band rehearsal take 3.wav", 612_000_000, "8 Dec 2026"),
        (
            "vv_a6",
            "Project Atlas final build with every asset and the old drafts.7z",
            4_900_000_000,
            "2 Dec 2026",
        ),
        ("vv_a7", "Grandma's recipes.docx", 340_000, "28 Nov 2026"),
        ("vv_a8", "drone-footage-raw.mov", 11_200_000_000, "21 Nov 2026"),
        ("vv_a9", "Résumé (old).pdf", 180_000, "14 Nov 2026"),
        ("vv_b1", "game-saves-backup.tar.gz", 96_000_000, "3 Nov 2026"),
        ("vv_b2", "Wedding album 📷 part 2.zip", 7_300_000_000, "19 Oct 2026"),
        ("vv_b3", "notes", 2_048, "1 Oct 2026"),
    ];
    m.files = rows
        .iter()
        .map(|(id, name, size, added)| FileRow::new(id, name, *size, added))
        .collect();
    m.files[10].elsewhere = true;
    m
}

fn transfers() -> Model {
    let mut m = library();
    m.page = Page::Transfers;
    let row = |id: &str, name: &str, size: u64, direction, state| TransferRow {
        id: id.into(),
        name: name.into(),
        size,
        direction,
        state,
    };
    m.transfers = vec![
        row(
            "t1",
            "drone-footage-raw.mov",
            11_200_000_000,
            Direction::Up,
            TransferState::Running {
                done: 4_704_000_000,
                bytes_per_sec: 12_300_000,
            },
        ),
        row(
            "t2",
            "Holiday in Goa 2026.mp4",
            1_420_000_000,
            Direction::Down,
            TransferState::Paused { done: 596_400_000 },
        ),
        row(
            "t3",
            "Project Atlas final build with every asset and the old drafts.7z",
            4_900_000_000,
            Direction::Up,
            TransferState::Failed {
                done: 1_000_000_000,
                message: "Discord didn't answer. Check your connection, then press Try again.".into(),
            },
        ),
        row(
            "t4",
            "Tax return 2025-26.pdf",
            2_100_000,
            Direction::Down,
            TransferState::Removing { fraction: 0.4 },
        ),
        row(
            "t5",
            "旅行の写真まとめ.zip",
            2_380_000_000,
            Direction::Down,
            TransferState::RemoveFailed { left: 3 },
        ),
    ];
    m
}

// ------------------------------------------------------------ A2: before the library

#[test]
fn welcome() {
    check("welcome", Model::new);
}

#[test]
fn welcome_waking() {
    check("welcome_waking", || Model {
        gate: Gate::Welcome(Step::Waking),
        ..Model::new()
    });
}

#[test]
fn welcome_waiting() {
    check("welcome_waiting", || Model {
        gate: Gate::Welcome(Step::WaitingForBrowser),
        ..Model::new()
    });
}

#[test]
fn welcome_failed() {
    check("welcome_failed", || Model {
        gate: Gate::Welcome(Step::Failed("You pressed Cancel on Discord's screen.".into())),
        ..Model::new()
    });
}

#[test]
fn choose_channel() {
    check("channel", || Model {
        gate: Gate::ChooseChannel(Step::Idle),
        ..Model::new()
    });
}

#[test]
fn choose_channel_waiting() {
    check("channel_waiting", || Model {
        gate: Gate::ChooseChannel(Step::WaitingForBrowser),
        ..Model::new()
    });
}

// ------------------------------------------------------------ A1, A3: the library

#[test]
fn library_empty() {
    check("library_empty", signed_in);
}

#[test]
fn library_twelve_files() {
    check("library_files", || Model {
        status: Status::Updating,
        ..library()
    });
}

#[test]
fn library_one_selected() {
    check("library_selected", || Model {
        selected: Some("vv_a2".into()),
        ..library()
    });
}

#[test]
fn library_one_file() {
    check("library_one", || {
        let mut m = library();
        m.files.truncate(1);
        m
    });
}

#[test]
fn library_no_match() {
    check("library_no_match", || Model {
        search: "invoice".into(),
        ..library()
    });
}

#[test]
fn delete_confirm() {
    check("delete_confirm", || Model {
        selected: Some("vv_a1".into()),
        confirm_delete: Some("vv_a1".into()),
        ..library()
    });
}

// ------------------------------------------------------------ A4, A6

#[test]
fn transfers_page() {
    check("transfers", transfers);
}

#[test]
fn settings_page() {
    check("settings", || Model {
        page: Page::Settings,
        ..library()
    });
}

#[test]
fn settings_update_ready() {
    check_at("settings_update_ready", Some("Restart to update"), || Model {
        page: Page::Settings,
        update: AppUpdate::Ready("0.1.1".into()),
        ..library()
    });
}

// ------------------------------------------------------------ buttons ask for the right thing

fn click(model: &mut Model, label: &str) -> Vec<Action> {
    let actions = RefCell::new(Vec::new());
    {
        let mut h = harness(model, &actions);
        actions.borrow_mut().clear();
        h.get_by_label(label).click();
        h.run();
    }
    actions.into_inner()
}

#[test]
fn sign_in_button() {
    assert_eq!(click(&mut Model::new(), "Sign in with Discord"), vec![Action::SignIn]);
}

#[test]
fn restart_to_update_button() {
    let mut m = Model {
        page: Page::Settings,
        update: AppUpdate::Ready("0.1.1".into()),
        ..library()
    };
    let actions = RefCell::new(Vec::new());
    {
        let mut h = harness(&mut m, &actions);
        h.get_by_label("Restart to update").scroll_to_me();
        h.run();
        actions.borrow_mut().clear();
        h.get_by_label("Restart to update").click();
        h.run();
    }
    assert_eq!(actions.into_inner(), vec![Action::RestartToUpdate]);
}

#[test]
fn pick_channel_button() {
    let mut m = Model {
        gate: Gate::ChooseChannel(Step::Idle),
        ..Model::new()
    };
    assert_eq!(click(&mut m, "Pick the channel"), vec![Action::PickChannel]);
}

#[test]
fn cancel_while_waiting() {
    let mut m = Model {
        gate: Gate::Welcome(Step::WaitingForBrowser),
        ..Model::new()
    };
    assert_eq!(click(&mut m, "Cancel"), vec![Action::CancelWait]);
}

#[test]
fn rail_changes_page() {
    let mut m = library();
    assert!(click(&mut m, "Settings").is_empty());
    assert_eq!(m.page, Page::Settings);
}

#[test]
fn delete_asks_first() {
    let mut m = Model {
        selected: Some("vv_a1".into()),
        ..library()
    };
    assert!(click(&mut m, "Delete").is_empty(), "the first press only asks");
    assert_eq!(m.confirm_delete.as_deref(), Some("vv_a1"));
}

#[test]
fn choosing_a_look() {
    let mut m = Model {
        page: Page::Settings,
        ..library()
    };
    assert_eq!(click(&mut m, "Discord"), vec![Action::SetSkin(Skin::Discord)]);
    assert_eq!(click(&mut m, "Midnight"), vec![Action::SetSkin(Skin::Midnight)]);
    // the look in use is already chosen: clicking it again asks for nothing
    m.prefs.skin = Skin::Graphite;
    assert_eq!(click(&mut m, "Graphite"), vec![]);
}

#[test]
fn pause_a_transfer() {
    let mut m = transfers();
    assert_eq!(click(&mut m, "Pause"), vec![Action::Pause("t1".into())]);
}

#[test]
fn switching_motion_off() {
    let mut m = Model {
        page: Page::Settings,
        ..library()
    };
    assert_eq!(click(&mut m, "Reduce motion"), vec![Action::SetReduceMotion(true)]);
    m.prefs.keep_awake = true;
    assert_eq!(
        click(&mut m, "Keep this PC awake during transfers"),
        vec![Action::SetKeepAwake(false)]
    );
}

#[test]
fn closing_the_window_quits_switch() {
    let label = "Quit DiscVault when the window closes";
    let mut m = Model {
        page: Page::Settings,
        ..library()
    };
    assert!(
        !m.prefs.close_quits,
        "off unless asked: closing keeps DiscVault in the tray"
    );
    let actions = RefCell::new(Vec::new());
    {
        let mut h = harness(&mut m, &actions);
        h.get_by_label(label).scroll_to_me();
        h.run();
        actions.borrow_mut().clear();
        h.get_by_label(label).click();
        h.run();
    }
    assert_eq!(actions.into_inner(), vec![Action::SetCloseQuits(true)]);
}

#[test]
fn quit_while_uploading() {
    check("quit_prompt", || Model {
        page: Page::Transfers,
        quit_prompt: Some(1),
        ..transfers()
    });
}

#[test]
fn quit_prompt_buttons() {
    let mut m = Model {
        quit_prompt: Some(2),
        ..transfers()
    };
    assert_eq!(click(&mut m, "Quit"), vec![Action::QuitAnyway]);
    let mut m = Model {
        quit_prompt: Some(2),
        ..transfers()
    };
    assert_eq!(click(&mut m, "Keep running"), vec![Action::KeepRunning]);
}

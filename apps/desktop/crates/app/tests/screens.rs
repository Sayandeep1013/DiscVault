//! Every screen in every look, as snapshots (plan A1-A4, A6), plus checks that
//! buttons ask for the right thing. Snapshots render with wgpu (WARP on the
//! Windows runner). A missing or changed picture fails the test and leaves
//! `name.new.png` next to the baseline; CI uploads them for review.

use std::{cell::RefCell, sync::Arc};

use discvault::{
    model::{
        Account, Action, AppUpdate, Dialog, Direction, EditDialog, FileRow, Gate, InviteDialog, InviteRow, JoinPreview,
        JoinStep, MemberRow, MembersDialog, Model, Page, RenameDialog, Secret, ServerTile, Status, Step, TransferRow,
        TransferState, UploadDialog,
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

// ------------------------------------------------------------ shared servers (sharing plan A2-A5)

/// Four servers: River's own with folders, a film club River only downloads
/// from, a friends' server River uploads to, and a new one with no files.
fn servers() -> Model {
    let mut m = library();
    m.servers = vec![
        ServerTile::new("sp_river", "River's server", true, true, 3),
        ServerTile::new("sp_film", "Film club", false, false, 9),
        ServerTile::new("sp_trip", "旅行 仲間", false, true, 4),
        ServerTile::new("sp_new", "Quiet corner", true, true, 1),
    ];
    let place = [
        ("sp_river", "Movies", "riverstone"),
        ("sp_river", "Photos", "Mira"),
        ("sp_river", "Photos/Family", "riverstone"),
        ("sp_river", "", "riverstone"),
        ("sp_river", "Music", "Mira"),
        ("sp_river", "", "Mira"),
        ("sp_river", "", "riverstone"),
        ("sp_river", "Movies/Drone", "riverstone"),
        ("sp_film", "", "Mira"),
        ("sp_film", "Classics", "Sam"),
        ("sp_trip", "", "Kenji"),
        ("sp_river", "", "riverstone"),
    ];
    for (f, (server, folder, who)) in m.files.iter_mut().zip(place) {
        f.server = server.into();
        f.folder = folder.into();
        f.uploader = Some(who.into());
        // River owns sp_river: may change and delete anything there
        let mine = who == "riverstone" || server == "sp_river";
        f.can_edit = mine;
        f.can_delete = mine;
        f.elsewhere = false;
    }
    m
}

fn in_server(id: &str) -> Model {
    Model {
        server: Some(id.into()),
        ..servers()
    }
}

fn with_dialog(d: Dialog) -> Model {
    Model {
        dialog: Some(d),
        ..servers()
    }
}

fn join(input: &str, step: JoinStep) -> Model {
    with_dialog(Dialog::Join {
        input: input.into(),
        step,
    })
}

fn found() -> JoinStep {
    JoinStep::Found {
        code: Secret("Ab3_x-9QzPq1".into()),
        preview: JoinPreview {
            name: "Film night".into(),
            owner_name: "Mira".into(),
            members: 6,
            files: 41,
        },
    }
}

fn invite_dialog() -> Dialog {
    Dialog::Invite(InviteDialog {
        link: Some(Secret("https://discvault.onrender.com/join/Ab3_x-9QzPq1".into())),
        invites: Some(vec![
            InviteRow {
                hint: "Ab3_".into(),
                expires: Some("23 Dec 2026".into()),
                uses: 0,
                max_uses: None,
            },
            InviteRow {
                hint: "q9Zk".into(),
                expires: None,
                uses: 3,
                max_uses: Some(5),
            },
        ]),
        ..InviteDialog::new("sp_river")
    })
}

fn members(list: Vec<MemberRow>) -> Dialog {
    Dialog::Members(MembersDialog {
        server: "sp_river".into(),
        members: Some(list),
        confirm_remove: None,
        problem: None,
    })
}

fn member(id: &str, name: &str, owner: bool, can_upload: bool, joined: &str) -> MemberRow {
    MemberRow {
        user_id: id.into(),
        name: name.into(),
        owner,
        can_upload,
        joined: joined.into(),
    }
}

fn three_members() -> Vec<MemberRow> {
    vec![
        member("1", "riverstone", true, true, "1 Dec 2026"),
        member("2", "Mira", false, true, "3 Dec 2026"),
        member("3", "Sam", false, false, "15 Dec 2026"),
    ]
}

fn upload_dialog(new_folder: &str) -> Dialog {
    Dialog::Upload(UploadDialog {
        paths: vec![
            r"C:\Users\River\Videos\Goa day 2.mp4".into(),
            r"C:\Users\River\Videos\Goa day 3.mp4".into(),
        ],
        server: "sp_river".into(),
        folder: "Movies".into(),
        new_folder: new_folder.into(),
        problem: None,
    })
}

fn edit_dialog() -> Dialog {
    Dialog::Edit(EditDialog {
        file: "vv_a1".into(),
        title: "Goa 2026.mp4".into(),
        folder: "Movies".into(),
        new_folder: String::new(),
        problem: None,
    })
}

#[test]
fn servers_catalogue() {
    check("servers_catalogue", servers);
}

#[test]
fn servers_in_a_folder() {
    check("servers_folder", || Model {
        folder: "Movies".into(),
        selected: Some("vv_a1".into()),
        ..servers()
    });
}

#[test]
fn servers_search_every_folder() {
    check("servers_search", || Model {
        search: "zip".into(),
        ..servers()
    });
}

#[test]
fn servers_member_only_downloads() {
    check("servers_member", || in_server("sp_film"));
}

#[test]
fn servers_empty() {
    check("servers_empty", || in_server("sp_new"));
}

/// An older DiscVault server: the library is one implicit server.
#[test]
fn servers_older_server() {
    check("servers_implicit", || {
        let mut m = library();
        m.servers = vec![ServerTile {
            implicit: true,
            ..ServerTile::new("", "Your files", true, true, 1)
        }];
        m
    });
}

#[test]
fn join_typing() {
    check("join_typing", || {
        join("https://discvault.onrender.com/join/Ab3_x-9QzPq1", JoinStep::Typing)
    });
}

#[test]
fn join_preview() {
    check("join_preview", || {
        join("https://discvault.onrender.com/join/Ab3_x-9QzPq1", found())
    });
}

#[test]
fn join_failed() {
    check("join_failed", || {
        join(
            "Zz9_expired0",
            JoinStep::Failed("This invite is invalid or has expired".into()),
        )
    });
}

/// Without a vault channel yet: join a friend's server from the first screens.
#[test]
fn join_from_the_channel_screen() {
    check("join_from_channel", || Model {
        gate: Gate::ChooseChannel(Step::Idle),
        dialog: Some(Dialog::join()),
        ..Model::new()
    });
}

#[test]
fn invite_people() {
    check("invite_dialog", || with_dialog(invite_dialog()));
}

#[test]
fn members_as_owner() {
    check("members_dialog", || with_dialog(members(three_members())));
}

#[test]
fn members_remove_asks_first() {
    check("members_confirm", || {
        let mut d = members(three_members());
        if let Dialog::Members(m) = &mut d {
            m.confirm_remove = Some("3".into());
        }
        with_dialog(d)
    });
}

#[test]
fn members_as_member() {
    check("members_member", || Model {
        dialog: Some(Dialog::Members(MembersDialog {
            server: "sp_film".into(),
            members: Some(vec![
                member("2", "Mira", true, true, "2 Nov 2026"),
                member("1", "riverstone", false, false, "16 Dec 2026"),
            ]),
            confirm_remove: None,
            problem: None,
        })),
        ..in_server("sp_film")
    });
}

#[test]
fn leave_confirm() {
    check("leave_confirm", || Model {
        dialog: Some(Dialog::Leave {
            server: "sp_film".into(),
        }),
        ..in_server("sp_film")
    });
}

#[test]
fn upload_asks_where() {
    check("upload_dialog", || with_dialog(upload_dialog("")));
}

#[test]
fn move_or_rename() {
    check("edit_dialog", || Model {
        folder: "Movies".into(),
        selected: Some("vv_a1".into()),
        dialog: Some(edit_dialog()),
        ..servers()
    });
}

#[test]
fn join_tile_opens_join() {
    let mut m = servers();
    assert!(click(&mut m, "Join a server").is_empty());
    assert_eq!(m.dialog, Some(Dialog::join()));
}

#[test]
fn choosing_a_server() {
    let mut m = Model {
        folder: "Movies".into(),
        page: Page::Transfers,
        ..servers()
    };
    assert!(click(&mut m, "Film club").is_empty());
    assert_eq!(
        (m.server.as_deref(), m.folder.as_str(), m.page),
        (Some("sp_film"), "", Page::Library)
    );
}

#[test]
fn opening_a_folder_and_going_back_up() {
    let mut m = servers();
    assert!(click(&mut m, "Movies").is_empty());
    assert_eq!(m.folder, "Movies");
    assert!(click(&mut m, "Drone").is_empty());
    assert_eq!(m.folder, "Movies/Drone");
    // the breadcrumb leads back up
    assert!(click(&mut m, "Movies").is_empty());
    assert_eq!(m.folder, "Movies");
    assert!(click(&mut m, "Top level").is_empty());
    assert_eq!(m.folder, "");
}

#[test]
fn checking_an_invite() {
    let mut m = join("  https://discvault.onrender.com/join/Ab3_x-9QzPq1 ", JoinStep::Typing);
    assert_eq!(
        click(&mut m, "Check invite"),
        vec![Action::PreviewInvite(Secret("Ab3_x-9QzPq1".into()))]
    );
    assert!(matches!(
        m.dialog,
        Some(Dialog::Join {
            step: JoinStep::Checking,
            ..
        })
    ));
    // something that isn't an invite never reaches the server
    let mut m = join("hello there", JoinStep::Typing);
    assert!(click(&mut m, "Check invite").is_empty());
    assert!(matches!(
        m.dialog,
        Some(Dialog::Join {
            step: JoinStep::Failed(_),
            ..
        })
    ));
}

#[test]
fn joining_after_the_preview() {
    let mut m = join("Ab3_x-9QzPq1", found());
    assert_eq!(
        click(&mut m, "Join"),
        vec![Action::AcceptInvite(Secret("Ab3_x-9QzPq1".into()))]
    );
}

#[test]
fn owner_opens_invites_and_members() {
    let mut m = servers();
    assert_eq!(
        click(&mut m, "Invite people"),
        vec![Action::LoadInvites("sp_river".into())]
    );
    assert!(matches!(m.dialog, Some(Dialog::Invite(_))));
    let mut m = servers();
    assert_eq!(click(&mut m, "Members"), vec![Action::LoadMembers("sp_river".into())]);
    // a member has no Invite people
    let mut m = in_server("sp_film");
    let actions = RefCell::new(Vec::new());
    let h = harness(&mut m, &actions);
    assert!(h.query_by_label("Invite people").is_none());
    assert!(h.query_by_label("Leave server").is_some());
}

#[test]
fn making_a_link_that_never_expires() {
    let mut m = with_dialog(Dialog::Invite(InviteDialog::new("sp_river")));
    assert!(click(&mut m, "Never").is_empty());
    assert_eq!(
        click(&mut m, "Make a link"),
        vec![Action::MakeInvite {
            server: "sp_river".into(),
            days: None,
        }]
    );
    let mut m = with_dialog(invite_dialog());
    assert_eq!(
        click(&mut m, "Make a link"),
        vec![Action::MakeInvite {
            server: "sp_river".into(),
            days: Some(7),
        }],
        "7 days unless changed"
    );
}

#[test]
fn removing_a_member_asks_first() {
    let mut m = with_dialog(members(vec![
        member("1", "riverstone", true, true, "1 Dec 2026"),
        member("2", "Mira", false, true, "3 Dec 2026"),
    ]));
    assert!(click(&mut m, "Remove").is_empty(), "the first press only asks");
    assert_eq!(
        click(&mut m, "Yes, remove"),
        vec![Action::RemoveMember {
            server: "sp_river".into(),
            user: "2".into(),
        }]
    );
}

#[test]
fn leaving_a_server() {
    let mut m = in_server("sp_film");
    assert!(click(&mut m, "Leave server").is_empty());
    assert_eq!(click(&mut m, "Leave"), vec![Action::Leave("sp_film".into())]);
    assert_eq!(m.dialog, None);
}

#[test]
fn uploading_into_a_folder() {
    let paths: Vec<std::path::PathBuf> = vec![
        r"C:\Users\River\Videos\Goa day 2.mp4".into(),
        r"C:\Users\River\Videos\Goa day 3.mp4".into(),
    ];
    let mut m = with_dialog(upload_dialog(""));
    assert_eq!(
        click(&mut m, "Upload"),
        vec![Action::UploadTo {
            paths: paths.clone(),
            server: "sp_river".into(),
            folder: "Movies".into(),
        }]
    );
    // a new folder's name wins, cleaned up as the server keeps it
    let mut m = with_dialog(upload_dialog(" Movies//2025 "));
    assert_eq!(
        click(&mut m, "Upload"),
        vec![Action::UploadTo {
            paths,
            server: "sp_river".into(),
            folder: "Movies/2025".into(),
        }]
    );
}

#[test]
fn renaming_a_file() {
    let mut m = with_dialog(edit_dialog());
    assert_eq!(
        click(&mut m, "Save"),
        vec![Action::EditFile {
            id: "vv_a1".into(),
            title: Some("Goa 2026.mp4".into()),
            folder: None,
        }]
    );
    // moving it to the top level sends an empty folder
    let mut m = with_dialog(Dialog::Edit(EditDialog {
        file: "vv_a1".into(),
        title: "Holiday in Goa 2026.mp4".into(),
        folder: String::new(),
        new_folder: String::new(),
        problem: None,
    }));
    assert_eq!(
        click(&mut m, "Save"),
        vec![Action::EditFile {
            id: "vv_a1".into(),
            title: None,
            folder: Some(String::new()),
        }]
    );
}

// ------------------------------------------------------------ review fixes: rename, stopped uploads

fn rename(name: &str) -> Dialog {
    Dialog::Rename(RenameDialog {
        server: "sp_river".into(),
        name: name.into(),
        saving: false,
        problem: None,
    })
}

#[test]
fn rename_server() {
    check("rename_dialog", || with_dialog(rename("River's server")));
}

#[test]
fn renaming_a_server() {
    let mut m = servers();
    assert!(click(&mut m, "Rename server").is_empty());
    assert_eq!(m.dialog, Some(rename("River's server")));
    let mut m = with_dialog(rename("  River's films "));
    assert_eq!(
        click(&mut m, "Save"),
        vec![Action::RenameServer {
            server: "sp_river".into(),
            name: "River's films".into(),
        }]
    );
    // 1 to 60 characters, as the server asks
    for bad in ["   ".to_owned(), "x".repeat(61)] {
        let mut m = with_dialog(rename(&bad));
        assert!(click(&mut m, "Save").is_empty());
        assert!(matches!(&m.dialog, Some(Dialog::Rename(d)) if d.problem.is_some()));
    }
    // only the owner renames
    let mut m = in_server("sp_film");
    let actions = RefCell::new(Vec::new());
    let h = harness(&mut m, &actions);
    assert!(h.query_by_label("Rename server").is_none());
}

#[test]
fn a_stopped_upload_can_only_be_cancelled() {
    let mut m = signed_in();
    m.gate = Gate::Ready;
    m.page = Page::Transfers;
    m.transfers = vec![TransferRow {
        id: "up:vv_x".into(),
        name: "Film night.mkv".into(),
        size: 2_000_000,
        direction: Direction::Up,
        state: TransferState::Stopped {
            done: 1_000_000,
            message: "You're no longer in this server. Cancel removes what was uploaded.".into(),
        },
    }];
    {
        let actions = RefCell::new(Vec::new());
        let h = harness(&mut m, &actions);
        assert!(h.query_by_label("Try again").is_none());
    }
    assert_eq!(click(&mut m, "Cancel"), vec![Action::Cancel("up:vv_x".into())]);
}

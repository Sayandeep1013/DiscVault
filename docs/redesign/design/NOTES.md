# DiscVault redesign: notes on the three directions

Open `index.html` to compare them side by side. Each mockup (`drive.html`, `explorer.html`, `pieces.html`) is one self-contained file: no build step, no network, system fonts and inline SVG only. The dark strip above each window jumps to any screen; `#scene=transfers&theme=dark&size=1440` in the URL does the same.

All three share one data set and one set of flows (in `../src/core-*.js`), so the differences you see are design, not content. Edit the sources in `../src/` and run `python build.py` there to regenerate the three HTML files.

## Shared ground rules (all directions)

- **Window**: 1280 × 800 main frame; also checked at 1440 × 900 (the layouts are fluid inside the frame).
- **Icons**: one inline-SVG set on a 24 px grid, round caps and joins. Drive and Pieces use a 1.6 stroke; Explorer uses 1.45 and filled Windows-style folders.
- **Motion**: dialogs scale in (200 ms), menus pop from their origin (140 ms), the tree's children slide in (220 ms), toasts rise (220 ms), and progress moves linearly. `prefers-reduced-motion` and Settings > Reduce motion cut all of it to 1 ms.
- **States**: every button, row, tree item and menu item has hover, pressed and focus-visible states. Disabled actions say why (“Only Rohit Das can delete this”).
- **Empty and loading**: skeleton rows when a server's list loads, an empty-state mark and one clear action for empty folders, Starred, Trash and Shared with me. A waking server shows “Connecting…” in place while the saved list stays usable.
- **Keyboard**: Ctrl+K search everything, Ctrl+U upload, Ctrl+Shift+U upload a folder, Ctrl+Shift+N new folder, F2 rename, Del delete, S star, Ctrl+A, arrows and Shift+arrows, Enter, Backspace, Ctrl+L copy link, Ctrl+I details, Ctrl+J transfers, Ctrl+, settings, ? shows all keys. Shortcuts also appear in menus and tooltips.
- **Copy**: sentence case, plain verbs, and each action keeps one name through the whole flow (“Upload 192 files” leads to “The Series is uploading”).

---

## 1. Drive

**Idea.** Google Drive / OneDrive conventions so there is nothing to learn. Calm, light-first, one big white work card.

**Palette (light)**

| Role | Hex |
|---|---|
| App background | `#F2F4F8` |
| Card / surface | `#FFFFFF` |
| Text | `#1A1D24` |
| Secondary text | `#5B6271` |
| Hairline | `#E6E9EF` |
| Accent (cobalt) | `#2F5BEA` |
| Accent tint / selection | `#E7EDFF` / `#E3EAFE` |
| Folders (amber) | `#E0A030` |
| OK / warning / danger | `#14865A` / `#B25E00` / `#D03B3B` |

**Palette (dark)**: background `#111317`, surface `#191C22`, raised `#20242B`, text `#E8EAF0`, secondary `#A2A9B6`, hairline `#262A32`, accent `#7C9BFF` (text on accent `#0D1430`), folders `#E9B44C`.

**Type.** Segoe UI Variable Text 13 px for body, Segoe UI Variable Display for headings (breadcrumb 19 px, page titles 24 px, dialog titles 18 px). Weights 400 / 500 / 600 only.

**Spacing.** 4 / 8 / 12 / 16 / 24 / 32 / 48. Radii: 6 (small controls), 8 (rows), 12 (tiles), 16 (cards), 18 (pill buttons), 20 (dialogs). Rows 40 px (32 compact).

**Key components.** Raised “New” button with a menu (upload files, upload a folder, new folder, join a server); pill search bar that opens Ctrl+K; tree with per-server storage bars; avatar stack + Invite in the folder header; checkboxes on rows and a pill selection bar; details panel with “What you can do here”; mini transfer card and update status at the bottom of the sidebar.

**Strengths.** Zero learning curve; clearest for friends who only download. **Weaknesses.** No identity: it could be any cloud drive, and it doesn't explain what DiscVault does with files.

---

## 2. Explorer

**Idea.** A Windows 11 File Explorer for your Discord vault: dense, keyboard-first, native-feeling.

**Palette (light)**

| Role | Hex |
|---|---|
| Mica chrome | `#EEF2F8` |
| Tab / address / command bar | `#F9F9F9` |
| Content | `#FFFFFF` |
| Navigation pane | `#FAFBFD` |
| Text | `#1B1B1B` |
| Secondary text | `#5C5F66` |
| Hairline | `#E9ECF0` |
| Accent (Windows blue) | `#005FB8` |
| Selection / focus outline | `#D7E8FA` / `#7DB5EA` |
| Folder back / front | `#E8B33C` / `#F8D36E` |

**Palette (dark)**: chrome `#202328`, content `#191919`, nav `#1C1C1C`, raised `#2C2C2C`, text `#FFFFFF`, secondary `#C5C5C5`, hairline `#2B2B2B`, accent `#60CDFF` with black text, selection `#2F3F4F`.

**Type.** Segoe UI Variable Text 12.5 px (Explorer's density), Segoe UI Variable Display 18 px semibold for dialog titles.

**Spacing.** 4 / 8 / 12 / 16 / 20 / 24 / 32. Radii: 4 (controls, rows), 8 (menus, dialogs, tabs). Rows 28 px (24 compact).

**Key components.** Title-bar tab; back / forward / up / refresh; an address bar that becomes a text field (click blank space or Alt+D, type `Sayan's vault\The Series\Book 2`, Enter); command bar with icon buttons that show their shortcut; Sort and View menus; Home that lists servers like drives in This PC, with usage bars; details columns; a status bar with item count, selection size, connection, update progress and the next useful keys.

**Strengths.** Fastest for heavy users; most files on screen; feels native. **Weaknesses.** Least distinctive; would look out of place on the website and on non-Windows platforms; dense for a friend who only wants one file.

---

## 3. Pieces (own identity)

**Idea.** Make the thing only DiscVault does visible: every file is a run of 9 MB pieces. The brand is a disc cut into eight pieces with one lifted out. Bold in one place (the ultramarine rail and marigold pieces), quiet everywhere else. Not Discord-like: no round server icons, no Discord greys, no blurple.

**Palette (light)**

| Role | Hex |
|---|---|
| Ultramarine (rail, primary) | `#2B2BC4` |
| Ink (text, selection bar) | `#14123B` |
| Marigold (pieces, progress) | `#FFB627` |
| Paper (background) | `#F5F5FA` |
| Surface | `#FFFFFF` |
| Lilac hairline | `#E6E5F0` |
| Secondary text | `#5F5E85` |
| OK / warning / danger | `#11855A` / `#B35C00` / `#D3344A` |

**Palette (dark)**: background `#0F0E28`, surface `#16153A`, raised `#1D1B48`, text `#EEEDFF`, secondary `#A9A7D6`, hairline `#24224D`, accent `#6B6BFF`, rail `#2626B8`, marigold unchanged (the toast turns marigold on ink).

**Type.** Bahnschrift (ships with Windows 10 and 11; DIN-like, the lettering of labels and machinery) for headings, numbers, sizes and piece counts, semi-condensed where available: folder titles 38 px, page titles 34–36 px, dialog titles 22 px. Segoe UI Variable Text 13 px for body. Numbers are tabular.

**Spacing.** 4 / 8 / 12 / 16 / 24 / 32 / 48. Radii: 5 (small), 7 (buttons, rows), 10 (cards), 12 (tiles, menus), 14–16 (dialogs). Rows 42 px (34 compact).

**Key components.**
- Disc mark (inline SVG, drawn from eight ring segments).
- Ultramarine rail: server switcher card (monogram tiles, marigold for servers you own), the current server's tree, places, a transfer card with a segmented marigold bar.
- Folder header: big Bahnschrift title, counts (files, size, pieces on Discord) and a 96-cell band of the folder's pieces; while The Series uploads, the band fills in marigold and says how many pieces are still to go.
- Piece strips in every row: one tick per piece for files, one block per file for folders; they turn marigold on hover and selection.
- Details panel with a piece map on ink (every piece of the file as a square).
- Segmented progress bars everywhere, so progress reads as pieces landing.
- First run: split screen, the disc assembles from its pieces once on load (the single orchestrated animation), steps on the right.

**Strengths.** Memorable, ownable, explains the product, builds trust during long uploads, works for the website too. **Weaknesses.** Bahnschrift is Windows-only (the website would need a fallback such as a self-hosted DIN-style face, or Segoe/Inter-like system stacks); the strips need care at very small widths.

---

## Recommendation

Choose **Pieces**, and build it on Drive's interaction habits plus Explorer's keyboard layer:

1. **Pieces for the identity.** It's the only one that couldn't be mistaken for another product, and it answers the owner's complaint that the UI doesn't tell people what's happening: the pieces show it.
2. **Drive's habits.** Keep the prominent Upload/New button, selection checkboxes on hover (Pieces has none yet), the avatar stack and Invite in the header, and the white work surface.
3. **Explorer's keyboard layer.** Add a quiet status line with the next useful keys and Alt+D to type a location. Power users get speed without the density cost for everyone else.

What to build first, in this order: the first-run checklist (biggest friction today), the folder upload confirm and grouped transfers (the series use case), the calm update and connecting states (the “stuck at updating” complaint), then Ctrl+K and the account switcher.

## What the mockups don't show

- Real file pickers, real Discord sign-in, real drag of a folder from Windows (dropping files works; the folder flow uses a recent-folder shortcut).
- Real thumbnails and video previews (photos use generated placeholder art).
- Server rename, leave server and change-channel flows end in a short message instead of their own screens.
- The website. The layouts are desktop-window sized; narrow and mobile layouts were not designed here.
- Tray menu and Windows notifications.

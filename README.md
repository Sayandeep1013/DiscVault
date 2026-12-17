<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/ui/assets/brand/mark-reverse.svg">
    <img alt="DiscVault" src="packages/ui/assets/brand/mark-colour.svg" width="88" height="88">
  </picture>
</p>

<h1 align="center">DiscVault</h1>

<p align="center">A file drive that keeps your files in your own Discord server.</p>

<p align="center">
  <a href="https://github.com/Sayandeep1013/DiscVault/releases/latest"><img alt="Windows app" src="https://img.shields.io/github/v/release/Sayandeep1013/DiscVault?filter=desktop-v*&label=windows%20app"></a>
  <a href="https://www.npmjs.com/package/discvault"><img alt="CLI on npm" src="https://img.shields.io/npm/v/discvault.svg?label=cli"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

DiscVault cuts each file into 9 MiB pieces and posts them to a channel in a Discord server you own. When you download, it fetches the pieces, checks each one with SHA-256 and joins them back. The files live only in your server. DiscVault's own server keeps just the list of pieces.

On top of that it works like a normal drive: folders, search, Trash, sharing. The website, the Windows app and the command line all see the same files.

- **Website:** [discvault.onrender.com](https://discvault.onrender.com)
- **Windows app:** [DiscVault-win-Setup.exe](https://github.com/Sayandeep1013/DiscVault/releases/latest) (0.1.4 today; 0.2 with the new look is coming, see [below](#windows-app))
- **Command line:** `npx discvault init` ([npm](https://www.npmjs.com/package/discvault))

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/drive-dark.png">
  <img alt="The drive: a folder tree on the left, the files of Session 1 in the middle with two selected, and their size and piece count on the right" src="screenshots/readme/drive-light.png">
</picture>

<sub>All pictures use sample data. They follow your GitHub theme (light or dark).</sub>

## What it does

**What you'd expect from a drive**

- Folders and subfolders. Create, rename and move files and folders.
- Upload single files or whole folders. A folder keeps its tree of subfolders.
- Download single files or whole folders.
- Starred, Recent, Shared with me and Trash. Trash keeps things for 30 days, and you can restore them.
- Search everything with Ctrl+K: files, folders, settings and actions. There's also a full results page.
- Share a drive with an invite link. Links can end after 1 day, 7 days, 30 days or never, and you can revoke them. You see who joined and can remove people.
- List or grid view, light or dark, compact rows, keyboard shortcuts, and a layout that works on a phone.

**What's different**

- **Storage is your own Discord server.** DiscVault sets no quota. Your files never sit on DiscVault's server.
- **Every piece is checked.** Each piece has a SHA-256 hash, and so does the whole file. Every download is checked against them.
- **Big uploads survive.** In the Windows app, a stopped upload or download carries on from the last piece. On the website, uploading a folder again skips the files that are already there.
- **Several Discord accounts at once** (Windows app 0.2). Switch between them, or show every account's drives together under "All accounts".
- **"Open as"** (Windows app 0.2). When two of your accounts can open the same drive, you can see it the way the other one does. That's how you check what a friend will see.
- **You can see the pieces.** Each file shows how many pieces it is, and a map of where they are on Discord.

**Not there yet:** opening a file in the page (previews, playing a video), encryption, and a sync folder on the PC.

## Website

[discvault.onrender.com](https://discvault.onrender.com) runs the new drive. Sign in with Discord, pick a channel on Discord's own screen, and start uploading. There's no bot and no token to set up.

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/sign-in-dark.png">
        <img alt="The sign-in page: a dithered disc on the left, Sign in with Discord on the right" src="screenshots/readme/sign-in-light.png">
      </picture>
      <p align="center"><sub>Sign in</sub></p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/first-run-dark.png">
        <img alt="First run: three steps, sign in, connect a channel, upload your first file" src="screenshots/readme/first-run-light.png">
      </picture>
      <p align="center"><sub>First run: three steps, once</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/folder-upload-dark.png">
        <img alt="Uploading a folder: its tree of 28 folders and 192 files, the size and piece count, and where it will go" src="screenshots/readme/folder-upload-light.png">
      </picture>
      <p align="center"><sub>Upload a whole folder: you see its tree first</sub></p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/transfers-dark.png">
        <img alt="Transfers: 24 files uploading into The Series, each with its pieces filling in" src="screenshots/readme/transfers-light.png">
      </picture>
      <p align="center"><sub>Transfers, piece by piece</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/search-dark.png">
        <img alt="Search with Ctrl+K: folders and files named Session 3, each with where it is" src="screenshots/readme/search-light.png">
      </picture>
      <p align="center"><sub>Search everything with Ctrl+K</sub></p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/invite-dark.png">
        <img alt="Invite people: pick how long the link works, make a link, revoke old ones" src="screenshots/readme/invite-light.png">
      </picture>
      <p align="center"><sub>Invite people to a drive</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/accounts-dark.png">
        <img alt="The account menu: two accounts signed in, All accounts, Add another account" src="screenshots/readme/accounts-light.png">
      </picture>
      <p align="center"><sub>Two accounts (Windows app 0.2)</sub></p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="screenshots/readme/settings-dark.png">
        <img alt="Settings, Appearance: theme, row height, reduce motion, list or grid" src="screenshots/readme/settings-light.png">
      </picture>
      <p align="center"><sub>Settings</sub></p>
    </td>
  </tr>
</table>

On the website:

- Each file can be up to **100 MB**. Browsers can't post to Discord directly, so the file passes through DiscVault's server, and the cap protects that free server. For bigger files, use the Windows app.
- Whole-folder download needs Chrome or Edge. Firefox downloads the files one by one.
- The first page can take up to a minute when the server has been asleep.

## Windows app

**Today: 0.1.4.** [DiscVault-win-Setup.exe](https://github.com/Sayandeep1013/DiscVault/releases/latest) installs the app with the old look, in the Start menu, without admin rights. It updates itself from GitHub Releases. It uploads straight from your PC to Discord, with no size limit, and it pauses, resumes and survives a restart. How to install and use it: [docs/desktop/USER-GUIDE.md](docs/desktop/USER-GUIDE.md).

**Coming: 0.2, with the new look.** It's the same drive as the website, running in a small Tauri app. It isn't released yet; it's in [PR #66](https://github.com/Sayandeep1013/DiscVault/pull/66). It adds:

- the website's screens: folders, Starred, Recent, Trash, search, sharing, Settings;
- several accounts at once;
- whole-folder upload and download that resume after a quit or a restart;
- dropping files and folders from Explorer;
- `discvault://` links that open the app;
- the tray: closing the window keeps transfers running.

Installed copies of 0.1.4 will update to 0.2 by themselves. Your sign-in and settings carry over.

The app isn't code-signed yet. On first install Windows shows "Windows protected your PC": press **More info**, then **Run anyway**.

## How it works

1. **Your vault channel.** When you pick a channel, Discord gives DiscVault a webhook for it: a link that can post to that one channel and nothing else. The server stores it encrypted (AES-256-GCM). Older setups and the CLI can use your own bot instead (Settings, Drives and channels).
2. **Pieces.** A file is read as a stream and cut into 9 MiB pieces, under Discord's 10 MiB limit for servers without boosts. Each piece is hashed and posted as an attachment. Posts go out with notifications turned off, so nobody's phone buzzes for each piece.
3. **Manifest.** A small JSON record lists every piece: where it was posted and its SHA-256. It's saved in DiscVault's database and posted to the channel as a backup. Folders, stars and Trash are rows in the same database; the pieces don't move when you move a file.
4. **Download.** Discord's attachment links expire, so a fresh link is fetched just before each piece is read. Each piece is checked against its hash, and the whole file is checked when the manifest has a whole-file hash.
5. **Discord's limits.** Every client waits when Discord says to slow down. When Discord turns away DiscVault's server for a while, the website says so and says how long.

| Path | Where the bytes go |
|---|---|
| Windows app | PC → Discord, through your webhook. The server only keeps the manifest |
| Website, vault channel | Browser → DiscVault's server → Discord (browsers can't call webhooks). Up to 100 MB per file |
| Website or CLI, own bot | Through the bot, no size cap |

The server's own small Discord calls (sign-in, checking a webhook) go through a Cloudflare Worker relay, because Discord sometimes blocks the shared addresses of Render's free tier. File bytes never pass through it.

More: [docs/TECHNICAL_OVERVIEW.md](docs/TECHNICAL_OVERVIEW.md) (design and history) and [docs/redesign/ARCHITECTURE.md](docs/redesign/ARCHITECTURE.md) (the shared UI and the Tauri app). Every merge of the redesign, with its CI run and live check: [docs/redesign/LOG.md](docs/redesign/LOG.md).

## Tested limits

Measured live on 15 Dec 2026 with the Windows app's engine ([evidence](docs/desktop/evidence/2026-12-15-live-checks.md)):

| Case | Result |
|---|---|
| Empty file, 1 byte, exactly one piece, one piece plus a byte | all byte-identical after download |
| Names with accents, Japanese and emoji; a 200-character name | kept exactly |
| 25 files at once | all identical; Discord's slow-downs handled without errors |
| 1 GiB file (114 pieces) | upload 3.0 MiB/s, download 7.1 MiB/s, at most 61 MiB of memory |

Memory doesn't grow with file size: pieces are streamed, never held whole.

Since then (17 Dec, the app's engine against the live site): a nested folder of 9 files went up and came back with all 9 SHA-256 hashes matching, and uploading it again skipped all 9. Two accounts shared one drive: one uploaded and the other downloaded the same bytes. A 683 MB folder download on the website matched its hash. Details in [docs/redesign/LOG.md](docs/redesign/LOG.md).

## Repository

```
apps/
  web/              Next.js website and API (Render, PostgreSQL on Neon). Serves the drive from packages/screens
  desktop/          Rust workspace for the Windows app
    crates/vault-core   pieces, manifests, webhook and API clients (no UI)
    crates/engine       transfers, accounts, folders, resume (no UI)
    crates/shell        the Tauri 2 app (0.2)
    crates/app          the egui app (0.1.x, the released one; removed after 0.2)
    ui/                 the Tauri app's web view: packages/screens on a Tauri backend
  cli/              discvault upload / download / list (npm: discvault)
  discord-relay/    Cloudflare Worker for the server's own Discord calls
packages/
  ui/               the design system: tokens, components, fonts, logo and icons
  drive/            the DriveBackend interface, with web and fake (demo data) backends
  screens/          the drive's screens, shared by the website and the app, with a gallery
  core/             piece maker, SHA-256, manifest format, rebuilder (TypeScript)
  discord-adapter/  Discord REST client for the bot path
docs/               technical overview; docs/redesign: plan, architecture, log; docs/desktop: 0.1 app
screenshots/        README pictures (readme/) and the 0.1 app (desktop-0.1/)
```

| Stack | |
|---|---|
| Website | Next.js 15, React 19, PostgreSQL (Neon), Discord OAuth2, on Render |
| Shared UI | React 19, Geist and Geist Mono, light and dark |
| Windows app 0.2 | Tauri 2 (WebView2) on a Rust engine (tokio, reqwest); Velopack installer and updates |
| Windows app 0.1.x | Rust, egui/eframe 0.38 |
| CLI | Node.js 20+, TypeScript |
| Relay | Cloudflare Workers |
| CI | GitHub Actions: web build, tests against Postgres and a smoke test of the built site; drive, screens and ui tests with screenshots of every screen; desktop fmt, clippy, tests, an end-to-end UI run and idle CPU and memory measurements |

The pictures in this README come from the screens gallery, which renders every screen with demo data. CI uploads screenshots of it on every run (artifact `screens-shots`).

### Releasing the Windows app

1. Raise `version` in `apps/desktop/Cargo.toml` and add `docs/desktop/release-notes/vX.Y.Z.md`.
2. Merge, then push the tag `desktop-vX.Y.Z`.
3. The `Release` workflow builds the app and publishes Setup.exe, the portable zip, the update packages and their SHA-256. Installed copies pick it up within a day.

Plain `vX.Y.Z` tags are the CLI's.

## Good to know

- Anyone who has a piece's Discord link can open that piece. Don't store files that must stay secret; encryption is a planned option.
- If the channel or its messages are deleted in Discord, the files go with them.
- Keep a second copy of anything you can't lose. Discord could change its rules or limits at any time.
- The app isn't code-signed yet, so Windows shows "Windows protected your PC" on first install: **More info**, then **Run anyway**.

## Known issues

### Screen flickered while the Windows app was open (fixed in 0.1.2)

**What happened:** on some laptops with AMD Radeon graphics, the whole screen flickered while DiscVault 0.1.0 or 0.1.1 was open, and once in a while went black for a moment. Other apps were fine. It was seen on a laptop whose 144 Hz screen is driven by the AMD graphics built into the processor, with a second NVIDIA GPU.

**Why:** DiscVault draws only when something changes, so its frame rate jumps between 0 and 144. On that laptop, AMD's OpenGL driver (0.1.1) and AMD's Direct3D 12 driver both made the screen flicker when the app went idle like that; drawing at a steady rate, or on the NVIDIA GPU, stopped it. AMD's Direct3D 12 driver also kept a processor core at 100% whenever the app was idle, even in the tray.

**Fix:** from 0.1.2 the app draws through Vulkan on AMD graphics (Direct3D 12 on Intel and NVIDIA). On the same laptop: no flicker, no processor use while idle. The full log is in [docs/desktop/evidence/2026-12-15-flicker-tray-resume.md](docs/desktop/evidence/2026-12-15-flicker-tray-resume.md). 0.2 draws through WebView2 instead, so this code goes away there.

**If you still see flicker on 0.1.2 or later:**
1. Update the AMD graphics driver from AMD's website.
2. Run DiscVault on the other GPU: Windows Settings, System, Display, Graphics, add `DiscVault.exe` (in `%LOCALAPPDATA%\DiscVault\current\` for a normal install), choose **High performance**, then quit DiscVault from its tray icon and start it again.
3. [Open an issue](https://github.com/Sayandeep1013/DiscVault/issues) with your laptop model, graphics driver version and the file `%APPDATA%\DiscVault\graphics.txt` (it says how DiscVault drew).

If you set **High performance** to get around the flicker on 0.1.1, you can set it back to **Let Windows decide** on 0.1.2.

## License

MIT

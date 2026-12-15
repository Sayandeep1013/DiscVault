# DiscVault

[![Desktop release](https://img.shields.io/github/v/release/Sayandeep1013/DiscVault?filter=desktop-v*&label=windows%20app)](https://github.com/Sayandeep1013/DiscVault/releases/latest)
[![npm](https://img.shields.io/npm/v/discvault.svg?label=cli)](https://www.npmjs.com/package/discvault)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Keep big files in your own Discord server, and get them back whenever you need them.

DiscVault cuts each file into 9 MiB pieces, posts them to a channel you own, and puts them back together when you download, checking every piece with SHA-256. Your files live only in your Discord server. Use it from the website, the Windows app or the command line; a file stored from one opens in the others.

- **Website:** [discvault.onrender.com](https://discvault.onrender.com)
- **Windows app:** [DiscVault-win-Setup.exe](https://github.com/Sayandeep1013/DiscVault/releases/latest) (installs in the Start menu and updates itself)
- **Command line:** `npx discvault init` ([npm](https://www.npmjs.com/package/discvault))

## Windows app

| Library | Transfers |
|---|---|
| ![The library: files with their size drawn as a dimension line, and how many pieces each one is](screenshots/readme/desktop-library.png) | ![Transfers: an upload with speed and time left, a paused download, an error with Try again, and pieces being removed from Discord](screenshots/readme/desktop-transfers.png) |

| Discord look | Settings, with an update ready |
|---|---|
| ![The same library in the Discord look](screenshots/readme/desktop-library-discord.png) | ![Settings: pieces at once, keep the PC awake, vault channel, account, and Restart to update](screenshots/readme/desktop-settings-update.png) |

- Sign in with Discord in your browser, pick your vault channel on Discord's own screen, then drag files in. No bot, no tokens.
- Files go straight from your PC to Discord, with no size limit; DiscVault's server never carries them.
- Pause, resume and cancel. An upload or download cut short (quit, restart, lost connection) carries on where it stopped.
- Closing the window keeps DiscVault running in the system tray, so a transfer isn't lost by accident. Quit it from the tray icon, or turn on "Quit DiscVault when the window closes" in Settings.
- Two looks: Blueprint and Discord. Idle, it uses no CPU.
- Installs per user without admin rights, shows up in Windows search, and updates itself from GitHub Releases.

How to install and use it: [docs/desktop/USER-GUIDE.md](docs/desktop/USER-GUIDE.md).

## Website

| Sign in | Choose your vault channel |
|---|---|
| ![Sign in with Discord](screenshots/readme/web-signin.png) | ![Setup: make a server and channel, then Pick the channel](screenshots/readme/web-setup.png) |

| Your vault | Uploading |
|---|---|
| ![The library on the website](screenshots/readme/web-library.png) | ![The upload window: a file at piece 3 of 5, another queued](screenshots/readme/web-upload.png) |

![Settings: your vault channel with Change channel, bot servers under Advanced, sharing and joining](screenshots/readme/web-settings.png)

The library pictures (desktop and website) show sample files.

## How it works

1. **Your vault channel.** When you pick a channel, Discord gives DiscVault a webhook for it: a link that can post to that one channel and nothing else. The server stores it encrypted (AES-256-GCM). Existing setups and the CLI can use your own bot instead (Advanced).
2. **Pieces.** A file is read as a stream and cut into 9 MiB pieces, under Discord's 10 MiB limit for servers without boosts. Each piece is hashed and posted as an attachment. Posts to a vault channel have notifications turned off, so nobody's phone buzzes for each piece.
3. **Manifest.** A small JSON record lists every piece: where it was posted and its SHA-256. It is saved in DiscVault's database and posted to the channel as a backup.
4. **Download.** Discord's attachment links expire, so a fresh link is fetched just before each piece is read. Each piece is checked against its hash; the whole file is checked when the manifest has a whole-file hash.
5. **Discord's limits.** Every client waits when Discord says to slow down. When Discord turns away DiscVault's server for a while, the website says so and says how long.

| Path | Where the bytes go |
|---|---|
| Windows app | PC → Discord, through your webhook. The server only keeps the manifest |
| Website, vault channel | Browser → DiscVault's server → Discord (browsers can't call webhooks). Up to 100 MB per file |
| Website or CLI, own bot | Through the bot, no size cap |

The server's own small Discord calls (sign-in, checking a webhook) go through a Cloudflare Worker relay, because Discord sometimes blocks the shared addresses of Render's free tier. File bytes never pass through it.

Design and history: [docs/TECHNICAL_OVERVIEW.md](docs/TECHNICAL_OVERVIEW.md). The desktop app's plan, with every check: [docs/desktop/PLAN.md](docs/desktop/PLAN.md).

## Tested limits

Measured live on 15 Dec 2026 with the Windows app's engine ([evidence](docs/desktop/evidence/2026-12-15-live-checks.md)):

| Case | Result |
|---|---|
| Empty file, 1 byte, exactly one piece, one piece plus a byte | all byte-identical after download |
| Names with accents, Japanese and emoji; a 200-character name | kept exactly |
| 25 files at once | all identical; Discord's slow-downs handled without errors |
| 1 GiB file (114 pieces) | upload 3.0 MiB/s, download 7.1 MiB/s, at most 61 MiB of memory |

Memory doesn't grow with file size: pieces are streamed, never held whole.

## Repository

```
apps/
  web/              Next.js website and API (Render, PostgreSQL on Neon)
  desktop/          Windows app, Rust (egui): crates/vault-core (engine), crates/app (screens)
  cli/              discvault upload / download / list (npm: discvault)
  discord-relay/    Cloudflare Worker for the server's own Discord calls
packages/
  core/             piece maker, SHA-256, manifest format, rebuilder (TypeScript)
  discord-adapter/  Discord REST client for the bot path
docs/               technical overview; docs/desktop: plan, user guide, evidence, release notes
```

| Stack | |
|---|---|
| Website | Next.js 15, React 19, PostgreSQL (Neon), Discord OAuth2, on Render |
| Windows app | Rust, egui/eframe 0.38, tokio, reqwest; Velopack installer and updates |
| CLI | Node.js 20+, TypeScript |
| Relay | Cloudflare Workers |
| CI | GitHub Actions: web build and tests, desktop fmt, clippy, tests, screen snapshots, size budget |

### Releasing the Windows app

1. Raise `version` in `apps/desktop/Cargo.toml` and add `docs/desktop/release-notes/vX.Y.Z.md`.
2. Merge, then push the tag `desktop-vX.Y.Z`.
3. The `Release` workflow builds the app and publishes Setup.exe, the portable zip, the update packages and their SHA-256. Installed copies pick it up within a day.

Plain `vX.Y.Z` tags are the CLI's.

## Good to know

- Anyone who has a piece's Discord link can open that piece. Don't store files that must stay secret; encryption is a planned option.
- If the channel or its messages are deleted in Discord, the files go with them.
- The app isn't code-signed yet, so Windows shows "Windows protected your PC" on first install: **More info**, then **Run anyway**.

## Known issues

### Screen flickers while the Windows app is open (fixed in 0.1.2)

**What happened:** on some laptops with AMD Radeon graphics, the whole screen flickered for as long as DiscVault 0.1.0 or 0.1.1 was open. Other apps were fine. It was seen on a laptop whose 144 Hz screen is driven by the AMD graphics built into the processor, with a second NVIDIA GPU.

**Why:** up to 0.1.1 the app drew its window with OpenGL. On Windows, OpenGL goes through the graphics card maker's own driver, and AMD's OpenGL driver is known to flicker on some laptops, likely together with FreeSync (variable refresh rate). DiscVault only redraws when something changes, so its frame rate jumps between 0 and 144, and with variable refresh the screen's refresh rate jumps with it. Browsers and most Windows apps draw with Direct3D, which is why they didn't flicker. Running DiscVault on the NVIDIA GPU stopped the flicker, which points at AMD's OpenGL path.

**Fix:** from 0.1.2 the app draws with Direct3D 12 (through `wgpu`), the same way other Windows apps do. On laptops with two GPUs it stays on the power-saving one. Installed copies update by themselves; to update straight away, open Settings, About, **Restart to update**.

**If you still see flicker on 0.1.2 or later:**
1. Update the AMD graphics driver from AMD's website.
2. As a test, turn off FreeSync (or Variable Refresh Rate) in AMD Software, under Display.
3. Or run DiscVault on the other GPU: Windows Settings, System, Display, Graphics, add `DiscVault.exe` (in `%LOCALAPPDATA%\DiscVault\current\` for a normal install), choose **High performance**, then restart DiscVault.
4. If none of that helps, [open an issue](https://github.com/Sayandeep1013/DiscVault/issues) with your laptop model and graphics driver version.

If you set **High performance** to work around the flicker on 0.1.1, you can set it back to **Let Windows decide** once you have 0.1.2.

## License

MIT

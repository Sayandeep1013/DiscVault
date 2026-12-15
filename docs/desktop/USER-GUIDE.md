# DiscVault for Windows: user guide

DiscVault keeps your files in a channel of your own Discord server. Files are split into pieces of up to 9 MB, sent straight from your PC to Discord, and joined again, checked piece by piece, when you download them.

![The DiscVault library](../../screenshots/readme/desktop-library.png)

## Install

1. Open the [latest release](https://github.com/Sayandeep1013/DiscVault/releases/latest) and download **DiscVault-win-Setup.exe**.
2. Open it. Windows may show "Windows protected your PC", because the app isn't code-signed yet. Press **More info**, then **Run anyway**.
3. Setup installs DiscVault for your Windows account (no admin needed), adds it to the Start menu and opens it.

To open it later, press the Windows key and type **DiscVault**.

**Install somewhere else** (for example another drive): open a terminal in your Downloads folder and run

```text
DiscVault-win-Setup.exe --installto "D:\Apps\DiscVault"
```

**No install:** DiscVault-win-Portable.zip runs from any folder you unzip it to.

## First run

1. **Sign in with Discord.** Your browser opens Discord's sign-in. Press Authorize, then come back to the app.
2. **Pick the channel.** Discord's own screen asks which server and channel DiscVault may post to. Choose a channel only you use, for example `#vault`. Tip: mute that channel in Discord.
3. Done. The library opens.

![The first screen: Sign in with Discord](../../screenshots/readme/desktop-welcome.png)

## Every day

| To | Do |
|---|---|
| Upload | Drag files onto the window, or **Upload files** |
| Download | Select a file, **Download**, choose where |
| Delete | Select a file, **Delete**. It's removed from Discord too, and can't be undone |
| Pause, resume, cancel | **Transfers** page (the arrows button on the left) |
| Find a file | The search box, or the type filters |

### Closing the window

Closing the window doesn't stop DiscVault. It keeps running as an icon in the system tray, by the clock (Windows 11 puts new icons under the **^** arrow; drag it onto the taskbar to keep it in sight), and uploads and downloads carry on. On that icon:

- **Left click:** opens the window again. Opening DiscVault from the Start menu does the same; it never starts a second copy.
- **Right click:** **Open DiscVault** or **Quit DiscVault**. Quitting while an upload runs asks first.

Prefer the old way? Settings, **Quit DiscVault when the window closes**. Then closing the window while an upload runs asks first.

### If DiscVault stops mid-transfer

Nothing is lost: if you quit, the PC restarts or the power goes, everything comes back in **Transfers** the next time DiscVault starts.

- **Uploads** carry on from the last piece Discord accepted.
- **Downloads** carry on from the pieces already saved (in `name.part` next to where the file goes). Press **Resume**. Each saved piece is checked again first, so for a big file the bar waits a minute before it moves.

## Settings

![Settings, with an update ready to install](../../screenshots/readme/desktop-settings-update.png)


- **Look:** Blueprint or Discord.
- **Pieces at once** (1 to 3): more is faster on a fast connection.
- **Keep this PC awake during transfers.**
- **Reduce motion.**
- **Quit DiscVault when the window closes** (off: it stays in the system tray).
- **Vault channel:** Change channel. Files you already stored stay downloadable.
- **Sign out of this PC:** stops transfers and removes the sign-in from Windows Credential Manager.
- **About:** your version, Check for updates.

## Updates

DiscVault looks for a new version once a day when it starts. If there is one, it downloads it in the background and installs it the next time DiscVault starts (after you quit it from the tray icon, or restart the PC). To install straight away: Settings, About, **Restart to update** (shown when no transfer is running).

## Uninstall

Windows Settings, Apps, Installed apps, **DiscVault**, Uninstall. Your files stay in your Discord channel. Your settings and library cache are in `%APPDATA%\DiscVault`; delete that folder to remove them too.

## Limits

- One piece is at most 9 MB (Discord's limit for servers without boosts); a file can be many pieces.
- Uploads from the website stop at 100 MB per file; the desktop app has no such limit.
- Anyone with a piece's Discord link can open that piece. Don't store files that must stay secret.

## If the screen flickers

On some laptops with AMD Radeon graphics the whole screen can flicker while DiscVault is open. 0.1.2 makes it less frequent but hasn't removed it yet. What stops it for now: Windows Settings, System, Display, Graphics, add `DiscVault.exe` and choose **High performance**. More in [Known issues in the README](../../README.md#known-issues).

## Check your download

Each release lists the SHA-256 of its files. In PowerShell:

```text
Get-FileHash .\DiscVault-win-Setup.exe -Algorithm SHA256
```

The value must match the release page.

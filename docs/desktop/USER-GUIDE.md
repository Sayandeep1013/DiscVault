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

Closing the window while an upload runs asks first. If you quit anyway, the upload carries on from where it stopped the next time you open DiscVault.

## Settings

![Settings, with an update ready to install](../../screenshots/readme/desktop-settings-update.png)


- **Look:** Blueprint or Discord.
- **Pieces at once** (1 to 3): more is faster on a fast connection.
- **Keep this PC awake during transfers.**
- **Reduce motion.**
- **Vault channel:** Change channel. Files you already stored stay downloadable.
- **Sign out of this PC:** stops transfers and removes the sign-in from Windows Credential Manager.
- **About:** your version, Check for updates.

## Updates

DiscVault looks for a new version once a day when it starts. If there is one, it downloads it in the background and installs it the next time you open DiscVault. To install straight away: Settings, About, **Restart to update** (shown when no transfer is running).

## Uninstall

Windows Settings, Apps, Installed apps, **DiscVault**, Uninstall. Your files stay in your Discord channel. Your settings and library cache are in `%APPDATA%\DiscVault`; delete that folder to remove them too.

## Limits

- One piece is at most 9 MB (Discord's limit for servers without boosts); a file can be many pieces.
- Uploads from the website stop at 100 MB per file; the desktop app has no such limit.
- Anyone with a piece's Discord link can open that piece. Don't store files that must stay secret.

## If the screen flickers

Versions 0.1.0 and 0.1.1 could make the whole screen flicker on some laptops with AMD Radeon graphics. 0.1.2 fixes it; see [Known issues in the README](../../README.md#known-issues) for the cause and what to try if it still happens.

## Check your download

Each release lists the SHA-256 of its files. In PowerShell:

```text
Get-FileHash .\DiscVault-win-Setup.exe -Algorithm SHA256
```

The value must match the release page.

# DiscVault: user guide

DiscVault keeps your files in a channel of your own Discord server, and gets them back whenever you need them. It cuts each file into pieces of up to 9 MB, posts them to your channel, and joins them again when you download, checking every piece.

This guide covers the Windows app **0.1.4**, the one you download today, and the website. Version 0.2 of the app brings the website's new look (folders, Starred, Recent, Trash, search, several accounts) and is coming soon; installed copies will update to it by themselves.

![The DiscVault library in the Windows app 0.1.4](../../screenshots/desktop-0.1/library.png)

**Contents**

1. [What you need](#what-you-need)
2. [Set up: about 5 minutes, once](#set-up-about-5-minutes-once)
3. [Using the Windows app](#using-the-windows-app)
4. [The website](#the-website)
5. [Good to know before you store anything](#good-to-know-before-you-store-anything)
6. [When something goes wrong](#when-something-goes-wrong)

## What you need

- **A Discord account.** A free one is enough.
- **A Discord server of your own.** Making one is free and takes a minute (step 1 below). Use a server only you are in: anyone who can see the channel can open the pieces.
- **A Windows 10 or 11 PC** for the Windows app. That's the one to use for anything big.
- **No Windows PC** (Mac, Linux, phone): use the website, [discvault.onrender.com](https://discvault.onrender.com). It handles files up to 100 MB each.

Everyone gets their own vault. Your friends sign in with their own Discord accounts and keep files in their own servers, and nobody sees anyone else's files.

## Set up: about 5 minutes, once

### 1. Make your server and channel in Discord

In the Discord app or on [discord.com/app](https://discord.com/app):

1. In the server list on the left, press the **+** button (**Add a Server**).
2. Choose **Create My Own**, then **For me and my friends**. Give it any name, for example "My vault", and press **Create**.
3. In your new server, press the **+** next to **Text Channels**. Name the channel **discvault** and press **Create Channel**.
4. Optional: right-click the channel, **Mute Channel**, **Until I turn it back on**. DiscVault posts quietly anyway, but this keeps the channel from lighting up.

Keep this server to yourself. Don't invite anyone into it, and don't delete the channel or its messages: your files are those messages.

### 2. Install the Windows app

1. Open the [latest release](https://github.com/Sayandeep1013/DiscVault/releases/latest) and download **DiscVault-win-Setup.exe**.
2. Open it. Windows will probably say **"Windows protected your PC"**, because the app isn't code-signed yet (signing costs money). Press **More info**, then **Run anyway**.
3. Setup installs DiscVault for your Windows account (no admin needed), adds it to the Start menu and opens it.

To open it later, press the Windows key and type **DiscVault**.

Optional:

- **Install on another drive:** open a terminal in your Downloads folder and run `DiscVault-win-Setup.exe --installto "D:\Apps\DiscVault"`.
- **No install at all:** download **DiscVault-win-Portable.zip** instead and run DiscVault.exe from wherever you unzip it.

### 3. Sign in and connect your channel

![The first screen: Sign in with Discord](../../screenshots/desktop-0.1/welcome.png)

1. Press **Sign in with Discord**. Your browser opens Discord's page. Press **Authorize**, then go back to DiscVault: it carries on by itself.
   - If it says **"Waking up DiscVault…"**, wait. DiscVault's server sleeps when nobody uses it, and waking it takes up to a minute.
2. DiscVault shows **Choose your vault channel**. Press **Pick the channel**.
3. Your browser opens Discord's **"Add a webhook to"** page. Choose **your server** and the **discvault** channel, then press **Authorize**.
4. Back in DiscVault, your library opens. It's empty until you upload something.

That's all. DiscVault never asks for your Discord password and doesn't need a bot: Discord gives it a link that can post to that one channel and nothing else.

**Signing in on another PC**, or on the website, with the same Discord account shows the same library.

## Using the Windows app

### The basics

| To | Do this |
|---|---|
| **Upload** | Drag files onto the window, or press **Upload files** |
| **Download** | Press the **↓** on a file (or select it, then **Download**) and choose where to save it |
| **Delete** | Select a file, then **Delete**. It's removed from Discord too, and can't be undone |
| **Find a file** | Type in **Find a file**, or pick a type on the left (Pictures, Videos, Music and audio, Other) |
| **See progress** | The **Transfers** page: the arrows button on the left. A red number on it counts what's running |

There's no size limit. A big file is simply many pieces: a 3 GB film is about 320 pieces. Upload speed depends on your connection and on how fast Discord accepts pieces, typically a few MB per second.

### Share with friends: servers

Every Discord server where you keep DiscVault files is a **server** in DiscVault: a round tile in the column on the far left. A crown marks the ones you own. Click a tile to see that server's files, in folders, with who uploaded each one.

| To | Do this |
|---|---|
| **Invite a friend** | Open your server, press **Invite people**, pick how long the link works, then **Make a link** and **Copy link**. Send it to your friend. The full link shows only once |
| **Join a friend's server** | Open the link they sent (or press **+** at the bottom of the left column and paste it), then **Join** |
| **Upload into a server** | Press **Upload files**: DiscVault asks which server and which folder |
| **Move or rename a file** | Select it, then **Move or rename** (the uploader, or the server's owner) |
| **See or remove members** | **Members** in the server's side panel. The owner can remove people. A removed person can't come back with an old link |
| **Leave a server** | **Leave server** in the server's side panel (not possible for the owner) |

What friends can do:
- Everyone who joined can **download** the server's files. They don't need to be in your Discord server.
- To **upload** into it, they need their own channel in that Discord server: give them a role that may **Manage Webhooks** in a channel. Then, in DiscVault, Settings, **Change channel**, and they pick that channel.
- Only the person who uploaded a file, or the server's owner, can move, rename or delete it.

Only share files you have the right to share. Sharing films or other copyrighted files is the quickest way to get a Discord account or server taken down.

### The Transfers page

![Transfers: an upload with speed and time left, a paused download, an error with Try again](../../screenshots/desktop-0.1/transfers.png)

Every upload and download shows its progress, speed and time left.

- **Pause** and **Resume** whenever you like.
- **Cancel** stops it. A cancelled upload removes the pieces it already posted, and a cancelled download deletes its half-saved file.
- **Try again** appears if something failed, for example when the connection dropped. It carries on from where it stopped.

### Closing the window doesn't stop your transfers

When you close the window, DiscVault keeps running as an icon in the system tray, by the clock. Uploads and downloads carry on.

- **Can't see the icon?** Windows 11 puts new icons under the **^** arrow next to the clock. Drag the DiscVault icon from there onto the taskbar to keep it in sight.
- **Left-click** the icon to open the window again. Opening DiscVault from the Start menu does the same; it never starts a second copy.
- **Right-click** it for **Open DiscVault** or **Quit DiscVault**. Quitting while an upload runs asks first.

Prefer the close button to quit? Settings, **Quit DiscVault when the window closes**.

### If DiscVault stops in the middle of a transfer

Nothing is lost if you quit, the PC restarts, the power goes or the connection drops. The next time DiscVault starts, it says what was interrupted, and everything is back on the **Transfers** page.

- **Uploads** carry on from the last piece Discord accepted.
- **Downloads** carry on from the pieces already saved, in a file named `name.part` next to where the file goes. Press **Resume**. DiscVault checks the saved pieces first, so for a big file the bar waits a minute before it moves. Don't move or rename the `.part` file in the meantime.

Every download is checked piece by piece against what was uploaded, so a finished file is always exactly the original.

### Settings

![Settings, with an update ready to install](../../screenshots/desktop-0.1/settings-update.png)

- **Look:** four to choose from. **Graphite** (charcoal, like Windows 11; files as a list, the default), **Blueprint** (blue drafting paper), **Midnight** (navy with a dot grid and cyan, the website's first look) and **Discord** (Discord's dark client). Click one; it changes straight away.
- **Reduce motion:** fewer animations.
- **Downloads folder:** where the save window opens.
- **Pieces at once** (1 to 3): more is faster on a fast connection. Leave it at the default if unsure.
- **Keep this PC awake during transfers:** stops the PC sleeping halfway through a long upload.
- **Quit DiscVault when the window closes:** off means it stays in the tray (see above).
- **Vault channel, Change channel:** start using another channel. Files you already stored stay downloadable; they show **older channel**.
- **Sign out of this PC:** stops transfers and removes the sign-in from this PC. Your files stay in your Discord channel.
- **About:** your version, and **Check for updates**.

### Updates

DiscVault checks for a new version once a day and downloads it in the background. It installs the next time DiscVault starts (after you quit it from the tray icon, or restart the PC). To install straight away: Settings, About, **Restart to update**. That button shows when no transfer is running.

### Uninstall

Windows Settings, Apps, Installed apps, **DiscVault**, **Uninstall**. Your files stay in your Discord channel. To also remove your settings and saved sign-in, delete the folder `%APPDATA%\DiscVault` (paste that into the File Explorer address bar).

## The website

[discvault.onrender.com](https://discvault.onrender.com) works in any browser, including on a phone, Mac or Linux. Sign in with Discord, and if you haven't connected a channel yet, follow the same two steps: make a server and a **discvault** channel, then **Pick the channel**.

| Sign in | Your drive |
|---|---|
| ![Sign in with Discord](../../screenshots/readme/sign-in-light.png) | ![The drive: folders on the left, files in the middle, details on the right](../../screenshots/readme/drive-light.png) |

The website is a full drive: folders, Starred, Recent, Shared with me, Trash (kept 30 days), search (Ctrl+K), invite links and Settings. You can upload and download whole folders. It holds the same files as the Windows app: upload on one, download on the other. Compared with the Windows app:

- **100 MB per file** at most.
- Downloading a whole folder at once needs Chrome or Edge. Firefox saves the files one by one.
- Slower: files pass through DiscVault's server on their way to and from Discord (browsers aren't allowed to talk to Discord's file storage directly). The Windows app sends files straight between your PC and Discord.
- The first page can take up to a minute when the server has been asleep.
- If a page says **Discord is busy**, Discord has asked DiscVault's server to wait. The page says for how long; try again after that.

For anything big, use the Windows app.

**Command line** (for programmers): `npx discvault init`. See the [npm page](https://www.npmjs.com/package/discvault).

## Good to know before you store anything

- **Not secret.** Anyone who gets the Discord link of a piece can open that piece, and anyone in your server can see the channel. Keep the server to yourself, and don't store passwords, ID documents or anything that must stay private. Encryption is planned but not there yet.
- **Your channel is your storage.** If the server, the channel or its messages are deleted in Discord, the files go with them. DiscVault doesn't keep a copy.
- **What DiscVault's server knows:** your Discord username, your channel's webhook link (stored encrypted), and the list of your files (names, sizes, where each piece is) so your library works on every device. The file contents live only in your Discord channel.
- **Keep a second copy of anything you can't lose.** DiscVault is a free project and stores files on Discord, which could change its rules or limits at any time.
- **Use it fairly.** Discord's terms apply to what you post. Don't use DiscVault for anything you wouldn't post to Discord yourself.

## When something goes wrong

**"Windows protected your PC" when installing.** Expected: the app isn't code-signed. Press **More info**, then **Run anyway**.

**Sign-in seems stuck.** If it says "Waking up DiscVault…", wait up to a minute. If your browser didn't open, press **Sign in with Discord** again. If you closed Discord's page by mistake, start again; nothing breaks.

**I can't find my server on Discord's "Add a webhook to" page.** Only servers where you can manage webhooks are listed. A server you created yourself always is; a friend's server usually isn't. Make your own (step 1).

**DiscVault's window disappeared.** It's in the tray, under the **^** arrow by the clock. Or open DiscVault from the Start menu, which brings the window back.

**An upload or download shows an error.** Press **Try again**. It carries on from where it stopped. If it keeps failing, check your internet connection, then try later: Discord sometimes slows everyone down for a while.

**A download sits at the same percentage for a minute after Resume.** It's checking the pieces already saved. Big files take longer.

**"Couldn't reach its server".** DiscVault's server may be asleep or busy. Wait a minute and try again. Transfers already running carry on: they go straight to Discord.

**The screen flickers on a laptop with AMD Radeon graphics.** Versions 0.1.0 and 0.1.1 did this on some AMD laptops; 0.1.2 fixes it (it draws through Vulkan on AMD). Update (Settings, About, **Check for updates**). If you still see it, Windows Settings, System, Display, Graphics: add `DiscVault.exe` (in `%LOCALAPPDATA%\DiscVault\current\`), choose **High performance**, then quit DiscVault from the tray and start it again. Details in [Known issues](../../README.md#known-issues).

**Something else.** [Open an issue](https://github.com/Sayandeep1013/DiscVault/issues) and say what you did and what you saw. Include your DiscVault version (Settings, About). Never post your Discord token, links to your pieces or anything from your `%APPDATA%\DiscVault` folder except `graphics.txt`.

## Check your download

Each release lists the SHA-256 of its files. To check the installer you downloaded, in PowerShell:

```text
Get-FileHash .\DiscVault-win-Setup.exe -Algorithm SHA256
```

The value must match the one on the release page.

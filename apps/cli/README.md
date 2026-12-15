# discvault

Store and restore large files via Discord. Files are streamed, split into chunks under Discord's attachment limit, uploaded to your own private server, and rebuilt with SHA-256 verification on download.

```sh
npx discvault init
```

Requires Node.js 20+.

## Setup

The CLI works through your own Discord bot and a private server. (The [website](https://discvault.onrender.com) and the [Windows app](https://github.com/Sayandeep1013/DiscVault/releases/latest) need no bot: you just pick a channel.)

To set up the bot:

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications), add a bot, and copy its token.
2. Invite the bot to your server with permission to read and send messages and attach files.
3. Create one or more channels for file chunks and one channel for manifests.
4. Run `discvault init` and paste the bot token, server ID and channel IDs (enable Developer Mode in Discord to copy IDs).

Config is saved to `~/.discvault/config.json`.

## Commands

| Command | What it does |
|---|---|
| `discvault init` | Set up the bot token and channels |
| `discvault upload <file> [-t title]` | Upload a file |
| `discvault list` | List uploaded files |
| `discvault download <fileId> [-o path]` | Restore a file |
| `discvault share <fileId>` | Show how to share a file |

Install globally to drop the `npx`: `npm install -g discvault`.

## More

Website, Windows app, architecture and design notes: [github.com/Sayandeep1013/DiscVault](https://github.com/Sayandeep1013/DiscVault)

## License

MIT

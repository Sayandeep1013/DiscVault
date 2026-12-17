# Telegram backend: integration sketch (D11)

A sketch to judge the size of the work, not a plan. Nothing here is built before the spike
(`SPIKE.md`) and the owner's yes. Facts and sources are in `research.md`.

## Manifest

Today `packages/core/src/manifest.ts` and `vault_core::manifest` have one shape: `version: 1`, and every
piece names `discordGuildId`, `discordChannelId`, `discordMessageId`, `attachmentName`, `chunkSha256` and an
optional `attachmentId`. Both readers ignore unknown fields.

Proposal: a `backend` field, absent meaning `"discord"` (D11). Telegram manifests also use `version: 2`, so
the 0.1.2 app and today's website refuse them with "unsupported manifest version" instead of reading
Discord fields that aren't there. Discord manifests stay `version: 1` and unchanged.

```ts
type Manifest = DiscordManifest | TelegramManifest;           // discriminated by `backend`

interface DiscordManifest { version: 1; backend?: "discord"; /* ...today's fields... */ chunks: ChunkMeta[] }

interface TelegramManifest {
  version: 2; backend: "telegram";
  fileId: string; title: string; originalFilename: string; size: number; mimeType: string;
  chunkSize: number; totalChunks: number; fileSha256: string; createdAt: string;
  chunks: TelegramChunkMeta[];
}
interface TelegramChunkMeta {
  index: number;
  telegramChannelId: string;   // bare channel id (as a string: 64-bit)
  telegramMessageId: number;   // message in that channel holding the piece as a document
  attachmentName: string;      // chunkAttachmentName(fileId, index), as for Discord
  chunkSha256: string;
  telegramDocumentId?: string; // for checks only; a download always re-reads the message
}
```

Nothing that expires goes in the manifest. A Telegram download needs the document's `access_hash` and
`file_reference`; the reference expires and the channel's `access_hash` differs per account. So a client
re-reads the message (`channels.getMessages`) with its own session to get a fresh document, as the Discord
code refreshes attachment links today. The manifest backup is itself a message in the channel, like the
Discord manifest copy. `checkVaultManifest` gets a Telegram branch: every piece must be in the vault's
channel.

## Piece size

Telegram takes one document of up to 2 GB per message (4 GB with Premium), sent as parts of at most 512 KB.
Pieces stay: they give a SHA-256 per piece, a retry of one piece instead of the file, and parallelism.
Proposal: **512 MiB pieces** (1024 parts), well under the free cap, so a 2 GB file is 4 messages instead of
about 230. Teldrive uses 500 MB chunks. Against it: official clients download files over 20 MB 2 at a time
per data centre, under 20 MB 5 at a time. The spike compares 9 MiB pieces with one 2 GB piece and settles it.
The web check's `MAX_PIECE_BYTES` (10 MiB) becomes per backend.

## Sharing

| DiscVault today (Discord) | With Telegram |
|---|---|
| A server is a Discord guild (D1) | A server's storage is one **private Telegram channel**, made by the owner's app. `spaces` gets `backend` and `telegram_channel_id` |
| Members download through the server, which uses the uploader's webhook token (D4). They need no Discord account | Nobody can download a Telegram piece without a logged-in Telegram account that can see the channel. The server can't fetch bytes for members without holding someone's session and carrying every byte itself (rejected, as for Discord in D4). So **every member needs a Telegram account and must join the channel** |
| A DiscVault invite adds a `space_members` row (D3, D9) | The invite still decides who sees the catalogue. On accept, the member's app gets a channel join link. Best: a join-request link (`creates_join_request`) that the owner's app (or a DiscVault bot made admin of the channel) approves only for Telegram ids linked to accepted members |
| Removing a member sets `status = 'removed'` (D7) | Also ban them from the channel (`channels.editBanned`, or the bot's `banChatMember`). Until then they can still read the channel in any Telegram client: removal needs the owner's app or a bot to act |
| Uploading needs your own webhook in that guild (D5) | Uploading needs channel admin rights to post. The owner promotes uploaders. Same model as "Manage Webhooks" |
| Only the poster's webhook can delete its pieces | Admins with delete rights can delete anyone's messages. The owner's delete is easier; an uploader's mistakes are not contained |

One consequence to weigh: members see the raw channel in their own Telegram apps (a list of `.bin` pieces),
and anyone with access can forward pieces out. Discord members never see the channel.

## Desktop app

- An MTProto client in `vault-core`: **grammers** 0.12.0 is the only Rust option (pre-1.0, unaudited, no
  documented parallel part upload; `research.md` section 4). It must handle file DC migration
  (`FILE_MIGRATE_X`), `FLOOD_WAIT_X` and `FLOOD_PREMIUM_WAIT_X` (free accounts slow 10× after tens of GB),
  parallel parts, and expired `file_reference`s. Expect to write some of this ourselves.
- A login screen: phone number, login code (sent to the user's other Telegram apps or by SMS), and the 2FA
  password if set. The session key is a full account login: store it like a password (Windows DPAPI /
  Credential Manager), never in plain files, never sent to the DiscVault server.
- The owner's api_id and api_hash ship in the app (as Telegram's own open-source apps do) or each user brings
  their own: an open question for the terms (`research.md` section 3).
- Screens: "Connect Telegram", pick or create the storage channel, join a server's channel on invite accept.
  The upload and download workers get a second backend behind the same piece queue; `pieces_at_once` and the
  progress UI stay.
- Exe budget (15 MB): grammers' size is not measured yet; check it in a build on CI.
- The website can list Telegram files but can't download them without an MTProto client in the browser
  (mtcute can run there; GramJS is archived); first version: desktop only.

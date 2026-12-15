# Plan: shared servers, a catalogue, faster transfers, Telegram

Started 16 Dec 2026. The owner's idea, in their words: "just like Discord, you add the servers in our app
too and you can visit them to download the video you want." Friends join your server, see a proper
catalogue like a drive, download what they want, and add their own files.

Each item below ends with a *Check* line. An item is ticked only when that check has passed. Evidence goes in
`docs/sharing/evidence/`.

## 1. What already exists (16 Dec)

- **Files already go to everyone in a server.** `listVaultFiles` shows a file to its owner and to anyone with a
  vault (bot or webhook) in the same Discord server (`files.guild_id`).
- **Download links come from the uploader's webhook.** `file-pieces.ts` `reach()` uses the token of the
  webhook that posted the file. So a member can download anyone's file without holding that webhook. The
  desktop app already asks `/api/v2/files/:id/links` for files it can't reach itself.
- **What's missing:**
  - A server you can see, name and invite people to.
  - Members who don't post into it.
  - Removing a member.
  - More than one active vault per user (today a new Pick the channel turns off the old one).
  - Folders.
  - The uploader's name on a file.
  - The screens for all of this.

## 2. Decisions

| # | Decision | Why | Rejected |
|---|---|---|---|
| D1 | A **DiscVault server** is a Discord server (guild) that has DiscVault files. There is one per guild, stored in a new `spaces` table. The screens call it a "server", like Discord does | The owner thinks in Discord servers. Files are already grouped by `guild_id` | A separate "space" concept with no link to Discord |
| D2 | **The catalogue lives in DiscVault's database.** Pieces and a backup copy of each manifest stay on Discord | A webhook can't read a channel. Reading as the user's own Discord account is a self-bot, against Discord's terms | Members reading the Discord channel through their own Discord login |
| D3 | **Membership is a row in `space_members`.** You become a member by accepting an invite link, or by connecting your own vault channel in that guild. Existing bot and webhook vaults are backfilled as members | Lets you share with a few people, not a whole Discord server. Needs no Discord permissions for people who only download | Everyone in the Discord server joins automatically. That needs the `guilds` scope and a relay change: possible later (section 7) |
| D4 | **People who only download** don't need to be in the Discord server and have no webhook. Their links come from the server, using the uploader's webhook (as today) | Friends join with one link | Giving members a webhook link, which would let them delete anyone's pieces |
| D5 | **Uploading into a server needs your own webhook in that guild** (Pick the channel, inside that Discord server). Each user may have **one active vault per guild** | Only you can delete what your webhook posted. The owner decides who uploads by giving them a Discord role with "Manage Webhooks" on the channel | Members uploading through the owner's webhook |
| D6 | **The person who creates the server is its owner.** They can rename it, make and revoke invites, remove members, and remove any file. When you connect a vault in a guild that has no server yet, a server is made with you as owner, named "<username>'s server" until renamed. Backfill: the earliest connected user owns it | Simple, and works without asking Discord who owns the guild | Reading the guild owner from Discord (needs the `guilds` scope) |
| D7 | **Removing a member** sets `status = 'removed'`. It is never undone by connecting a vault again. A removed member's files stay listed; the owner can delete them | A kicked person must not come back just by picking a channel | Deleting the row, which an automatic re-join would undo |
| D8 | **Folders are a path on the file row** (`files.folder`, `''` = top level, `Movies/2024`). They are not stored in the manifest, so moving a file changes nothing on Discord. Folders exist while a file is in them | Moving files is free. Nothing extra to clean up | Folder rows. Separate channels per folder |
| D9 | **Invite codes are secrets.** 12 random characters (URL-safe base64 of 9 bytes). Only the SHA-256 is stored, plus the first 4 characters as a hint. Default: expires in 7 days, unlimited uses. Revocable | The same treatment as session tokens | Keeping codes readable |
| D10 | **Several storage channels only if measured** (section 5). Folders and servers handle order. Speed work starts with download parallelism | Webhook post limits measured so far (5 per ~1 s per webhook) are far above home upload speeds. The per-channel limit is unknown | Building multi-channel first |
| D11 | **Telegram is a second backend only after a spike** (section 6). The manifest gets a `backend` field (`discord` when absent) | Bot API limits (50 MB up, 20 MB down) need a user-account login (MTProto) or a self-hosted Bot API server to be useful | Building it straight away |

## 3. Data (Postgres, `apps/web/src/lib/db.ts`, created in the `db()` init like the other tables)

```sql
CREATE TABLE IF NOT EXISTS spaces (
  id          TEXT PRIMARY KEY,          -- 'sp_' + 12 url-safe random chars
  guild_id    TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,             -- 1..60 chars, trimmed
  owner_id    TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS space_members (
  space_id    TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'member',   -- 'owner' | 'member'
  status      TEXT NOT NULL DEFAULT 'active',   -- 'active' | 'removed'
  joined_at   TEXT NOT NULL,
  PRIMARY KEY (space_id, user_id)
);
CREATE TABLE IF NOT EXISTS space_invites (
  code_hash   TEXT PRIMARY KEY,          -- sha256 hex of the code
  code_hint   TEXT NOT NULL,             -- first 4 chars
  space_id    TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  expires_at  TEXT,                      -- null = never
  max_uses    INTEGER,                   -- null = unlimited
  uses        INTEGER NOT NULL DEFAULT 0,
  revoked_at  TEXT
);
ALTER TABLE files ADD COLUMN IF NOT EXISTS folder TEXT NOT NULL DEFAULT '';
```

**Backfill** (idempotent, in init, in its own try/catch like the `guild_id` backfill):

- For each `guild_id` in `bot_configs` with no space, make one. The owner is the user with the earliest
  `created_at` in that guild, and the name is `guild_name`, or "<username>'s server" when that is empty.
- Then insert an `active` member row (role `member`, or `owner` for the owner) for every `(user, guild)` in
  `bot_configs`, `ON CONFLICT DO NOTHING`.

**The access rule, in one place.** `memberSpaceIds(userId)` returns the spaces with an active member row.
Every listing, link, download and delete check uses it. `userHasGuild` becomes "an active member of the space
for that guild". You can always see a file you own (`owner_id = me`), even after you've been removed.

**Folder rule** (`lib/folders.ts`):

- Trim the input.
- Split on `/` and drop empty segments.
- Each segment is 1-64 characters, has no control characters, and isn't `.` or `..`.
- Join with `/`. The whole path is at most 255 characters. `''` is the top level.

## 4. API (all under `/api/v2`, session auth as today; JSON errors `{ error }`)

Existing routes keep working for the desktop app 0.1.2 (fields are only added).

| Method and path | Who | Request | Response |
|---|---|---|---|
| `GET /servers` | signed in | | `{ servers: Server[] }` |
| `PATCH /servers/:id` | owner | `{ name }` | `{ server: Server }` |
| `GET /servers/:id/members` | member | | `{ members: Member[] }` |
| `DELETE /servers/:id/members/:userId` | owner (anyone but the owner), or yourself (leave; the owner can't leave) | | `{ ok: true }` |
| `POST /servers/:id/invites` | owner | `{ expiresInDays?: 1 \| 7 \| 30 \| null, maxUses?: int 1..100 \| null }` | `{ invite: Invite & { code, url } }`. The code is shown this once |
| `GET /servers/:id/invites` | owner | | `{ invites: Invite[] }`, live ones (not revoked or expired, uses left) |
| `DELETE /servers/:id/invites/:hint` | owner | | `{ ok: true }`. Revokes live invites with that hint in that server |
| `GET /invites/:code` | anyone (no auth) | | `{ server: { name, ownerName, memberCount, fileCount } }` or 404 "This invite is invalid or has expired" |
| `POST /invites/:code/accept` | signed in | | `{ server: Server }`. 403 "You were removed from this server" if removed. Already a member: 200, and `uses` is not counted |
| `GET /files` | signed in | | as today, plus each file gets `serverId`, `folder`, `uploader: { id, name } \| null`, `webhookId \| null`, `canEdit`. `postedBy: "this-vault"` now means "posted by any of your active vault webhooks" |
| `POST /files` | signed in | as today, plus `guildId?` (which of your active vaults; default the newest) and `folder?` | as today. 403 if you were removed from that server |
| `PATCH /files/:id` | uploader or server owner | `{ title?, folder? }` | `{ ok: true }` |
| `DELETE /files/:id` | uploader **or server owner** | | as today. The server uses the uploader's webhook, which it holds |
| `GET /vault` | signed in | | as today, plus `vaults: [{ guildId, channelId, webhookId, connectedAt, serverId, webhookUrl? }]`, one per guild where you have an active webhook. `webhookUrl` goes to desktop sessions only, as today |

```ts
type Server = {
  id: string; guildId: string; name: string;
  role: "owner" | "member";
  canUpload: boolean;            // you have an active webhook vault in this guild
  memberCount: number; fileCount: number; totalBytes: number;
};
type Member = { userId: string; name: string; avatarUrl: string | null; role: "owner" | "member"; canUpload: boolean; joinedAt: string };
type Invite = { hint: string; createdAt: string; expiresAt: string | null; maxUses: number | null; uses: number };
```

**The invite URL** is `${APP_URL}/join/<code>`. On the website, `/join/[code]` shows the preview, then
signs you in with Discord (keeping the code through sign-in), accepts, and opens the server. In the desktop
app you paste the link or the bare code into **Join a server**.

**Pick the channel** (`saveWebhookVault`) turns off only your older webhook vaults **in the same guild**.
Then it makes the space if missing (you become owner) and adds you as an active member, unless you were
removed: then the vault is saved, but uploads into that guild are refused with 403 (D7).

## 5. Speed (D10)

- **Measure first.** A small kit (`docs/sharing/speed-kit/`) posts tiny attachments through one webhook, then
  two webhooks in one channel, then two channels, and records Discord's `X-RateLimit-*` headers and any 429s.
  It also times downloads of pieces at 1, 3 and 6 at once. It needs a webhook URL in an env var and never
  prints the token.
- **Then decide.** If one channel caps posts below ~1 a second (9 MB/s), add more channels per vault: the
  manifest already records the channel of each piece. Downloads: raise `pieces_at_once` (today 2, at most
  3) if 6 is measurably faster.

## 6. Telegram (D11)

A spike, not a feature:

- Log in as a Telegram user account (MTProto: api_id and api_hash from my.telegram.org, a phone number and
  a code).
- Make a private channel, upload a 2 GB piece, read it back, and time both ways.
- Try an account limit check.
- Record what the terms allow.

The owner supplies the test account. Output: `docs/sharing/evidence/telegram-spike.md`, then the owner
decides yes or no.

## 7. Later, not now

- Everyone in the Discord server joins automatically (the `guilds` scope, a relay allowlist change, checked at sign-in).
- Moving ownership to someone else.
- Members making invites.
- Reed-Solomon parity.
- Encryption.

## 8. Work items

### Server (website backend)
- [ ] S1 Tables, backfill, `memberSpaceIds`, access rule switched over. *Check: vitest (CI): backfill makes one owner per guild; a removed member sees no files but their own; `userHasGuild` follows membership.*
- [ ] S2 Pick the channel keeps one active vault per guild; makes or joins the space; removed stays removed. *Check: vitest (CI).*
- [ ] S3 `/servers`, members, leave and remove. *Check: vitest (CI): owner-only actions refuse members with 403; the owner can't leave.*
- [ ] S4 Invites: create, list, revoke, preview, accept (expiry, max uses, revoked, removed member, already a member). *Check: vitest (CI); the code is never stored or logged.*
- [ ] S5 Files: `folder`, `uploader`, `serverId`, `canEdit`; `POST` with `guildId`/`folder`; `PATCH`; owner delete. *Check: vitest (CI); the existing v2 tests still pass.*
- [ ] S6 `/vault` `vaults[]`. *Check: vitest (CI): a browser session never gets `webhookUrl`.*

### Website
- [ ] W1 A server rail on the library page (Discord-like), a catalogue per server: folders, breadcrumb, search, uploader, size, date. *Check: component tests (CI) and a live look.*
- [ ] W2 Server settings: rename, members (remove), invites (create, copy, revoke). *Check: component tests (CI).*
- [ ] W3 `/join/[code]`: preview, sign-in and back, accept, open the server. *Check: live with the spare account.*
- [ ] W4 Move or rename a file (folder picker). *Check: component test (CI).*

### Desktop app
- [x] A1 `vault-core` API client for the new routes and fields (serde, unknown fields ignored). *Check: wiremock tests (CI).* Done: `vault-core/tests/servers.rs`, CI run 49656541494.
- [x] A2 A server rail on the left (round initials, owner badge, "+" for Join a server), catalogue per server with folders, breadcrumb and search. *Check: screen snapshots (CI) in all four looks.* Done: `servers_catalogue`, `servers_folder`, `servers_search`, `servers_member`, `servers_empty`, `servers_implicit` snapshots, CI run 49656541494.
- [x] A3 Join a server (paste link or code), Invite people (owner: make a link, copy it), Members, Leave. *Check: snapshots and wiremock flow tests (CI).* Done: `join_*`, `invite_dialog`, `members_*`, `leave_confirm` snapshots, click tests in `tests/screens.rs`, wiremock flows in `servers.rs`, CI run 49656541494.
- [x] A4 Upload asks which server (only those where you can upload) and which folder; uses that guild's webhook. *Check: wiremock test (CI): the right webhook URL is used and `guildId` and `folder` are sent.* Done: `uploads_with_that_servers_webhook_and_saves_its_guild_and_folder`, `a_file_is_fetched_through_the_webhook_that_posted_it`, `upload_dialog` snapshot, CI run 49656541494.
- [x] A5 Move or rename a file. *Check: wiremock test (CI).* Done: `moves_and_renames_a_file`, `edit_dialog` snapshot, CI run 49656541494.
- Review fixes on PR #31: leaving or being removed stops uploads into that server and removes their pieces, `/servers` failures keep the servers we had, replies for a closed dialog are dropped, "Other files" holds your files from servers you left, Rename server for owners. CI run 49665379158.
- Second review fixes on PR #31: leaving forgets the server at once and cleans up in the background, refreshes are numbered so an older one can't bring a server back, deletes for webhooks this PC doesn't know go through the server (`POST /api/v2/webhooks/:id/messages/delete`; kept for a later start while the route is missing), sign-out drops the delete list, two 404s in a row before "older server", uploads wait while the servers are unknown, dialog problems carry their server id or code. Worker tests against wiremock. CI run 49673643175.

### Speed and Telegram
- [ ] P1 Speed kit and its results. *Check: evidence file with the headers seen.*
- [ ] T1 Telegram spike. *Check: evidence file; owner decision recorded here.*

### Live
- [ ] L1 Spare account owns a server, invites a second account; the second downloads a file it doesn't own (SHA-256 equal); the owner removes it; the removed account loses the server. *Check: evidence file.*

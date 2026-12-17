# Telegram as a second backend: research (T1)

Researched 16 Dec 2026. Every page was read on that date. "Undated" means the page shows no date. Each
claim is labelled **[official]** (Telegram says it), **[report]** (users or third parties) or
**[unverified]**. Quotes came through a web reader; the two marked "checked" were re-read word for word.

## 1. File size limits

| Path | Upload | Download | Source |
|---|---|---|---|
| User account (MTProto), free | 2 GB per file (4000 parts × 512 KB) | any size | [official] [telegram.org/faq](https://telegram.org/faq) (undated): files "of up to 2 GB each"; [core.telegram.org/api/config](https://core.telegram.org/api/config) (undated): `upload_max_fileparts_default` = 4000, "multiply by 524288" |
| User account, Premium | 4 GB per file (8000 parts) | any size | [official] [telegram.org/blog/700-million-and-premium](https://telegram.org/blog/700-million-and-premium) (19 Jun 2022): "send 4 GB files"; `upload_max_fileparts_premium` = 8000 |
| Bot API, Telegram's cloud server | 50 MB | 20 MB | [official] [core.telegram.org/bots/faq](https://core.telegram.org/bots/faq) (undated); [core.telegram.org/bots/api](https://core.telegram.org/bots/api) (latest changelog Bot API 10.5, 22 Nov 2026): "The maximum file size to download is 20 MB" |
| Bot API, self-hosted `telegram-bot-api --local` | 2000 MB | no limit | [official] [github.com/tdlib/telegram-bot-api](https://github.com/tdlib/telegram-bot-api) (undated): "Download files without a size limit", "Upload files up to 2000 MB" |

**MTProto part rules** ([official] [core.telegram.org/api/files](https://core.telegram.org/api/files), undated,
checked): parts are at most 512 KB ("512KB must be evenly divisible by part_size"); "Use
upload.saveBigFilePart in case the full size of the file is more than 10 MB"; downloads (`upload.getFile`)
read at most 1 MB per request, 4 KB aligned. So today's 9 MiB DiscVault piece is a "small" file (about 18
parts).

**Total storage** is presented as unlimited ([official] [telegram.org](https://telegram.org/), undated: "no
limits on the size of your media and chats"; [telegram.org/tos](https://telegram.org/tos), undated:
"unlimited cloud storage"). No retention period for cloud files is published.

## 2. Speed, and whether free accounts are throttled

- **Free accounts are throttled, both ways, after heavy use.** [official]
  [core.telegram.org/api/files](https://core.telegram.org/api/files) (undated, checked): `FLOOD_PREMIUM_WAIT_X`
  "Indicates that upload speed is limited because the current account does not have a Premium
  subscription", and the same for downloads; "This error can only be received when the user has uploaded tens
  of gigabytes or more."
- **The Premium factor is 10×.** [official] [core.telegram.org/api/config](https://core.telegram.org/api/config)
  (undated): `upload_premium_speedup_upload` = 10, `upload_premium_speedup_download` = 10. Also: official clients
  keep at most `small_queue_max_active_operations_count` = 5 parallel downloads per data centre for files under
  20 MB, and `large_queue_max_active_operations_count` = 2 above that.
- **The 2022 "faster downloads" claim is true, but it is a cap on free accounts, not a boost.** [official]
  Premium blog (19 Jun 2022): Premium downloads "at the fastest possible speed"; [telegram.org/faq_premium](https://telegram.org/faq_premium)
  (undated): Premium "lifts any media download speed limits from your account on Telegram's side".
- **Confirmed to the press: 10× slower for heavy free users.** [report] [trashbox.ru, 4 Apr 2024](https://trashbox.ru/link/2024-04-04-budet-ogranichivat-skorost-zagruzki-v-10-raz):
  a Telegram representative said it applies to non-Premium users moving "disproportionately large volumes".
  No threshold given.
- **Monthly allowance.** [report] Telegram Desktop maintainer, [tdesktop #27938](https://github.com/telegramdesktop/tdesktop/issues/27938)
  (28 May 2024): throttling "once they exceed some amount of monthly non-speed-limited upload amount". A user
  in the same thread: "upload stops for 15 seconds every 12mb". [tdlib/td #3003](https://github.com/tdlib/td/issues/3003)
  (Jul 2024): `FLOOD_PREMIUM_WAIT_15` on a 50 MB upload; "Rate limits are up to the server."
- **Speeds people report** [report]:

| Source | Date | Reported |
|---|---|---|
| [teldrive #561](https://github.com/tgdrive/teldrive/issues/561) | Apr 2026 | ~5 MB/s total across 4 parallel transfers |
| [teldrive #620](https://github.com/tgdrive/teldrive/issues/620) | Oct 2026 | 1 MB/s upload |
| [teldrive #645](https://github.com/tgdrive/teldrive/issues/645) | Nov 2026 | ~10 MB/s upload |
| [teldrive PR #615](https://github.com/tgdrive/teldrive/pull/615) | Oct 2026 | ~20 MiB/s download, ~10 MiB/s upload per account at a 20 requests/s cap |
| [tdl #490](https://github.com/iyear/tdl/issues/490), [#576](https://github.com/iyear/tdl/issues/576), [#724](https://github.com/iyear/tdl/issues/724) | 2024 | 4.6 MB/s on 2.5 Gbps; ~5 Mbps on 1 Gbps; 10 MB/s falling to 2 MB/s |

  The volume that starts throttling is **[unverified]**: Telegram doesn't publish it.

## 3. Terms, monitoring and bans

- **API Terms** ([official] [core.telegram.org/api/terms](https://core.telegram.org/api/terms), undated): 2.1 "You
  must obtain your own api_id for your application"; 2.2 users "must be aware of the fact that your app uses
  the Telegram API"; 1.4 no "actions on behalf of the user without the user's knowledge and consent"; 4.1-4.2
  a breach not fixed in 10 days can end "your access to Telegram API". **Nothing about storage use or
  automating your own account.** A DiscVault app that the user logs into knowingly, with DiscVault's own
  api_id, fits the letter of these terms.
- **Observation** ([official] [core.telegram.org/api/obtaining_api_id](https://core.telegram.org/api/obtaining_api_id),
  undated): "all accounts that log in using unofficial Telegram API clients are automatically put under
  observation"; client libraries "are strictly monitored"; accounts used for "flooding, spamming, faking
  subscriber and view counters" are banned forever; wrong bans go to recover@telegram.org.
- **Terms of Service** ([official] [telegram.org/tos](https://telegram.org/tos), undated): bans spam, scams,
  copyright infringement and illegal content; breaking them "may result in a temporary or a permanent ban".
  Nothing on storage use.
- **Errors** ([official] [core.telegram.org/api/errors](https://core.telegram.org/api/errors), undated): 420
  `FLOOD_WAIT_X` (wait X seconds); `FLOOD_PREMIUM_WAIT_X` (wait, or buy Premium); `FILE_PARTS_INVALID`;
  `FILE_PART_X_MISSING`.
- **Maintainers warn of false bans** [report]: [gotd/td SUPPORT.md](https://raw.githubusercontent.com/gotd/td/main/.github/SUPPORT.md)
  (undated): misuse can "ban all your accounts forever", the system often bans wrongly, "Use bots whenever
  possible"; [Telethon v2 FAQ](https://docs.telethon.dev/en/v2/developing/faq.html) (undated): third-party
  libraries can make accounts "appear banned"; use "well-established accounts"; check with @SpamBot.

## 4. Client libraries (registries read 16 Dec 2026)

| Language | Library | Latest | Status |
|---|---|---|---|
| Rust | [grammers](https://codeberg.org/Lonami/grammers) (`grammers-client`) | 0.12.0, 8 Nov 2026 | Active (0.9 Feb, 0.10 Jul, 0.11 Oct 2026). Pre-1.0, breaking minor releases, README: "this code has not been audited". [docs.rs](https://docs.rs/grammers-client/0.12.0/grammers_client/client/struct.Client.html) has `upload_file`, `upload_stream`, `iter_download`, `download_media`; no documented parallel part upload |
| TypeScript | [mtcute](https://github.com/mtcute/mtcute) (`@mtcute/core`) | 0.32.9, 5 Dec 2026 | Active; Node, Bun, Deno, browsers. [mtcute.dev](https://mtcute.dev/): "Tested on a personal account and a few small-load bots, YMMV" |
| TypeScript | GramJS (`telegram`) | 2.26.22, 12 Feb 2025 | **Archived 14 Jul 2026** (checked on [github.com/gram-js/gramjs](https://github.com/gram-js/gramjs)); successor fork `teleproto` 1.237.0 (13 Dec 2026) |
| Python | [Telethon](https://codeberg.org/Lonami/Telethon) | 1.46.0, 17 Nov 2026 | Active, mature; the easiest throwaway test |
| Python | Pyrogram | 2.0.106, Apr 2023 | Archived 23 Dec 2024; forks kurigram 2.2.28 (Nov 2026), pyrofork 2.3.69 (Dec 2025) |
| Go | [tdl](https://github.com/iyear/tdl) (CLI) | v0.20.4, 23 Aug 2026 | Active; "Take up all your bandwidth"; AGPL-3.0 |

## 5. Projects that already do this

- **Teldrive** ([github.com/tgdrive/teldrive](https://github.com/tgdrive/teldrive), ~3.2k stars, 2.0.19 on 13 Dec
  2026). Indexes files in its **own Postgres**, like DiscVault. Splits files into chunks (its rclone sample uses
  `chunk_size = 500M`) in a private channel, keeps failed chunks for resume, and spreads transfers over
  **several bots** that are admins of the channel ([PR #615](https://github.com/tgdrive/teldrive/pull/615): "least-loaded
  eligible bot", per-account limits "matching Telegram's per-account flood limits"). README warnings: "Follow
  Telegram's terms and API limits"; "Accounts and stored files can become unavailable; keep independent
  backups." An older README (kept in the fork [rdkamali/teldrive](https://github.com/rdkamali/teldrive)) said: "You
  will be banned instantly if you misuse telegram API" and to respect limits "to avoid account bans and
  automatic deletion of your channel". How Teldrive shares files with other people was not checked
  **[unverified]**; since its server holds the bots, any sharing would have to go through that server.
- **Teldrive users** [report]: [#561](https://github.com/tgdrive/teldrive/issues/561) (Apr-May 2026): "If you upload
  too much daily you will get your bots banned"; "5 bots ... fine with 500gb uploads"; "got a warning".
  [#587](https://github.com/tgdrive/teldrive/issues/587) (Sep-Nov 2026): ~10 TB in 241,303 messages in one
  channel; advice to start a new channel near 500k messages.
- **telegram-upload** ([github.com/Nekmo/telegram-upload](https://github.com/Nekmo/telegram-upload)): personal
  account, 2 GiB (4 GiB Premium), splits bigger files; no bots because of the 50 MB cap.
- No documented ban for heavy upload volume alone was found beyond the Teldrive anecdotes. **[unverified]**
  whether a bot logged in over MTProto gets 2 GB uploads and escapes the Premium throttle.

## Findings that matter most for D11

1. **Free accounts slow down 10× after "tens of gigabytes"** (monthly, undisclosed). A vault of a few hundred
   GB would hit this. Premium removes it. (core.telegram.org/api/files, /api/config; Trashbox Apr 2024.)
2. **Every downloader needs their own Telegram login in the channel.** There is no webhook-like link a server
   can hand out without carrying the bytes itself. This changes DiscVault's "friends join with one link" model
   (design.md).
3. **The terms allow a declared app with its own api_id; the risk is automated anti-abuse bans**, which are
   permanent and sometimes wrong, with no published safe volume. The catalogue must survive losing the account
   or channel (it does: it lives in Postgres, D2).
4. **Libraries: grammers 0.12.0 is the only Rust option** and is pre-1.0 and unaudited. GramJS is archived
   (Jul 2026). Telethon 1.46.0 is the safe throwaway choice for the spike.
5. **Size limits are not the problem** (2 GB free, 4 GB Premium per message). Throughput, the throttle and the
   per-user sharing model are.

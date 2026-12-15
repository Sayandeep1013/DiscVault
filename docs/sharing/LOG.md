# Shared servers: what was merged and released

The owner asked (16 Dec 2026) that merges and releases happen without asking first, with everything recorded. This file is that record, newest first. The plan and its checks are in `PLAN.md`; live runs are in `evidence/`.

| When (2026) | What | Commit | CI | Checked how |
|---|---|---|---|---|
| 16 Dec | **#34** Server: `POST /api/v2/webhooks/:id/messages/delete` (remove leftover pieces through your own webhook). `DELETE /api/v2/files/:id` hands the delete to the caller only for desktop sessions | `23c987d` | 49671009950, 49671025718 | 30 unit tests. Live: removed the 2 leftover L1 pieces; someone else's webhook → 404 |
| 16 Dec | **#33** Website uploads go into the server you picked, and the window says which. `canUploadFromWeb` added; `canUpload` unchanged for the app | `ad18315` | 49669405051, 49669451103 | 13 new tests plus the Postgres test. Live: L1 steps 11-13 |
| 16 Dec | **#32** Website: your own files from a server you left show under "Other files" | `44ff16b` | 49661398953 | 6 new tests |
| 16 Dec | **#30** Shared servers, server and website: servers, members, invites, folders, one vault per Discord server, `/join` | `68172b4` | 49655998235 (unit tests plus a real Postgres 16 run) | An independent review found 9 issues, all fixed before the merge. Live upgrade on production data: ReinD Experimental became a server (owner rein1013, earliest connector) |

Not merged yet:
- **#31**, the desktop app. Two reviews: 5 findings, then 7 more, all being fixed. The live driver run on its first fixed build passed (ALL ok; see the L1 evidence). It ships as desktop 0.1.3 once merged.
- `feat/sharing-spikes` (speed kit, Telegram research). Its live runs wait: the speed kit needs webhook URLs, and Telegram is parked until the owner has a spare account.

# Live checks, 2026-12-15 (spare account, ReinD Experimental)

No secrets in this file. Tokens and webhook links were never printed or saved.

## What went live

| Step | Result |
|---|---|
| Relay `discvault-discord-relay` deployed (owner approved) | version `13d4dff0`, on the owner's Cloudflare account. Adds `GET /api/v10/webhooks/{id}/{token}` to the allowlist. `RELAY_KEY` untouched |
| #17 merged into `main` | `b4eecba` (squash) |
| #18 rebased onto the new `main` (its own 8 commits), CI green, merged | `3c65dc4` (squash). CI 49385155913, 49385167815, Desktop 49385155971 |
| Render deployed `3c65dc4` | about 100 s after the merge. `/api/health` ok |

## S8: PASS

`POST /api/upload/slot` and `POST /api/upload/commit` both answer **404** live. Before the deploy, `slot` answered 401.

## E1, second run of the app's worker: ALL ok

Driver from Desktop CI run 49349151169 (`f4469fc`, the code merged in #17). Same setup as on 14 Dec: profile `e2e`, its own data folder, `DISCVAULT_BROWSER` writing links to a file. The sign-in saved on 14 Dec was still valid, so no browser was needed.

| Step | Result |
|---|---|
| Open | Ready (saved sign-in from 14 Dec) |
| Upload 30,000,000 random bytes | `vv_Z4dHCaZnco`, 4 pieces in 15 s |
| Download | 5 s |
| Same bytes | SHA-256 98a13c05…44cc39b5 on both sides |
| Delete | ok: the server checked the webhook through the relay, then the app's queue removed every piece from Discord |
| Delete queue file | clear |
| Cancel an upload part way | row gone, not in the library |
| Cancel cleanup | the pieces already sent were removed |
| Sign out | welcome screen |
| Sign-in removed | Credential Manager has no session. `cmdkey /list` shows no DiscVault entry |

The delete step is also the live check of the relay change. The new delete route asks Discord whether the webhook still exists before it hides the file. With the old relay, that request would have been refused and the delete answered 409 "webhook gone".

## Not checked yet

- **Channel `dv-webhook-test` empty of this run's messages** (part of E1's check). The driver reports every piece removed. Nobody has looked at the channel itself, because the browser that holds the spare account (chrome-devtools) didn't connect this session.
- **Yesterday's test file `vv_YnBzIOd3v-`** (4 pieces plus manifest) is still in the spare vault. Its delete was refused on 14 Dec, before S7 was live. Delete it from the library.
- `/api/debug`'s webhook line needs a website session cookie, so it wasn't read. The delete step above covers the same relay call.
- S6, S7 (bot-file links), W1, W2: these need the website in a signed-in browser.

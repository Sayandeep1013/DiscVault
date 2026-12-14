# Live checks, 2026-12-14 (spare account, ReinD Experimental)

No secrets in this file. Tokens and webhook links were never printed or saved.

## S1 hashed sessions (deploy 034f841)

The spare account's web session, created before the migration, still worked
after it: `/api/auth/me` authenticated as saiyaan1013, `/api/files` returned 200
with 5 files. **Pass.**

## S3 desktop sign-in (deploy 219a604)

A small loopback listener stood in for the desktop app on `127.0.0.1:<random>`.
Browser: `/api/auth/desktop/start` → Discord consent (identify) → Authorize.

| Step | Result |
|---|---|
| Code arrives at `127.0.0.1:<port>/callback`, state matches | yes |
| `POST /api/auth/desktop/token` with code + verifier | 200 |
| `/api/auth/me` with the new session | 200, saiyaan1013 |
| Same code again | 400 |
| `/api/auth/logout` with the bearer token | 200 |
| `/api/auth/me` after sign-out | 401 |

**Pass.**

## S4/S5 first attempt (deploy 4612798): blocked by Discord, not by our code

Discord's screen for `identify webhook.incoming` showed "Add to server:
ReinD Experimental" and "Add a webhook to:" with the server's text channels;
`dv-webhook-test` was chosen and authorized.

Both the sign-in and the connect callback then failed. Render's log:

```
Discord token exchange failed (429): {"code":0,"message":"You are being blocked
from accessing our API temporarily due to exceeding global rate limits. ..."}
```

This is Discord blocking the **outgoing IP address** of the Render free
instance (shared with other Render services); the deploy came up on a new
instance. The same code passed an hour earlier on the previous instance.
While such a block lasts, every server → Discord call fails, including the
website's own sign-in.

What it means for the plan:

- Uploads and downloads in the desktop app go from the user's own PC, so they
  are not affected.
- Sign-in and Pick the channel need one server → Discord exchange (the client
  secret can't leave the server), so they are affected.
- Fix proposed (owner decision, see PLAN section 10): send the server's few
  Discord calls (code exchange, `/users/@me`, and later webhook link/delete
  calls) through a small relay on the owner's Cloudflare account, whose
  outgoing addresses aren't Render's. Free plan: 100,000 requests a day.

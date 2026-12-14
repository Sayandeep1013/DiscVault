# Evidence, 2026-12-14

Recorded by Claude on the spare Discord account (saiyaan1013) in the "ReinD
Experimental" server. No secrets are recorded here.

## 1. Webhook-only round trip (no bot)

Channel `dv-webhook-test` (1582013701974794354), webhook created in the channel's
Integrations settings. Three random 9 MiB pieces (9,437,184 bytes each) sent with
curl from the owner's laptop:

| Piece | Upload | Rate-limit headers after the call | Fetch back via `GET /webhooks/{id}/{token}/messages/{id}` | Delete |
|---|---|---|---|---|
| 0 | 200 in 7.63 s | remaining 4 of 5, reset-after 1 s | fresh CDN link, SHA-256 identical | 204 |
| 1 | 200 in 7.68 s | remaining 4 of 5, reset-after 1 s | identical | 204 |
| 2 | 200 in 7.53 s | remaining 4 of 5, reset-after 1 s | identical | 204 |

Upload speed ~9.9 Mbit/s was the laptop's own upload bandwidth.

## 2. Webhook calls from a browser are refused

The same webhook called with `fetch` from a page on `discord.com` returned
`400 {"message": "Invalid request origin", "code": 50067}`. Desktop and server
calls (no browser origin) work.

## 3. Bot `upload_url` flow (earlier test)

Browser PUT to `discord-attachments-uploads-prd.storage.googleapis.com` passed the
CORS preflight and sent the bytes, but the response had no
`Access-Control-Allow-Origin` for our origin. Right after the first
attach-message call, DiscVaultBot was rate-limited on every route
(`scope=user`, `global=false`, retry ~2,096 s, seen through `/api/debug`). Cause
not proven; the flow is dropped.

## 4. `webhook.incoming` consent screen (viewed, not authorized)

`https://discord.com/oauth2/authorize?client_id=1506887124085899396&response_type=code&redirect_uri=https://discvault.onrender.com/api/auth/callback&scope=identify guilds webhook.incoming`
shows: "Add a webhook to:" with a server dropdown (preset to the user's server),
the note "This requires you to have Manage Server permission in the server", and a
channel dropdown. The token response shape is not yet verified (needs an
authorization; plan task V1).

## 5. Discord desktop theme tokens (read from the web client's CSS, theme "dark darker")

| Token | Hex |
|---|---|
| Window frame / server rail (`--background-base-lowest`) | #121214 |
| Sidebar (`--background-base-lower`) | #1A1A1E |
| Main area (`--background-base-low`) | #202024 |
| Cards (`--background-surface-high`) | #242429 |
| Hover (`--background-surface-higher`) | #28282D |
| Text (`--text-default`) | #EFEFF1 |
| Muted text (`--text-muted`) | #96979E |
| Strong text | #FBFBFB |
| Brand / blurple (`--brand-500`) | #5865F2 |
| Danger | #DA3E44 |
| Positive | #3D9E60 |
| Warning | #FDB833 |
| Link | #4D96EE |
| Radius sm / md / lg | 8 / 12 / 16 px |
| Font | "gg sans" (not licensed for reuse; Noto Sans as stand-in) |

Screenshots of the Discord client for layout reference: task A0.

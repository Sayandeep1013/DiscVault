# Discord relay

A Cloudflare Worker that forwards the DiscVault server's few Discord calls
(sign-in code exchange, who signed in, webhook note/link/delete), so they don't
come from Render's shared IP addresses, which Discord sometimes blocks.

- Only the routes listed in `worker.js` pass; everything else is 404.
- Every request needs the `x-relay-key` header (secret `RELAY_KEY`).
- Nothing is stored or logged. File bytes never pass through it.

The server uses it when `DISCORD_RELAY_URL` and `DISCORD_RELAY_KEY` are set;
otherwise it calls Discord directly.

Deploy (owner's Cloudflare account): `wrangler deploy`, then
`wrangler secret put RELAY_KEY`.

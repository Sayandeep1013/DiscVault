# Speed kit (P1, decision D10)

`speedkit.py` measures two things that decide whether DiscVault needs more than one storage channel per
vault, and how many pieces the app should fetch at once:

1. **How fast Discord lets us post** through one webhook, two webhooks in one channel, and two channels.
2. **How fast pieces come back** from Discord's CDN when the app fetches 1, 3 or 6 at once.

It uses only the Python 3.8+ standard library: no installs. It never prints or saves a webhook token: a
webhook is always shown as `/webhooks/<id>/***`. **It deletes everything it posts** before it exits, even
after an error or Ctrl-C. If a delete fails, `cleanup` finishes the job from the results file.

## 1. Make the test webhooks (about 2 minutes)

Use a Discord server where you have **Manage Webhooks**. A throwaway text channel is best, for example
`#speed-test`. A second text channel, for example `#speed-test-2`, is needed for the two-channel mode.

1. Hover the channel, click the gear (**Edit Channel**), then **Integrations**, then **Webhooks**.
2. Click **New Webhook**, then **Copy Webhook URL**. This is `DV_WEBHOOK_A`.
3. Click **New Webhook** again **in the same channel**, then **Copy Webhook URL**. This is `DV_WEBHOOK_B`
   (optional: it enables the "two webhooks, one channel" mode).
4. In the second channel, make one webhook the same way. This is `DV_WEBHOOK_C` (optional: it enables the
   "two channels" mode).

A webhook URL is a password for posting into that channel. Don't paste it into chat, a file or a commit.
Delete the webhooks (same screen, **Delete Webhook**) when the runs are done.

## 2. Run it

In PowerShell, copy each URL from Discord and read it from the clipboard, so the token never lands in your
shell history:

```powershell
$env:DV_WEBHOOK_A = Get-Clipboard   # after Copy Webhook URL on webhook A
$env:DV_WEBHOOK_B = Get-Clipboard   # after Copy Webhook URL on webhook B (optional)
$env:DV_WEBHOOK_C = Get-Clipboard   # after Copy Webhook URL on webhook C (optional)

cd D:\Projects\DiscValut
python docs\sharing\speed-kit\speedkit.py posts --dry-run          # shows the plan and the webhook ids, no calls
python docs\sharing\speed-kit\speedkit.py posts  --out docs\sharing\evidence\speed-posts.json
python docs\sharing\speed-kit\speedkit.py pieces --out docs\sharing\evidence\speed-pieces.json
```

| Command | What it does | Time and data |
|---|---|---|
| `posts` | One GET per webhook to check it and learn its channel. Then 20 posts of 1 KB (silent, `flags: 4096`, `?wait=true`) through A; then 20 through A and B alternately; then 20 through A and C alternately. Then deletes all of them one at a time through the webhook that posted each | About a minute. Under 100 KB |
| `pieces` | Posts 6 pieces of 9 MiB of random bytes through A, one at a time. Downloads all 6 at 1, 3 and 6 at once, then again at 6, 3 and 1 (round 2 shows CDN cache effects). Checks every SHA-256. Deletes the 6 messages | About 57 MB up and 340 MB down |
| `cleanup --from FILE` | Deletes anything a broken run left behind (needs the same env vars) | Seconds |

Useful options: `posts -n 40` (more posts per mode), `posts --in-flight 2` (two requests outstanding at
once), `posts --pace none` (ignore the headers and only back off on a 429; this finds the hard limit but
spends Discord's invalid-request budget, so run it once at most), `pieces -m 12 --levels 1,2,3,6`,
`--gap 5` (seconds between modes). Exit code 0 means everything passed and was cleaned up; 2 means a
SHA-256 mismatch or a message left behind; 1 means it couldn't start.

**Pacing.** By default the kit posts as fast as Discord allows: when `X-RateLimit-Remaining` reaches 0 it
waits `X-RateLimit-Reset-After`, and after any 429 it waits `retry_after`. It never retries a 429 early.

## 3. What it records

The `--out` file is JSON with no tokens and no download links (they are signed). It holds:

- For every request: the webhook (A, B or C), status, start and end time, and the headers
  `X-RateLimit-Limit`, `-Remaining`, `-Reset-After`, `-Bucket`, `-Scope`, `-Global`, `Retry-After`. For
  every 429 also the body's `retry_after`, `global`, `code` and `message`.
- Per mode: posts that worked, 429s, the 429 scopes and codes, elapsed seconds, posts per second, and the
  buckets, limits and reset times seen per webhook.
- For `pieces`: seconds and MB/s per upload; per download round and level, the wall time, MB/s,
  time to first byte per piece and whether every SHA-256 matched.
- The webhook and channel ids (not secret), the run id, and every message id with `deleted: true/false`.

## 4. What each number means for D10

| Number | Read it as | Decision |
|---|---|---|
| `posts/s` for mode **A** | The post rate one webhook gets. Earlier measurements saw 5 posts per ~1 s per webhook (PLAN D10) | The ceiling for one vault today. `MB/s@9M` is that rate times a 9 MiB piece: if it is far above your upload speed, post rate is not the bottleneck |
| `posts/s` for **A+B same channel** versus **A** | About double, with no 429 of scope `shared`: no per-channel limit at this rate. About the same as A, or 429s with scope `shared` (or code 20028, the channel write limit): the channel caps it | A per-channel cap below ~1 post/s (9 MB/s) means more channels per vault are worth it (PLAN section 5). Otherwise one channel stays |
| `posts/s` for **A+C two channels** versus **A+B** | Higher than A+B: the cap is per channel, so extra channels help. The same as A+B: the cap is per user or IP, and extra channels won't help | Multi-channel is built only if A+C clearly beats A+B **and** A+B is under ~1 post/s |
| `buckets` | The same bucket hash for A and B means they share a limit. Different hashes mean separate limits | Confirms the reading above |
| `global: true` on a 429 | The whole IP was limited, not one webhook | Stop and investigate before changing anything |
| `pieces` upload MB/s | What one piece upload achieves end to end (your line plus Discord) | If this is near your home upload speed, more channels can't make uploads faster |
| `pieces` download MB/s at 1, 3, 6 | How CDN fetches scale with parallelism. Compare round 1 and round 2 for cache effects | Raise the app's `pieces_at_once` (today 2, at most 3) if 6 is clearly faster than 3 in **both** rounds (for example 20% or more) |
| Deletes per second | The delete bucket, which matters when a big file is removed | Shows how long deleting a 2 GB file (about 230 pieces) takes |

After a run, put the JSON files in `docs/sharing/evidence/` and write the decision into `PLAN.md`
(D10, P1).

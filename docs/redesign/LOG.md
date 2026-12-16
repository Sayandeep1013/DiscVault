# Redesign: merge and release log

What was merged or released for the redesign (`PLAN.md`), how each was checked, and what is still open.

| Date | What | Commit | CI | Live check |
|---|---|---|---|---|
| 16 Dec | **#38** Desktop 0.1.4: the updater can't hang (45 s check limit, 90 s stall limit, 10 min per request, `releases/latest/download` feed instead of the GitHub API); the server starts waking when the app opens (signed out); the relay Worker pings `/api/health` every 10 min except 02:30-06:30 IST | `1f35598` | Desktop 49744659406, CI 49744654612 | The feed and the 9.8 MB package resolve through GitHub's latest links (curl). The schedule was tested with a fake clock: 6 times, plus a 503 reported as a failure |
| 16 Dec | **Relay Worker deployed** (owner's OK): `discvault-discord-relay` version `1a9aedf2`, cron `*/10 * * * *` | — | — | Without the key the relay still answers 403. The server was asleep at deploy (13.5 s to answer). After 25 idle minutes it answered in 1.3 s, then 0.38 s |
| 16 Dec | **Released desktop 0.1.4** (tag `desktop-v0.1.4`, Latest) | `1f35598` | Release 49747173582 | The new release step "Check installed copies can see this version" passed |
| 16 Dec | **G1** The owner picked Pieces + Drive habits | — | — | — |

Render's free hours on 16 Dec: 354.1 of 750 used, shared with ReelSharing-backend. Check again around 24 Dec that the month stays under 750.

# Telegram spike: steps to run later (T1, D11)

A throwaway test, run once the owner provides an account. It answers: does a free (or Premium) account move a
2 GB piece and twenty 9 MiB pieces both ways, how fast, with matching SHA-256, and does anything get flagged?
Output: `docs/sharing/evidence/telegram-spike.md` plus the JSON, then the owner decides yes or no (D11).

MTProto can't reasonably be written with the Python standard library, so this uses a library:
**Telethon 1.46.0** (Python, released 17 Nov 2026, actively maintained; `research.md` section 4). It is the
most mature MTProto library, logs in with a phone code like the real app would, and needs no compiler. It
transfers one part at a time on one connection, so its speeds are a floor, not Telegram's ceiling. Not
chosen: grammers (it is what the app would use, but a Rust build is too heavy for a throwaway test), GramJS
(archived Jul 2026), tdl (a fast Go CLI, but its login is built around Telegram Desktop sessions; not checked
whether it can use our own api_id, which API terms 2.1 require).

The script is `spike_telethon.py` beside this file. **It needs a pip install**: into a virtual environment
under `D:\Projects\DiscValut\claude-workspace\telegram-spike\`, never on `C:`.

**OWNER** marks a step only the owner can do. Everything else the orchestrator does.

## 0. Choose the account (OWNER)

- Use a **spare but established** Telegram account (months old, used normally), not the owner's main one.
  New accounts and accounts on unofficial clients are watched more closely, and wrong bans happen
  (`research.md` section 3). The account must be able to receive a login code in another Telegram app or by
  SMS.
- Note whether it has Premium. The result means something different for each.

## 1. Make the api_id (OWNER, about 3 minutes)

1. Open https://my.telegram.org and sign in with the test account's phone number. **OWNER: phone number.**
   The code arrives in the Telegram app, not by SMS. **OWNER: type the code.**
2. Click **API development tools**. Fill in App title `DiscVault spike`, Short name `discvaultspike`, Platform
   `Desktop`, a one-line description. Click **Create application**.
3. Give the orchestrator **api_id** (a number) and **api_hash** (32 hex characters) privately. The api_hash is a
   secret: it goes into env vars for the session only, never into a file or commit.

## 2. Set up (orchestrator, about 2 minutes)

PowerShell. Keep pip's cache and temp files off `C:`:

```powershell
$W = "D:\Projects\DiscValut\claude-workspace\telegram-spike"
New-Item -ItemType Directory -Force $W | Out-Null
$env:TEMP = "G:\CDriveOffload\tmp"; $env:TMP = $env:TEMP
$env:PIP_CACHE_DIR = "$W\pip-cache"
D:\python\python.exe -m venv "$W\.venv"
& "$W\.venv\Scripts\python.exe" -m pip install "telethon==1.46.0" cryptg   # cryptg: faster encryption; drop it if no wheel
Copy-Item docs\sharing\telegram\spike_telethon.py $W
$env:TG_API_ID = "<api_id>"; $env:TG_API_HASH = "<api_hash>"   # from step 1, typed in, not saved
```

Check `D:` has about 4.5 GB free (the 2 GB file and its downloaded copy).

## 3. Log in (OWNER, in a terminal the owner can type into)

```powershell
& "$W\.venv\Scripts\python.exe" "$W\spike_telethon.py" login $W
```

- **OWNER: phone number** (with country code).
- **OWNER: login code**, sent to the account's other Telegram app (or SMS). Type it only here.
- **OWNER: two-step verification password**, if the account has one (hidden input).
- Telegram shows a "new login" notice in the account's other apps. Expected.

The session file `$W\spike.session` is now a full login to the account: treat it like a password. Step 6 ends
it.

## 4. Run (orchestrator, about 15-30 minutes on a home line)

```powershell
& "$W\.venv\Scripts\python.exe" "$W\spike_telethon.py" run $W
```

It does, in order, and records everything in `$W\telegram-spike.json`:

1. Reads whether the account is Premium, and the limits Telegram's app config gives this account
   (`upload_max_fileparts_*`, `upload_premium_speedup_*`, queue sizes).
2. **Account limit check:** asks @SpamBot whether the account is limited, before and after.
3. Creates a private broadcast channel "DiscVault spike (temporary)".
4. **A.** Uploads twenty 9 MiB pieces of random bytes as separate messages (today's piece size), downloads
   them, checks every SHA-256, and times both ways.
5. **B.** Writes a 2,000,000,000-byte random file, uploads it in 512 KB parts (`saveBigFilePart`), sends it
   as one document, downloads it to a second file, compares SHA-256, and times both ways.
6. Deletes the channel (and with it every message) and both local 2 GB files, even after an error.
7. Copies every flood-wait line from Telethon's log (`FLOOD_WAIT_X`, `FLOOD_PREMIUM_WAIT_X`) into the results.

Telethon waits out flood waits of up to 10 minutes by itself. A `FLOOD_PREMIUM_WAIT` on a free account
during this small test would be a strong "no" signal: the documented threshold is "tens of gigabytes".

## 5. If something breaks

Run `cleanup` (step 6). If the channel still shows in the account's Telegram app, the owner deletes it there
(channel info, **Delete channel**).

## 6. Clean up (orchestrator)

```powershell
& "$W\.venv\Scripts\python.exe" "$W\spike_telethon.py" cleanup $W   # deletes the channel if left, logs out
Remove-Item -Recurse -Force "$W\.venv", "$W\pip-cache"
Remove-Item Env:TG_API_ID, Env:TG_API_HASH
```

`log_out` ends the session on Telegram's side and deletes the session file. The owner may also delete the
api_id app on my.telegram.org if Telegram is not chosen. Check nothing appeared under
`C:\Users\sayan\AppData\Local\pip` (move or delete it if it did).

## 7. Write the evidence

`docs/sharing/evidence/telegram-spike.md`: date, account type (free or Premium, no phone number), app config
values, @SpamBot before and after, a table of MB/s up and down for the 9 MiB pieces and the 2 GB file,
SHA-256 results, every flood wait seen, and the Telethon caveat (one connection, so a floor). Copy
`telegram-spike.json` beside it (it holds no phone number, api_hash or session). Then the owner records yes or
no on D11 in `PLAN.md`.

## What decides it

| Result | Reading |
|---|---|
| Both directions at least as fast as Discord's measured piece speed (P1), SHA-256 equal, no flood waits | Telegram is worth building as a second backend, subject to the sharing change in `design.md` |
| `FLOOD_PREMIUM_WAIT` on a free account, or @SpamBot reports a limit | Telegram only for Premium owners, or not at all |
| 2 GB transfer works but 9 MiB pieces hit `FLOOD_WAIT` per message | Use big pieces (512 MiB or more) on Telegram |
| Much slower than Discord | Not worth it; record why |

#!/usr/bin/env python3
"""Throwaway Telegram spike for DiscVault (plan item T1). See SPIKE.md before running.

Needs Telethon 1.46.0 in a venv under D:\\ or G:\\ (never C:\\). Not part of the product.

  python spike_telethon.py login   WORK   # the owner: phone number, login code, 2FA password
  python spike_telethon.py run     WORK   # non-interactive: the measurements, then cleanup
  python spike_telethon.py cleanup WORK   # deletes the test channel and local files, logs the session out

WORK is a folder on D:\\ or G:\\ with about 4.5 GB free. Env vars: TG_API_ID, TG_API_HASH (from
my.telegram.org). Optional: TG_SPIKE_BYTES (big file size, default 2,000,000,000), TG_SPIKE_PIECES (number of
9 MiB pieces, default 20). Results go to WORK/telegram-spike.json, the Telethon log to WORK/spike.log.
The phone number is never written to the results.
"""

import asyncio
import getpass
import hashlib
import io
import json
import logging
import os
import sys
import time

from telethon import TelegramClient, errors, functions, types

MIB = 1024 * 1024
PIECE = 9 * MIB
CONFIG_KEYS = (
    "upload_max_fileparts_default",
    "upload_max_fileparts_premium",
    "upload_premium_speedup_upload",
    "upload_premium_speedup_download",
    "upload_premium_speedup_notify_period",
    "small_queue_max_active_operations_count",
    "large_queue_max_active_operations_count",
)


def die(msg):
    print("error:", msg, file=sys.stderr)
    sys.exit(1)


def setup(work):
    if os.path.splitdrive(os.path.abspath(work))[0].upper() == "C:":
        die("WORK must be on D: or G:, never C:")
    os.makedirs(work, exist_ok=True)
    logging.basicConfig(filename=os.path.join(work, "spike.log"), level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    try:
        api_id = int(os.environ["TG_API_ID"])
        api_hash = os.environ["TG_API_HASH"]
    except (KeyError, ValueError):
        die("set TG_API_ID and TG_API_HASH (from my.telegram.org)")
    # Telethon sleeps by itself on FLOOD_WAIT up to this many seconds and logs it to spike.log
    return TelegramClient(os.path.join(work, "spike"), api_id, api_hash, flood_sleep_threshold=600)


def js(v):
    """Telegram's JSONValue to plain Python."""
    if isinstance(v, types.JsonObject):
        return {x.key: js(x.value) for x in v.value}
    if isinstance(v, types.JsonArray):
        return [js(x) for x in v.value]
    if isinstance(v, types.JsonNull):
        return None
    return getattr(v, "value", str(v))


class Progress:
    def __init__(self, label):
        self.label, self.last = label, 0.0

    def __call__(self, done, total):
        now = time.monotonic()
        if now - self.last > 5 or done == total:
            self.last = now
            print("  %s %.0f%% (%d / %d MB)" % (self.label, 100 * done / max(total, 1), done // 10**6, total // 10**6),
                  flush=True)


def rpc_error(e):
    return {"error": type(e).__name__, "text": str(e)[:300], "seconds": getattr(e, "seconds", None)}


async def spambot(client):
    """The account limit check: @SpamBot says whether the account is limited."""
    try:
        async with client.conversation("SpamBot", timeout=30) as conv:
            await conv.send_message("/start")
            reply = await conv.get_response()
            return reply.raw_text[:500]
    except Exception as e:  # noqa: BLE001 - a failed check is a result too
        return "check failed: %s" % rpc_error(e)


async def login(work):
    client = setup(work)
    await client.start(
        phone=lambda: input("Phone number with country code (+...): "),
        code_callback=lambda: input("Login code Telegram just sent to your other Telegram app: "),
        password=lambda: getpass.getpass("Two-step verification password (hidden): "),
    )
    me = await client.get_me()
    print("Logged in. Premium: %s. Session saved in %s" % (bool(getattr(me, "premium", False)), work))
    await client.disconnect()


async def timed_upload(client, channel, src, size, name, label):
    t0 = time.monotonic()
    handle = await client.upload_file(src, part_size_kb=512, file_size=size, file_name=name,
                                      progress_callback=Progress("up " + label) if size > 50 * MIB else None)
    t_up = time.monotonic() - t0
    msg = await client.send_file(channel, handle, force_document=True,
                                 attributes=[types.DocumentAttributeFilename(name)])
    return msg, t_up, time.monotonic() - t0


async def run(work):
    client = setup(work)
    await client.connect()
    if not await client.is_user_authorized():
        die("not logged in: the owner runs `login` first")
    out_path = os.path.join(work, "telegram-spike.json")
    res = {"started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "telethon_log": "spike.log",
           "errors": []}

    def save():
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(res, f, indent=2, default=str)

    me = await client.get_me()
    res["premium"] = bool(getattr(me, "premium", False))
    try:
        cfg = await client(functions.help.GetAppConfigRequest(hash=0))
        allcfg = js(cfg.config) if hasattr(cfg, "config") else {}
        res["app_config"] = {k: allcfg.get(k) for k in CONFIG_KEYS}
    except errors.RPCError as e:
        res["app_config"] = rpc_error(e)
    res["spambot_before"] = await spambot(client)
    print("Premium: %s. SpamBot: %s" % (res["premium"], res["spambot_before"][:120]))

    r = await client(functions.channels.CreateChannelRequest(
        title="DiscVault spike (temporary)", about="Test data, deleted when the test ends", broadcast=True))
    channel = r.chats[0]
    with open(os.path.join(work, "state.json"), "w", encoding="utf-8") as f:
        json.dump({"channel_id": channel.id}, f)
    res["channel_created"] = True
    save()

    big_src = os.path.join(work, "spike-big.bin")
    big_back = os.path.join(work, "spike-big.back.bin")
    try:
        # A. DiscVault-sized pieces: many 9 MiB messages, as the Discord backend sends them
        n = int(os.environ.get("TG_SPIKE_PIECES", "20"))
        print("A. %d pieces of 9 MiB" % n)
        pieces = []
        for i in range(n):
            data = os.urandom(PIECE)
            try:
                msg, t_up, t_all = await timed_upload(client, channel, io.BytesIO(data), PIECE, "piece%02d.bin" % i, "")
            except errors.RPCError as e:
                res["errors"].append(dict(rpc_error(e), step="piece upload %d" % i))
                break
            pieces.append({"index": i, "msg": msg, "sha256": hashlib.sha256(data).hexdigest(),
                           "up_s": round(t_up, 3), "send_s": round(t_all - t_up, 3)})
        t0 = time.monotonic()
        for p in pieces:
            t1 = time.monotonic()
            blob = await client.download_media(p.pop("msg"), file=bytes)
            p["down_s"] = round(time.monotonic() - t1, 3)
            p["sha256_ok"] = hashlib.sha256(blob).hexdigest() == p["sha256"]
        down_all = time.monotonic() - t0
        up_all = sum(p["up_s"] + p["send_s"] for p in pieces)
        res["pieces_9mib"] = {
            "count": len(pieces),
            "upload_MBps": round(len(pieces) * PIECE / up_all / 1e6, 2) if up_all else None,
            "download_MBps": round(len(pieces) * PIECE / down_all / 1e6, 2) if down_all else None,
            "all_sha256_ok": all(p["sha256_ok"] for p in pieces),
            "each": pieces,
        }
        save()
        print("  up %s MB/s, down %s MB/s, SHA-256 %s" % (res["pieces_9mib"]["upload_MBps"],
              res["pieces_9mib"]["download_MBps"], "ok" if res["pieces_9mib"]["all_sha256_ok"] else "MISMATCH"))

        # B. One big piece (default 2,000,000,000 bytes, under the 2000 MiB free-account cap)
        size = int(os.environ.get("TG_SPIKE_BYTES", "2000000000"))
        print("B. writing %d random bytes to %s" % (size, big_src))
        h = hashlib.sha256()
        with open(big_src, "wb") as f:
            left = size
            while left:
                block = os.urandom(min(8 * MIB, left))
                h.update(block)
                f.write(block)
                left -= len(block)
        big_sha = h.hexdigest()
        msg, t_up, t_all = await timed_upload(client, channel, big_src, size, "spike-big.bin", "big")
        t0 = time.monotonic()
        await client.download_media(msg, file=big_back, progress_callback=Progress("down big"))
        t_down = time.monotonic() - t0
        h = hashlib.sha256()
        with open(big_back, "rb") as f:
            for block in iter(lambda: f.read(8 * MIB), b""):
                h.update(block)
        res["big"] = {
            "bytes": size,
            "upload_s": round(t_up, 1), "send_s": round(t_all - t_up, 1), "download_s": round(t_down, 1),
            "upload_MBps": round(size / t_up / 1e6, 2), "download_MBps": round(size / t_down / 1e6, 2),
            "sha256_ok": h.hexdigest() == big_sha,
        }
        save()
        print("  up %.2f MB/s, down %.2f MB/s, SHA-256 %s" % (res["big"]["upload_MBps"], res["big"]["download_MBps"],
              "ok" if res["big"]["sha256_ok"] else "MISMATCH"))
    except errors.RPCError as e:
        res["errors"].append(dict(rpc_error(e), step="transfer"))
        print("stopped on", rpc_error(e))
    finally:
        res["spambot_after"] = await spambot(client)
        try:
            await client(functions.channels.DeleteChannelRequest(channel))
            res["channel_deleted"] = True
            os.remove(os.path.join(work, "state.json"))
        except errors.RPCError as e:
            res["channel_deleted"] = False
            res["errors"].append(dict(rpc_error(e), step="delete channel"))
        for p in (big_src, big_back):
            if os.path.exists(p):
                os.remove(p)
        with open(os.path.join(work, "spike.log"), encoding="utf-8", errors="replace") as f:
            res["flood_waits_logged"] = [l.strip() for l in f if "flood" in l.lower()][:50]
        save()
        await client.disconnect()
    print("Results in", out_path, "- run `cleanup` to log the session out")


async def cleanup(work):
    client = setup(work)
    await client.connect()
    state = os.path.join(work, "state.json")
    if await client.is_user_authorized():
        if os.path.exists(state):
            with open(state, encoding="utf-8") as f:
                cid = json.load(f)["channel_id"]
            try:
                ch = await client.get_entity(types.PeerChannel(cid))
                await client(functions.channels.DeleteChannelRequest(ch))
                print("Deleted the test channel")
            except (errors.RPCError, ValueError) as e:
                print("Could not delete the channel (delete 'DiscVault spike (temporary)' by hand):", rpc_error(e))
            os.remove(state)
        await client.log_out()  # ends the session on Telegram's side and deletes the session file
        print("Logged out; the session file is gone")
    else:
        await client.disconnect()
    for name in ("spike-big.bin", "spike-big.back.bin"):
        p = os.path.join(work, name)
        if os.path.exists(p):
            os.remove(p)


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ("login", "run", "cleanup"):
        print(__doc__)
        sys.exit(2)
    step = {"login": login, "run": run, "cleanup": cleanup}[sys.argv[1]]
    asyncio.run(step(sys.argv[2]))


if __name__ == "__main__":
    main()

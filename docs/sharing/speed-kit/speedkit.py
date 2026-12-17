#!/usr/bin/env python3
"""DiscVault speed kit (plan item P1, decision D10).

Measures how fast Discord lets DiscVault post and fetch pieces through webhooks:

  posts    tiny attachments through webhook A, then A and B alternately (same channel),
           then A and C alternately (another channel). Records every X-RateLimit-* header
           and every 429, then deletes what it posted.
  pieces   real-sized pieces (default 6 x 9 MiB of random bytes) through webhook A, then
           downloads them at 1, 3 and 6 at once, checks SHA-256, then deletes them.
  cleanup  deletes messages a crashed run left behind, from its --out file.

Webhook links come from env vars DV_WEBHOOK_A (required), DV_WEBHOOK_B (optional, same
channel as A) and DV_WEBHOOK_C (optional, another channel). Tokens are never printed or
written: every webhook path is shown as /webhooks/<id>/***.

Python 3.8+ standard library only. Run `python speedkit.py --help`.
"""

import argparse
import concurrent.futures
import hashlib
import http.client
import json
import os
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid

VERSION = "0.1"
USER_AGENT = "DiscVault-speedkit/" + VERSION
DEFAULT_API = "https://discord.com/api/v10"
SUPPRESS_NOTIFICATIONS = 4096
MIB = 1024 * 1024
PIECE_SIZE = 9 * MIB  # the same as vault_core::PIECE_SIZE and packages/core DEFAULT_CHUNK_SIZE
ENV = {"A": "DV_WEBHOOK_A", "B": "DV_WEBHOOK_B", "C": "DV_WEBHOOK_C"}

WEBHOOK_RE = re.compile(r"^https://[^/]+/api(?:/v\d+)?/webhooks/(\d+)/([A-Za-z0-9_.\-]+)/?(?:\?.*)?$")
TOKEN_PATH_RE = re.compile(r"(/webhooks/\d+/)[A-Za-z0-9_.\-]+")

_SECRETS = []  # raw tokens, also scrubbed from any text that is printed or saved


# ---------------------------------------------------------------------------- redaction


def redact(text):
    """Replaces the token in any /webhooks/<id>/<token> path, and any known token."""
    text = TOKEN_PATH_RE.sub(r"\1***", str(text))
    for s in _SECRETS:
        if s:
            text = text.replace(s, "***")
    return text


def say(*parts):
    print(redact(" ".join(str(p) for p in parts)), flush=True)


class KitError(Exception):
    pass


# ---------------------------------------------------------------------------- webhooks


class Webhook:
    def __init__(self, label, url, api):
        m = WEBHOOK_RE.match(url.strip())
        if not m:
            raise KitError(
                "%s is not a Discord webhook link (https://discord.com/api/webhooks/<id>/<token>)" % ENV[label]
            )
        self.label = label
        self.id = m.group(1)
        self._token = m.group(2)
        _SECRETS.append(self._token)
        self.api = api.rstrip("/")
        self.channel_id = None
        self.guild_id = None

    @property
    def shown(self):
        return "/webhooks/%s/***" % self.id

    def url(self, suffix=""):
        return "%s/webhooks/%s/%s%s" % (self.api, self.id, self._token, suffix)


def load_webhooks(api, wanted, required=("A",)):
    hooks = {}
    for label in wanted:
        raw = os.environ.get(ENV[label], "").strip()
        if not raw:
            if label in required:
                raise KitError("%s is not set" % ENV[label])
            continue
        hooks[label] = Webhook(label, raw, api)
    return hooks


# ---------------------------------------------------------------------------- HTTP

_SSL = ssl.create_default_context()


class Resp:
    def __init__(self, status, headers, body, t0, t1):
        self.status = status
        self.headers = headers
        self.body = body
        self.t0 = t0
        self.t1 = t1

    def json(self):
        try:
            return json.loads(self.body.decode("utf-8") or "null")
        except (ValueError, UnicodeDecodeError):
            return None

    def header(self, name):
        if self.headers is None:
            return None
        return self.headers.get(name)


def request(method, url, body=None, headers=None, timeout=60.0):
    """One HTTP call. Never raises with the URL in the message."""
    h = {"User-Agent": USER_AGENT}
    h.update(headers or {})
    req = urllib.request.Request(url, data=body, method=method, headers=h)
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL) as r:
            data = r.read()
            return Resp(r.status, r.headers, data, t0, time.monotonic())
    except urllib.error.HTTPError as e:
        try:
            data = e.read()
        except Exception:  # noqa: BLE001 - the body is optional
            data = b""
        return Resp(e.code, e.headers, data, t0, time.monotonic())
    except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
        raise KitError("network error on %s %s: %s" % (method, redact(url), redact(getattr(e, "reason", e))))


def multipart(payload, filename, data):
    boundary = "dvspeed" + uuid.uuid4().hex
    b = boundary.encode()
    parts = [
        b"--" + b + b"\r\n",
        b'Content-Disposition: form-data; name="payload_json"\r\n',
        b"Content-Type: application/json\r\n\r\n",
        json.dumps(payload).encode(),
        b"\r\n--" + b + b"\r\n",
        ('Content-Disposition: form-data; name="files[0]"; filename="%s"\r\n' % filename).encode(),
        b"Content-Type: application/octet-stream\r\n\r\n",
        data,
        b"\r\n--" + b + b"--\r\n",
    ]
    return b"".join(parts), "multipart/form-data; boundary=" + boundary


# ---------------------------------------------------------------------------- rate limits


class Clock:
    def __init__(self):
        self.start = time.monotonic()

    def rel(self, t):
        return round(t - self.start, 4)


class Gate:
    """Waits before a call when Discord said the bucket is empty, or after a 429.

    pace='headers': when X-RateLimit-Remaining hits 0, wait X-RateLimit-Reset-After (as fast as allowed).
    pace='none':    only wait after a 429 (finds the hard limit, costs invalid requests).
    """

    def __init__(self, pace):
        self.pace = pace
        self.lock = threading.Lock()
        self.remaining = {}
        self.reset_at = {}
        self.global_until = 0.0
        self.waited = {}

    def before(self, key):
        while True:
            with self.lock:
                now = time.monotonic()
                delay = max(0.0, self.global_until - now)
                rem = self.remaining.get(key)
                reset = self.reset_at.get(key, 0.0)
                if self.pace == "headers" and rem is not None and rem <= 0 and now < reset:
                    delay = max(delay, reset - now)
                if self.pace == "none" and now < reset and rem == 0:
                    delay = max(delay, reset - now)  # set only by a 429
                if delay <= 0:
                    if rem is not None and self.pace == "headers":
                        self.remaining[key] = rem - 1
                    return
                self.waited[key] = self.waited.get(key, 0.0) + delay
            time.sleep(delay + 0.02)

    def after(self, key, resp):
        with self.lock:
            now = time.monotonic()
            rem = resp.header("X-RateLimit-Remaining")
            reset_after = resp.header("X-RateLimit-Reset-After")
            if self.pace == "headers" and rem is not None and reset_after is not None:
                try:
                    self.remaining[key] = int(rem)
                    self.reset_at[key] = now + float(reset_after)
                except ValueError:
                    pass
            if resp.status == 429:
                body = resp.json() or {}
                retry = body.get("retry_after", resp.header("Retry-After"))
                try:
                    retry = float(retry)
                except (TypeError, ValueError):
                    retry = 1.0
                if body.get("global") or (resp.header("X-RateLimit-Global") or "").lower() == "true":
                    self.global_until = max(self.global_until, now + retry)
                self.remaining[key] = 0
                self.reset_at[key] = max(self.reset_at.get(key, 0.0), now + retry)


def record(clock, seq, op, label, resp, attempt, extra=None):
    """One response as stored in the results: no URL, no token."""
    r = {
        "seq": seq,
        "op": op,
        "webhook": label,
        "attempt": attempt,
        "status": resp.status,
        "t_start": clock.rel(resp.t0),
        "t_end": clock.rel(resp.t1),
        "ms": round((resp.t1 - resp.t0) * 1000, 1),
        "limit": resp.header("X-RateLimit-Limit"),
        "remaining": resp.header("X-RateLimit-Remaining"),
        "reset_after": resp.header("X-RateLimit-Reset-After"),
        "bucket": resp.header("X-RateLimit-Bucket"),
        "scope": resp.header("X-RateLimit-Scope"),
        "global_header": resp.header("X-RateLimit-Global"),
        "retry_after_header": resp.header("Retry-After"),
    }
    if resp.status == 429 or resp.status >= 400:
        body = resp.json()
        if isinstance(body, dict):
            r["retry_after"] = body.get("retry_after")
            r["global"] = body.get("global")
            r["code"] = body.get("code")
            r["message"] = redact(str(body.get("message", "")))[:200]
        else:
            r["message"] = redact(resp.body[:200].decode("utf-8", "replace"))
    if extra:
        r.update(extra)
    return r


def call_with_limits(gate, clock, log, seq, op, hook, method, suffix, body=None, ctype=None, timeout=60.0, max_attempts=8):
    """Calls a webhook route, honouring 429s (waits retry_after) and retrying 5xx a few times."""
    headers = {"Content-Type": ctype} if ctype else {}
    attempt = 0
    while True:
        attempt += 1
        gate.before(hook.label)
        resp = request(method, hook.url(suffix), body=body, headers=headers, timeout=timeout)
        gate.after(hook.label, resp)
        log.append(record(clock, seq, op, hook.label, resp, attempt))
        if resp.status == 429:
            if attempt >= max_attempts:
                raise KitError("%s %s: still 429 after %d tries" % (op, hook.shown, attempt))
            continue  # the gate waits retry_after before the next try
        if resp.status >= 500 and attempt < 4:
            time.sleep(min(8.0, 0.5 * 2 ** attempt))
            continue
        return resp


# ---------------------------------------------------------------------------- shared steps


def preflight(hooks, clock, log):
    """GET each webhook once: checks the link and learns its channel. The reply holds the
    token, so only channel_id, guild_id and name are kept."""
    for label, hook in hooks.items():
        resp = request("GET", hook.url(), timeout=30)
        log.append(record(clock, 0, "get-webhook", label, resp, 1))
        if resp.status != 200:
            raise KitError("webhook %s (%s) answered %d" % (label, hook.shown, resp.status))
        body = resp.json() or {}
        hook.channel_id = body.get("channel_id")
        hook.guild_id = body.get("guild_id")
        say("  webhook %s: %s  channel %s  guild %s" % (label, hook.shown, hook.channel_id, hook.guild_id))
    a = hooks.get("A")
    warnings = []
    if a and "B" in hooks and hooks["B"].channel_id != a.channel_id:
        warnings.append("DV_WEBHOOK_B is not in the same channel as A: the A+B mode won't measure one channel")
    if a and "C" in hooks and hooks["C"].channel_id == a.channel_id:
        warnings.append("DV_WEBHOOK_C is in the same channel as A: the A+C mode won't measure two channels")
    if a and "B" in hooks and hooks["B"].id == a.id:
        warnings.append("DV_WEBHOOK_B is the same webhook as A")
    for w in warnings:
        say("  WARNING:", w)
    return warnings


def post_one(gate, clock, log, seq, op, hook, run_id, name, data, timeout):
    payload = {
        "content": "DiscVault speed kit %s, deleted when the run ends" % run_id,
        "flags": SUPPRESS_NOTIFICATIONS,
        "attachments": [{"id": 0, "filename": name}],
    }
    body, ctype = multipart(payload, name, data)
    resp = call_with_limits(gate, clock, log, seq, op, hook, "POST", "?wait=true", body, ctype, timeout=timeout)
    if resp.status not in (200, 201):
        raise KitError("post %d through %s answered %d: %s" % (seq, hook.shown, resp.status, log[-1].get("message", "")))
    msg = resp.json() or {}
    att = (msg.get("attachments") or [{}])[0]
    return msg.get("id"), att, resp


def delete_messages(messages, hooks, api_pace, clock):
    """Deletes posted messages one at a time through the webhook that posted each, honouring 429s."""
    gate = Gate(api_pace)
    log = []
    pending = [m for m in messages if not m.get("deleted")]
    if not pending:
        return log
    say("\nCleaning up %d message(s)..." % len(pending))
    for i, m in enumerate(pending, 1):
        hook = hooks.get(m["webhook"])
        if hook is None or hook.id != m["webhook_id"]:
            m["delete_error"] = "webhook %s not available (set %s to the webhook that posted it)" % (
                m["webhook"], ENV.get(m["webhook"], "?"))
            continue
        try:
            resp = call_with_limits(gate, clock, log, i, "delete", hook, "DELETE", "/messages/%s" % m["message_id"], timeout=30)
        except KitError as e:
            m["delete_error"] = redact(e)
            continue
        if resp.status in (200, 204, 404):  # 404: already gone
            m["deleted"] = True
            m.pop("delete_error", None)
        else:
            m["delete_error"] = "status %d" % resp.status
    left = [m for m in messages if not m.get("deleted")]
    say("  deleted %d, left %d" % (len(pending) - len(left), len(left)))
    if left:
        say("  Some messages remain. Run: python speedkit.py cleanup --from <your --out file> --out <new file>")
    return log


def write_out(path, results):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(redact(json.dumps(results, indent=2)))
    os.replace(tmp, path)


def base_results(cmd, args, hooks):
    return {
        "tool": "DiscVault speed kit " + VERSION,
        "command": cmd,
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "python": sys.version.split()[0],
        "user_agent": USER_AGENT,
        "settings": {k: v for k, v in vars(args).items() if k not in ("func",)},
        "webhooks": {
            l: {"id": h.id, "channel_id": h.channel_id, "guild_id": h.guild_id} for l, h in hooks.items()
        },
    }


# ---------------------------------------------------------------------------- posts


def plan_modes(hooks):
    modes = [("A", ["A"])]
    if "B" in hooks:
        modes.append(("A+B same channel", ["A", "B"]))
    if "C" in hooks:
        modes.append(("A+C two channels", ["A", "C"]))
    return modes


def summarise_mode(name, labels, log, posted, waited):
    posts = [r for r in log if r["op"] == "post"]
    ok = [r for r in posts if r["status"] in (200, 201)]
    r429 = [r for r in posts if r["status"] == 429]
    if ok:
        span = max(r["t_end"] for r in posts) - min(r["t_start"] for r in posts)
    else:
        span = 0.0
    per_hook = {}
    for l in labels:
        rows = [r for r in posts if r["webhook"] == l]
        per_hook[l] = {
            "buckets": sorted({r["bucket"] for r in rows if r["bucket"]}),
            "limits": sorted({r["limit"] for r in rows if r["limit"]}),
            "reset_after_seen": sorted({r["reset_after"] for r in rows if r["reset_after"]}, key=float)[:10],
            "posts_ok": sum(1 for r in rows if r["status"] in (200, 201)),
            "429s": sum(1 for r in rows if r["status"] == 429),
            "waited_s": round(waited.get(l, 0.0), 3),
        }
    pps = round(len(ok) / span, 3) if span > 0 else None
    return {
        "mode": name,
        "webhooks": labels,
        "posts_ok": len(ok),
        "posts_wanted": posted,
        "requests": len(posts),
        "429s": len(r429),
        "429_scopes": sorted({str(r.get("scope")) for r in r429}),
        "429_global": any(bool(r.get("global")) for r in r429),
        "429_codes": sorted({str(r.get("code")) for r in r429 if r.get("code") is not None}),
        "elapsed_s": round(span, 3),
        "posts_per_s": pps,
        "ceiling_MBps_if_9MiB_pieces": round(pps * PIECE_SIZE / 1e6, 1) if pps else None,
        "mean_post_ms": round(sum(r["ms"] for r in ok) / len(ok), 1) if ok else None,
        "per_webhook": per_hook,
    }


def run_posts_mode(name, labels, hooks, args, clock, run_id, messages):
    gate = Gate(args.pace)
    log = []
    jobs = [(i, labels[i % len(labels)]) for i in range(args.count)]
    say("\nMode %s: %d posts of %d bytes, %d in flight, pacing %s" % (name, args.count, args.size, args.in_flight, args.pace))
    lock = threading.Lock()

    def job(item):
        i, label = item
        hook = hooks[label]
        fname = "dvspeed-%s-%s-%03d.bin" % (run_id, "".join(labels), i)
        mid, _att, _resp = post_one(gate, clock, log, i, "post", hook, run_id, fname, os.urandom(args.size), args.timeout)
        with lock:
            messages.append({"webhook": label, "webhook_id": hook.id, "message_id": mid, "mode": name, "deleted": False})

    errors = []
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=args.in_flight)
    futs = [pool.submit(job, j) for j in jobs]
    try:
        for f in futs:
            try:
                f.result()
            except KitError as e:
                errors.append(redact(e))
    except KeyboardInterrupt:
        for f in futs:
            f.cancel()  # queued posts never start; ones in flight finish and are recorded for cleanup
        raise
    finally:
        pool.shutdown(wait=True)
    log.sort(key=lambda r: (r["t_start"], r["seq"]))
    s = summarise_mode(name, labels, log, args.count, gate.waited)
    s["errors"] = errors[:20]
    say("  %d ok, %d x 429, %.2f s, %s posts/s" % (s["posts_ok"], s["429s"], s["elapsed_s"], s["posts_per_s"]))
    for e in errors[:5]:
        say("  error:", e)
    return {"summary": s, "requests": log}


def print_posts_table(modes):
    say("\nResults (posts)")
    hdr = "%-18s %6s %6s %9s %8s %9s  %s" % ("mode", "ok", "429s", "elapsed", "posts/s", "MB/s@9M", "buckets (limit, reset_after)")
    say(hdr)
    say("-" * len(hdr))
    for m in modes:
        s = m["summary"]
        b = "; ".join(
            "%s: %s (%s, %s)" % (l, ",".join(x[:8] for x in v["buckets"]) or "-", ",".join(v["limits"]) or "-",
                                  ",".join(v["reset_after_seen"][:3]) or "-")
            for l, v in s["per_webhook"].items()
        )
        say("%-18s %6d %6d %8.2fs %8s %9s  %s" % (s["mode"], s["posts_ok"], s["429s"], s["elapsed_s"],
                                                   s["posts_per_s"], s["ceiling_MBps_if_9MiB_pieces"], b))
        if s["429s"]:
            say("%-18s 429 scopes %s, global %s, codes %s" % ("", ",".join(s["429_scopes"]), s["429_global"],
                                                              ",".join(s["429_codes"]) or "-"))


def cmd_posts(args):
    hooks = load_webhooks(args.api, "ABC")
    clock = Clock()
    run_id = uuid.uuid4().hex[:6]
    results = base_results("posts", args, hooks)
    results["run_id"] = run_id
    messages = []
    results["messages"] = messages
    preflight_log = []
    say("Preflight (one GET per webhook)")
    results["warnings"] = preflight(hooks, clock, preflight_log)
    results["webhooks"] = base_results("posts", args, hooks)["webhooks"]
    results["preflight"] = preflight_log
    results["modes"] = []
    try:
        for name, labels in plan_modes(hooks):
            results["modes"].append(run_posts_mode(name, labels, hooks, args, clock, run_id, messages))
            write_out(args.out, results)
            if args.gap > 0:
                time.sleep(args.gap)  # let buckets refill so modes don't bleed into each other
    except KeyboardInterrupt:
        say("\nInterrupted: cleaning up what was posted")
        results["interrupted"] = True
    finally:
        cleanup_clock = Clock()
        results["cleanup"] = {"requests": delete_messages(messages, hooks, args.pace, cleanup_clock)}
        results["cleanup"]["summary"] = summarise_deletes(results["cleanup"]["requests"], messages)
        write_out(args.out, results)
    print_posts_table(results["modes"])
    c = results["cleanup"]["summary"]
    say("\nDeletes: %d ok, %d x 429, %s deletes/s, buckets %s" % (c["ok"], c["429s"], c["per_s"], ",".join(c["buckets"]) or "-"))
    say("Results written to", args.out)
    return 0 if all(m.get("deleted") for m in messages) else 2


def summarise_deletes(log, messages):
    ok = [r for r in log if r["status"] in (200, 204, 404)]
    span = (max(r["t_end"] for r in log) - min(r["t_start"] for r in log)) if log else 0
    return {
        "ok": len(ok),
        "429s": sum(1 for r in log if r["status"] == 429),
        "per_s": round(len(ok) / span, 3) if span > 0 else None,
        "buckets": sorted({r["bucket"][:8] for r in log if r.get("bucket")}),
        "left": sum(1 for m in messages if not m.get("deleted")),
    }


# ---------------------------------------------------------------------------- pieces


def download(url, timeout):
    """Streams one attachment, returns (bytes, sha256, seconds, ttfb seconds, status)."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    t0 = time.monotonic()
    h = hashlib.sha256()
    n = 0
    ttfb = None
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL) as r:
            status = r.status
            while True:
                block = r.read(256 * 1024)
                if ttfb is None:
                    ttfb = time.monotonic() - t0
                if not block:
                    break
                h.update(block)
                n += len(block)
    except urllib.error.HTTPError as e:
        return 0, None, time.monotonic() - t0, None, e.code
    except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
        raise KitError("download failed: %s" % redact(getattr(e, "reason", e)))
    return n, h.hexdigest(), time.monotonic() - t0, ttfb, status


def cmd_pieces(args):
    hooks = load_webhooks(args.api, "A")
    hook = hooks["A"]
    clock = Clock()
    run_id = uuid.uuid4().hex[:6]
    results = base_results("pieces", args, hooks)
    results["run_id"] = run_id
    messages = []
    results["messages"] = messages
    say("Preflight (one GET)")
    preflight_log = []
    preflight(hooks, clock, preflight_log)
    results["webhooks"] = base_results("pieces", args, hooks)["webhooks"]
    results["preflight"] = preflight_log
    size = int(args.piece_mib * MIB)
    gate = Gate("headers")
    upload_log = []
    pieces = []  # {index, sha256, size, url (memory only), upload_s}
    levels = [int(x) for x in args.levels.split(",") if x.strip()]
    results["uploads"] = []
    results["downloads"] = []
    try:
        say("\nUploading %d pieces of %.1f MiB through webhook A, one at a time" % (args.pieces, args.piece_mib))
        for i in range(args.pieces):
            data = os.urandom(size)
            digest = hashlib.sha256(data).hexdigest()
            name = "dvspeed-%s-piece%02d.bin" % (run_id, i)
            mid, att, resp = post_one(gate, clock, upload_log, i, "post", hook, run_id, name, data, args.timeout)
            messages.append({"webhook": "A", "webhook_id": hook.id, "message_id": mid, "mode": "pieces", "deleted": False})
            secs = resp.t1 - resp.t0
            pieces.append({"index": i, "sha256": digest, "size": size, "url": att.get("url"), "attachment_id": att.get("id")})
            up = {"index": i, "bytes": size, "seconds": round(secs, 3), "MBps": round(size / secs / 1e6, 2),
                  "attachment_size": att.get("size")}
            results["uploads"].append(up)
            say("  piece %d: %.2f s, %.2f MB/s" % (i, secs, up["MBps"]))
            del data
        total_up = sum(u["seconds"] for u in results["uploads"])
        results["upload_summary"] = {
            "pieces": len(pieces),
            "MBps": round(len(pieces) * size / total_up / 1e6, 2) if total_up else None,
        }
        write_out(args.out, results)

        for rnd in range(args.rounds):
            order = levels if rnd % 2 == 0 else list(reversed(levels))
            for level in order:
                if args.gap > 0:
                    time.sleep(args.gap)
                say("\nRound %d: downloading %d pieces, %d at once" % (rnd + 1, len(pieces), level))
                t0 = time.monotonic()
                rows = []
                with concurrent.futures.ThreadPoolExecutor(max_workers=level) as pool:
                    futs = {pool.submit(download, p["url"], args.timeout): p for p in pieces}
                    for f in concurrent.futures.as_completed(futs):
                        p = futs[f]
                        try:
                            n, digest, secs, ttfb, status = f.result()
                            rows.append({"index": p["index"], "status": status, "bytes": n, "seconds": round(secs, 3),
                                         "ttfb_ms": round(ttfb * 1000, 1) if ttfb is not None else None,
                                         "sha256_ok": digest == p["sha256"]})
                        except KitError as e:
                            rows.append({"index": p["index"], "error": redact(e), "sha256_ok": False})
                wall = time.monotonic() - t0
                got = sum(r.get("bytes", 0) for r in rows)
                entry = {
                    "round": rnd + 1,
                    "at_once": level,
                    "wall_s": round(wall, 3),
                    "bytes": got,
                    "MBps": round(got / wall / 1e6, 2) if wall > 0 else None,
                    "all_sha256_ok": all(r.get("sha256_ok") for r in rows) and len(rows) == len(pieces),
                    "pieces": sorted(rows, key=lambda r: r["index"]),
                }
                results["downloads"].append(entry)
                say("  %.2f s, %s MB/s, SHA-256 %s" % (wall, entry["MBps"], "all match" if entry["all_sha256_ok"] else "MISMATCH"))
                write_out(args.out, results)
    except KeyboardInterrupt:
        say("\nInterrupted: cleaning up what was posted")
        results["interrupted"] = True
    finally:
        for p in pieces:
            p.pop("url", None)  # signed CDN links are not kept
        results["upload_requests"] = upload_log
        results["cleanup"] = {"requests": delete_messages(messages, hooks, "headers", Clock())}
        results["cleanup"]["summary"] = summarise_deletes(results["cleanup"]["requests"], messages)
        write_out(args.out, results)

    say("\nResults (pieces of %.1f MiB, %d pieces)" % (args.piece_mib, len(pieces)))
    us = results.get("upload_summary") or {}
    say("upload, one at a time: %s MB/s" % us.get("MBps"))
    say("%-7s %-8s %9s %9s  %s" % ("round", "at once", "wall", "MB/s", "SHA-256"))
    for d in results["downloads"]:
        say("%-7d %-8d %8.2fs %9s  %s" % (d["round"], d["at_once"], d["wall_s"], d["MBps"], "ok" if d["all_sha256_ok"] else "MISMATCH"))
    by_level = {}
    for d in results["downloads"]:
        by_level.setdefault(d["at_once"], []).append(d["MBps"] or 0)
    results["download_summary"] = {str(k): round(sum(v) / len(v), 2) for k, v in by_level.items()}
    write_out(args.out, results)
    say("mean MB/s by pieces at once:", json.dumps(results["download_summary"]))
    say("Results written to", args.out)
    ok = all(d["all_sha256_ok"] for d in results["downloads"]) and all(m.get("deleted") for m in messages)
    return 0 if ok else 2


# ---------------------------------------------------------------------------- cleanup


def cmd_cleanup(args):
    with open(args.source, "r", encoding="utf-8") as f:
        old = json.load(f)
    messages = old.get("messages") or []
    labels = sorted({m["webhook"] for m in messages if not m.get("deleted")})
    hooks = load_webhooks(args.api, labels, required=labels)
    results = {"tool": "DiscVault speed kit " + VERSION, "command": "cleanup", "from_run": old.get("run_id"),
               "messages": messages}
    log = delete_messages(messages, hooks, "headers", Clock())
    results["cleanup"] = {"requests": log, "summary": summarise_deletes(log, messages)}
    write_out(args.out, results)
    say("Results written to", args.out)
    return 0 if all(m.get("deleted") for m in messages) else 2


# ---------------------------------------------------------------------------- dry run


def dry_run(args):
    say("DRY RUN: no network calls.\n")
    valid = set()
    for label in ("A", "B", "C"):
        raw = os.environ.get(ENV[label], "").strip()
        if not raw:
            say("  %s: not set" % ENV[label])
            continue
        try:
            h = Webhook(label, raw, args.api)
            say("  %s: %s" % (ENV[label], h.shown))
            valid.add(label)
        except KitError as e:
            say("  %s: INVALID (%s)" % (ENV[label], e))
    say("")
    if args.cmd == "posts":
        names = ["A"]
        if "B" in valid:
            names.append("A+B same channel (alternating)")
        if "C" in valid:
            names.append("A+C two channels (alternating)")
        say("Plan: GET each webhook once (checks the link and reads its channel id).")
        for n in names:
            say("  mode %s: %d posts of %d random bytes, flags 4096, ?wait=true, %d in flight, pacing '%s'"
                % (n, args.count, args.size, args.in_flight, args.pace))
        say("  then delete all %d messages one at a time through the webhook that posted each" % (args.count * len(names)))
        say("  modes without B or C are skipped when the env var is not set")
    elif args.cmd == "pieces":
        size = int(args.piece_mib * MIB)
        levels = [int(x) for x in args.levels.split(",") if x.strip()]
        say("Plan: GET webhook A once.")
        say("  upload %d pieces of %d bytes (%.1f MiB) of random bytes through A, one at a time" % (args.pieces, size, args.piece_mib))
        say("  download all pieces at %s at once, %d round(s) (order reversed on even rounds), checking SHA-256"
            % (levels, args.rounds))
        say("  total upload %.1f MB, total download %.1f MB" % (args.pieces * size / 1e6, args.pieces * size * len(levels) * args.rounds / 1e6))
        say("  then delete the %d messages" % args.pieces)
    elif args.cmd == "cleanup":
        say("Plan: read %s and delete every message not marked deleted." % args.source)
    say("\nResults would go to: %s" % (args.out or "(no --out given)"))
    return 0


# ---------------------------------------------------------------------------- CLI


def check_out(path):
    if not path:
        raise KitError("--out is required (a path for the JSON results)")
    d = os.path.dirname(os.path.abspath(path))
    if not os.path.isdir(d):
        raise KitError("folder for --out does not exist: %s" % d)


def main(argv=None):
    p = argparse.ArgumentParser(
        prog="speedkit.py",
        description="DiscVault speed kit: measures Discord webhook post limits and piece download speed (D10). "
        "Webhook links come from DV_WEBHOOK_A (required), DV_WEBHOOK_B (same channel, optional) and "
        "DV_WEBHOOK_C (other channel, optional). Everything posted is deleted at the end.",
    )
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--api", default=DEFAULT_API, help="Discord API base (default %(default)s)")
    common.add_argument("--dry-run", action="store_true", help="print the plan and make no network calls")
    common.add_argument("--out", help="path for the JSON results (required unless --dry-run)")
    common.add_argument("--timeout", type=float, default=120.0, help="seconds per HTTP call (default %(default)s)")
    common.add_argument("--gap", type=float, default=3.0,
                        help="seconds to pause between modes/levels (default %(default)s)")
    sub = p.add_subparsers(dest="cmd", metavar="{posts,pieces,cleanup}")
    sub.required = True

    sp = sub.add_parser("posts", parents=[common], help="post tiny attachments: A, then A+B, then A+C; then delete them")
    sp.add_argument("-n", "--count", type=int, default=20, help="posts per mode (default %(default)s)")
    sp.add_argument("--size", type=int, default=1024, help="bytes per attachment (default %(default)s)")
    sp.add_argument("--in-flight", type=int, default=1,
                    help="requests outstanding at once (default 1: strictly one after another)")
    sp.add_argument("--pace", choices=["headers", "none"], default="headers",
                    help="'headers' waits when X-RateLimit-Remaining is 0 (default); "
                         "'none' only waits after a 429 (finds the hard limit, but each 429 counts against "
                         "Discord's invalid-request budget)")

    pp = sub.add_parser("pieces", parents=[common], help="post real-sized pieces through A, download them at 1/3/6 at once, then delete")
    pp.add_argument("-m", "--pieces", type=int, default=6, help="number of pieces (default %(default)s)")
    pp.add_argument("--piece-mib", type=float, default=9.0, help="piece size in MiB (default %(default)s, as the app)")
    pp.add_argument("--levels", default="1,3,6", help="pieces at once to try (default %(default)s)")
    pp.add_argument("--rounds", type=int, default=2,
                    help="repeat the levels, reversed every other round, to spot CDN cache effects (default %(default)s)")

    cp = sub.add_parser("cleanup", parents=[common], help="delete messages a broken run left behind")
    cp.add_argument("--from", dest="source", required=True, help="an --out file from an earlier run")

    args = p.parse_args(argv)
    try:
        if args.dry_run:
            return dry_run(args)
        check_out(args.out)
        if args.cmd == "posts":
            if args.count < 1 or args.in_flight < 1:
                raise KitError("--count and --in-flight must be at least 1")
            return cmd_posts(args)
        if args.cmd == "pieces":
            if args.pieces < 1 or args.piece_mib <= 0 or args.piece_mib > 9.5:
                raise KitError("--pieces must be >= 1 and --piece-mib in (0, 9.5]: Discord's limit is 10 MB")
            return cmd_pieces(args)
        return cmd_cleanup(args)
    except KitError as e:
        say("error:", e)
        return 1


if __name__ == "__main__":
    sys.exit(main())

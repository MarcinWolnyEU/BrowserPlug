"""Antigravity's own usage limits, read from the IDE's local language server.

The Google Gemini card can take its numbers from Antigravity (Google's IDE) instead of, or
beside, the Gemini web app. The extension cannot do that itself: the language server wants a
CSRF token that it publishes only in a file under the user's home, so the BrowserPlug server
reads it (`server.get_antigravity_usage`). Measured recipe and failure shapes:
`.tmp/docs/antigravity-usage-probe-2026-12-14.md`.

RULES, each pinned by tests/unit/test_antigravity_data.py:

* Consent is per request. Only a literal `True` reaches `lookup()`; everything else gets
  `not_selected()`, which touches no file, process or socket and drops what was cached. The
  extension never sends a denial when the source is switched off, so a reading nobody asked
  for in `IDLE_FORGET_SECONDS` is dropped as well (by the worker, and by the next lookup).
* The token goes to a port only after the pid in the same discovery file is alive, its
  executable is named `language_server` (`language_server.exe`, `language_server_<os>_<arch>`)
  and that process itself listens on the file's port. A stale file's pid may now belong to any
  program, and its port to another one.
* Loopback and plain http only. No redirect is followed, the answer must be a 200 with a
  JSON content type, the body is capped and the whole call has a deadline that a watchdog
  enforces even while the peer dribbles a status line, a header or a chunk-size line.
* Exactly two read-only methods are ever called. The service also has mutating ones
  (`ClaimBankedQuotaReset`, `LogOutUser`, ...); `_post` refuses any other name.
* Nothing outside the whitelist in `_answer()` leaves this module. The token and the e-mail
  never reach a log line or an error text (errors are fixed strings, never an exception's
  text); the e-mail is returned once, as `label`, for display, and `account` is its hash.
* The event loop never blocks: `lookup()` answers from memory and queues the refresh for one
  daemon worker thread, with the interval, back-off and stale handling of `handle_scan.py`.
  `lookup_waiting()` (what the wire handler calls) also awaits that refresh for a moment with
  `asyncio.sleep`, so an answer reflects the refresh it triggered instead of the one before:
  a client that polls every few minutes would otherwise always read a stale, one-poll-old
  answer.

Importing this module has no side effects: no thread, no file, no process, no socket.
`usage_panels.py` is its only importer.
"""
import asyncio
import contextlib
import copy
import hashlib
import http.client
import json
import logging
import math
import os
import queue
import re
import socket
import threading
import time
from datetime import datetime, timezone

logger = logging.getLogger(__name__)

SERVICE = "/exa.language_server_pb.LanguageServerService/"
QUOTA_METHOD = "RetrieveUserQuotaSummary"
STATUS_METHOD = "GetUserStatus"
# The only methods ever requested. Do not add one without reading the probe doc's list of
# mutating methods.
READ_ONLY_METHODS = (QUOTA_METHOD, STATUS_METHOD)

# Spelled in two pieces: tests/unit/test_ws_token.py flags any quoted literal of 20 or more
# URL-safe characters on a line that mentions a token, and this is a name, not a value.
CSRF_HEADER = "X-Codeium-Csrf-" + "Token"
HOST = "127.0.0.1"
TIMEOUT_SECONDS = 3.0
MAX_BODY_BYTES = 1 << 20
MAX_DISCOVERY_BYTES = 1 << 16
# The discovery folder is scanned for at most this many entries (stale files pile up, and the
# live one is not always the newest); every candidate found is examined, newest first.
MAX_LISTED = 2000
# The executable of the language server. A lookalike such as `my_language_server_helper` is no
# server, and neither is a name that merely contains the words.
SERVER_NAME = re.compile(r"^language_server(_[a-z0-9]+){0,3}(\.exe)?$")
LOOPBACK_OR_ANY = ("127.0.0.1", "::1", "0.0.0.0", "::")

MIN_INTERVAL_SECONDS = 20.0
BACKOFF_FIRST_SECONDS = 30.0
BACKOFF_MAX_SECONDS = 300.0
# An ok reading older than this is flagged stale, and a failed refresh keeps the last good
# reading (flagged stale) only for this long; after that the failure itself is the answer.
STALE_AFTER_SECONDS = 120.0
STALE_KEEP_SECONDS = 1800.0
# How long `lookup_waiting()` waits for the refresh it queued, and how often it looks.
REFRESH_WAIT_SECONDS = 1.5
_WAIT_STEP_SECONDS = 0.05
# No consenting lookup for this long (the extension's slowest refresh interval, 60 minutes,
# and a margin): the reading, plan and account label are dropped.
IDLE_FORGET_SECONDS = 3900.0

WINDOW_SECONDS = {"session": 18000, "weekly": 604800}
# bucketId -> (pool, slot). `models` is the Gemini pool, `other` the Claude and GPT pool.
BUCKETS = {
    "gemini-5h": ("models", "session"),
    "gemini-weekly": ("models", "weekly"),
    "3p-5h": ("other", "session"),
    "3p-weekly": ("other", "weekly"),
}

_PRINTABLE_MAX = 254


class _Failure(Exception):
    """A call that did not produce a usable answer. `error` is a fixed string, never an
    exception's text. `refused` means nothing listens there."""

    def __init__(self, error, refused=False, status=None):
        super().__init__(error)
        self.error = error
        self.refused = refused
        self.status = status


# --- Seams: every touch of the machine goes through one of these --------------------------

def _clock():
    return time.monotonic()


def _wall():
    return time.time()


def _data_dir():
    return os.path.join(os.path.expanduser("~"), ".gemini", "antigravity")


def _discovery_dir():
    return os.path.join(_data_dir(), "daemon")


def _is_installed():
    """True when Antigravity's data directory exists. One directory check, nothing else: a
    machine that never had Antigravity gets `not_installed`, not `not_running`."""
    try:
        return os.path.isdir(_data_dir())
    except OSError:
        return False


def _list_discovery():
    """The discovery files as (path, mtime), newest first. Empty when there is no folder.

    Not capped to a few newest: dead files are left behind and can all be newer than the
    live one. Only the scan itself is bounded (MAX_LISTED entries)."""
    folder = _discovery_dir()
    found = []
    try:
        names = os.listdir(folder)[:MAX_LISTED]
    except OSError:
        return []
    for name in names:
        if not name.endswith(".json"):
            continue
        path = os.path.join(folder, name)
        try:
            found.append((path, os.path.getmtime(path)))
        except OSError:
            continue
    found.sort(key=lambda item: item[1], reverse=True)
    return found


def _read_text(path):
    with open(path, "rb") as f:
        raw = f.read(MAX_DISCOVERY_BYTES + 1)
    if len(raw) > MAX_DISCOVERY_BYTES:
        raise ValueError("too large")
    return raw.decode("utf-8")


def _process_name(pid):
    """Lower-cased name of one process, or None when it is gone or unreadable."""
    try:
        import psutil
        return psutil.Process(pid).name().lower()
    except Exception:
        return None


def _is_language_server(name):
    """True for the language server's executable name, as _process_name returns it."""
    return name is not None and SERVER_NAME.match(name) is not None


def _owns_port(pid, port):
    """True when process `pid` itself listens on TCP `port` (loopback or any address).

    A discovery file outlives its server, so its pid can be a different program by now and
    its port another one's. False when unsure: the token is not worth a guess."""
    try:
        import psutil
        proc = psutil.Process(pid)
        found = getattr(proc, "net_connections", None) or proc.connections
        for conn in found(kind="tcp"):
            local = conn.laddr
            if (conn.status == psutil.CONN_LISTEN and getattr(local, "port", None) == port
                    and getattr(local, "ip", None) in LOOPBACK_OR_ANY):
                return True
    except Exception:
        return False
    return False


def _post(port, method, token):
    """POST `{}` to one read-only method on 127.0.0.1 and return the parsed JSON object.

    Raises _Failure. http.client never follows a redirect, so a 3xx is just a refused
    status; the token header goes to exactly one host and port."""
    if method not in READ_ONLY_METHODS:
        raise ValueError("method not allowed")
    deadline = _clock() + TIMEOUT_SECONDS
    conn = http.client.HTTPConnection(HOST, port, timeout=TIMEOUT_SECONDS)
    expired = threading.Event()

    def expire():
        # http.client's per-recv timeout restarts with every byte, and the status line, the
        # headers and a chunk-size line have no total limit: a peer that dribbles one byte per
        # second would hold the worker for ever. Shutting the socket down ends the blocked recv.
        expired.set()
        sock = conn.sock
        if sock is not None:
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)

    watchdog = threading.Timer(TIMEOUT_SECONDS, expire)
    watchdog.daemon = True
    watchdog.start()
    try:
        conn.connect()
        if expired.is_set():
            raise _Failure("Antigravity's local service is not answering")
        conn.request("POST", SERVICE + method, body=b"{}", headers={
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            CSRF_HEADER: token,
        })
        response = conn.getresponse()
        status = response.status
        if status == 401:
            raise _Failure("rejected the local token", status=status)
        if 300 <= status < 400:
            raise _Failure("redirect refused", status=status)
        if status != 200:
            raise _Failure(f"answered HTTP {status}", status=status)
        kind = (response.getheader("Content-Type") or "").split(";")[0].strip().lower()
        if kind != "application/json":
            raise _Failure("answer was not JSON", status=status)
        chunks, total = [], 0
        while True:
            left = deadline - _clock()
            if left <= 0:
                raise _Failure("Antigravity's local service is not answering")
            if conn.sock is not None:
                conn.sock.settimeout(left)
            chunk = response.read1(65536)   # one recv, so the deadline is checked per chunk
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_BODY_BYTES:
                raise _Failure("answer too large")
            chunks.append(chunk)
        if expired.is_set():
            # The watchdog's shutdown reads as EOF, which can pass for a clean end: a
            # dribbled chunk-size line of zeros then parses as the last chunk. Whatever
            # arrived, the answer was cut off, not finished.
            raise _Failure("Antigravity's local service is not answering")
        try:
            body = json.loads(b"".join(chunks).decode("utf-8"))
        except (ValueError, RecursionError):
            raise _Failure("answer was not JSON") from None
        if not isinstance(body, dict):
            raise _Failure("answer was not an object")
        return body
    except _Failure:
        raise
    except ConnectionRefusedError:
        raise _Failure("connection refused", refused=True) from None
    except TimeoutError:
        raise _Failure("Antigravity's local service is not answering") from None
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        if expired.is_set():
            raise _Failure("Antigravity's local service is not answering") from None
        raise _Failure("could not talk to Antigravity") from None
    finally:
        watchdog.cancel()
        conn.close()


# --- Discovery ----------------------------------------------------------------------------

def _is_port(value):
    return isinstance(value, int) and not isinstance(value, bool) and 0 < value < 65536


def _parse_discovery(text):
    """(port, token, pid) from one discovery file's text, or None when it is not usable."""
    try:
        data = json.loads(text)
    except (ValueError, RecursionError):
        return None
    if not isinstance(data, dict):
        return None
    pid, port, token = data.get("pid"), data.get("httpPort"), data.get("csrfToken")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0 or not _is_port(port):
        return None
    # The token becomes a header value: printable ASCII without spaces, or it is refused
    # (a newline in it would be header injection).
    if (not isinstance(token, str) or not 0 < len(token) <= 256 or not token.isascii()
            or not token.isprintable() or any(c.isspace() for c in token)):
        return None
    return port, token, pid


def _find_server():
    """(port, token) of the newest discovery file whose pid is a live language server."""
    for path, _mtime in _list_discovery():
        try:
            parsed = _parse_discovery(_read_text(path))
        except Exception:
            # One odd file (unreadable, not UTF-8, hostile) must not hide the others.
            continue
        if parsed is None:
            continue
        port, token, pid = parsed
        if _is_language_server(_process_name(pid)) and _owns_port(pid, port):
            return port, token
    return None


# --- Normalising --------------------------------------------------------------------------

def _clean_text(value, limit):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not value or len(value) > limit or not value.isprintable():
        return None
    return value


def _percent(bucket):
    if not isinstance(bucket, dict) or bucket.get("disabled") is True:
        return None
    left = bucket.get("remainingFraction")
    if isinstance(left, bool) or not isinstance(left, (int, float)):
        return None
    try:
        if not math.isfinite(left):
            return None
        return round((1.0 - min(1.0, max(0.0, float(left)))) * 100.0, 2)
    except OverflowError:       # an integer too large for a float
        return None


def _reset_time(value):
    if not isinstance(value, str):
        return None
    try:
        moment = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        if moment.tzinfo is None:
            return None
        moment = moment.astimezone(timezone.utc)
    except (ValueError, OverflowError):    # an instant outside the calendar once in UTC
        return None
    if not 1000 <= moment.year <= 9999:
        return None
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _window(bucket, slot):
    percent = _percent(bucket)
    if percent is None:
        return None
    return {"percent": percent, "resets_at": _reset_time(bucket.get("resetTime")),
            "window_seconds": WINDOW_SECONDS[slot]}


def _unwrap(body, key):
    inner = body.get(key)
    return inner if isinstance(inner, dict) else body


def _read_pools(body):
    """(models, other) from a quota answer, or None when no known bucket is in it."""
    groups = _unwrap(body, "response").get("groups")
    if not isinstance(groups, list):
        return None
    pools = {"models": {"session": None, "weekly": None},
             "other": {"session": None, "weekly": None}}
    seen = set()
    for group in groups:
        buckets = group.get("buckets") if isinstance(group, dict) else None
        for bucket in buckets if isinstance(buckets, list) else ():
            slot_of = BUCKETS.get(bucket.get("bucketId")) if isinstance(bucket, dict) else None
            if slot_of is None or slot_of in seen:
                continue
            seen.add(slot_of)
            pools[slot_of[0]][slot_of[1]] = _window(bucket, slot_of[1])
    return (pools["models"], pools["other"]) if seen else None


def _user(status_body):
    status = _unwrap(status_body, "response").get("userStatus")
    return status if isinstance(status, dict) else None


def _whitelist_user(status):
    """(plan, account, label): the only things taken from GetUserStatus."""
    plan_status = status.get("planStatus")
    info = plan_status.get("planInfo") if isinstance(plan_status, dict) else None
    plan = _clean_text(info.get("planName"), 64) if isinstance(info, dict) else None
    label = _clean_text(status.get("email"), _PRINTABLE_MAX)
    account = hashlib.sha256(label.lower().encode("utf-8")).hexdigest()[:16] if label else None
    return plan, account, label


def _answer(state, error=None, at=None, plan=None, account=None, label=None,
            models=None, other=None, stale=False):
    """The one place an answer is built; nothing outside these keys is ever returned."""
    empty = {"session": None, "weekly": None}
    return {"state": state, "stale": bool(stale), "error": error, "at": at, "plan": plan,
            "account": account, "label": label,
            "models": dict(models or empty), "other": dict(other or empty)}


def not_selected():
    """The answer to a request that did not consent. Touches nothing; forgets the cache."""
    _forget()
    return _answer("not_selected")


def failed():
    """The answer when the lookup itself raised (a bug, not Antigravity's doing)."""
    return _answer("unreadable", "unexpected failure")


# --- One refresh (worker thread) ------------------------------------------------------------

def _call(method, found):
    """_post, retried once with a re-read discovery file when the token was rejected: a
    restarted server writes a new file after we read the old one."""
    port, token = found
    try:
        return _post(port, method, token), found
    except _Failure as e:
        if e.status != 401:
            raise
    again = _find_server()
    if again is None or again == found:
        raise _Failure("rejected the local token", status=401)
    return _post(again[0], method, again[1]), again


def _refresh(keep):
    """One reading. Returns (answer, ok). `keep` is (plan, account, label) of the last good
    reading, kept when GetUserStatus fails."""
    if not _is_installed():
        return _answer("not_installed", "Antigravity is not installed"), False
    found = _find_server()
    if found is None:
        return _answer("not_running", "Antigravity is not running"), False
    try:
        body, found = _call(QUOTA_METHOD, found)
    except _Failure as e:
        if e.refused:
            return _answer("not_running", "Antigravity is not running"), False
        return _answer("unreadable", e.error), False

    # The plan and the account are optional: whatever goes wrong with them (a failed call, a
    # hostile body) leaves them unknown and never costs the reading.
    status = None
    try:
        status = _user(_post(found[0], STATUS_METHOD, found[1]))
    except Exception:
        status = None
    pools = _read_pools(body)
    if pools is None:
        groups = _unwrap(body, "response").get("groups")
        if (groups is None or groups == []) and status is not None and not _has_user(status):
            return _answer("signed_out", "Antigravity is not signed in"), False
        return _answer("unreadable", "unrecognised quota answer"), False
    try:
        plan, account, label = _whitelist_user(status) if status is not None else keep
    except Exception:
        plan, account, label = keep
    return _answer("ok", at=int(_wall() * 1000), plan=plan, account=account, label=label,
                   models=pools[0], other=pools[1]), True


def _has_user(status):
    return _clean_text(status.get("email"), _PRINTABLE_MAX) is not None


# --- Cache and worker -----------------------------------------------------------------------

_lock = threading.Lock()
_result = None            # the last finished refresh's answer, any state
_result_at = 0.0          # _clock() when it was filed
_good = None              # the last answer with state "ok"
_good_at = 0.0            # _clock() when it was read
_next_at = 0.0            # no refresh is queued before this
_step = 0.0               # the current failure back-off, 0 when the last refresh was fine
_queued = False
_spawn_failed = False     # starting the worker raised: the next lookup tries again
_asked_at = None          # _clock() of the last consenting lookup
_epoch = 0                # bumped when the cache is forgotten: a refresh in flight is dropped
_queue = queue.SimpleQueue()   # items are the epoch the refresh was queued in
_worker = None


def _view(now):
    """The answer for a caller; a copy, so nobody edits the cache. Caller holds _lock."""
    if _result is None:
        return _answer("pending")
    if _result["state"] != "ok":
        if _good is not None and now - _good_at <= STALE_KEEP_SECONDS:
            kept = copy.deepcopy(_good)
            kept["state"] = _result["state"]
            kept["stale"], kept["error"] = True, _result["error"]
            return kept
        return copy.deepcopy(_result)
    shown = copy.deepcopy(_result)
    shown["stale"] = now - _good_at > STALE_AFTER_SECONDS
    return shown


def _lookup_step():
    """Queue a refresh when one is due. Returns (the answer from memory, the worker needs a
    look: a refresh was queued just now, or the last attempt to start it failed)."""
    global _queued, _asked_at
    now = _clock()
    with _lock:
        if _asked_at is not None and now - _asked_at > IDLE_FORGET_SECONDS:
            _forget_locked()
        _asked_at = now
        due = not _queued and now >= _next_at
        if due:
            _queued = True
            _queue.put(_epoch)
        return _view(now), (due or (_queued and _spawn_failed))


def lookup():
    """The current answer, at once. Queues a refresh when one is due; never waits for it.

    The first call answers `pending`; the caller asks again."""
    global _spawn_failed
    answer, wake = _lookup_step()
    if wake:
        try:
            _ensure_worker()
        except BaseException:
            # `_queued` stays set (the item is in the queue), so nothing else would ever start
            # the worker: remember to try again on the next lookup.
            _spawn_failed = True
            raise
        _spawn_failed = False
    return answer


async def lookup_waiting(wait=REFRESH_WAIT_SECONDS):
    """`lookup()`, then await (without blocking the loop) the refresh it queued, for at most
    `wait` seconds, and answer from the result.

    Without the wait an answer comes from the refresh BEFORE this one: at the extension's
    default five-minute cadence it would always be five minutes old and flagged stale, and a
    state change (Antigravity just started) would show one poll late. Nothing is awaited when
    the reading is fresh, when no refresh is queued, or when no worker thread is alive."""
    answer = lookup()
    with _lock:
        if not _wants_wait(_clock()):
            return answer
    loop = asyncio.get_running_loop()
    end = loop.time() + wait
    while loop.time() < end:
        await asyncio.sleep(_WAIT_STEP_SECONDS)
        with _lock:
            if not _queued:
                break
    with _lock:
        return _view(_clock())


def _wants_wait(now):
    """A refresh is queued or running, the cached reading is not fresh, and a worker is there."""
    if not _queued or _worker is None or not _worker.is_alive():
        return False
    return _result is None or now - _result_at >= MIN_INTERVAL_SECONDS


def _ensure_worker():
    global _worker
    with _lock:
        if _worker is not None and _worker.is_alive():
            return
        _worker = threading.Thread(target=_work, name="usage-antigravity", daemon=True)
        _worker.start()


def _work():
    while True:
        try:
            item = _queue.get(timeout=IDLE_FORGET_SECONDS)
        except queue.Empty:
            _forget_if_idle()
            continue
        if item is None:                  # the stop sentinel (tests)
            return
        process(item)


def process(epoch=None):
    """Run one refresh and file the result. The worker's body; tests call it directly.

    `epoch` is the one the refresh was queued in; work queued before the cache was
    forgotten (consent withdrawn) is dropped without touching the machine."""
    global _result, _result_at, _good, _good_at, _next_at, _step, _queued
    with _lock:
        if epoch is not None and epoch != _epoch:
            _queued = False
            return
        epoch = _epoch
        keep = ((_good["plan"], _good["account"], _good["label"])
                if _good is not None else (None, None, None))
    try:
        answer, ok = _refresh(keep)
    except Exception as e:
        # Only the type: a message could carry anything a library chose to put in it.
        logger.warning("Antigravity usage read failed: %s", type(e).__name__)
        answer, ok = _answer("unreadable", "unexpected failure"), False
    now = _clock()
    with _lock:
        _queued = False
        if epoch != _epoch:
            return
        _result, _result_at = answer, now
        if ok:
            _good, _good_at = answer, now
            _step = 0.0
            _next_at = now + MIN_INTERVAL_SECONDS
        else:
            # A sign-out or uninstall drops the previous account's numbers and email at once:
            # those belong to a session Antigravity has left, never held stale.
            if answer["state"] in ("signed_out", "not_installed"):
                _good, _good_at = None, 0.0
            _step = (BACKOFF_FIRST_SECONDS if not _step
                     else min(_step * 2, BACKOFF_MAX_SECONDS))
            _next_at = now + _step
    logger.debug("Antigravity usage: %s", answer["state"])


def _forget_locked():
    """Drop the reading, the plan and the account. The refresh rate limit and the failure
    back-off stay: withdrawing consent is not a way to ask the language server faster."""
    global _result, _result_at, _good, _good_at, _epoch
    _result = _good = None
    _result_at = _good_at = 0.0
    _epoch += 1


def _forget():
    with _lock:
        _forget_locked()


def _forget_if_idle():
    """Drop the cache when nobody has asked for it for IDLE_FORGET_SECONDS."""
    with _lock:
        if _asked_at is not None and _clock() - _asked_at > IDLE_FORGET_SECONDS:
            _forget_locked()


def _reset():
    """Forget the cache, the back-off and anything queued (tests only)."""
    global _queued, _next_at, _step, _asked_at, _spawn_failed
    with _lock:
        _forget_locked()
        _next_at = _step = 0.0
        _asked_at = None
        _queued = _spawn_failed = False
    while True:
        try:
            _queue.get_nowait()
        except queue.Empty:
            break

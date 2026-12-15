"""server/usage_panels/antigravity_data.py: Antigravity's quota, read for the Google Gemini card.

The rules under test (the module docstring lists them): consent is per request and anything
but a literal True touches nothing; the CSRF token goes only to a live `language_server`
process's own port; loopback http, no redirect, JSON only, capped body, deadline; only two
read-only methods are ever requested; the answer is a whitelist; the event loop never waits.

Every file, process and HTTP touch goes through a module seam, and `World` records each one,
because the module swallows its own errors and an assertion raised inside it would vanish.
`_post` itself is exercised against a real HTTP server on 127.0.0.1.

Run: uv run --locked --script tests/run.py unit/test_antigravity_data.py -q
"""
import asyncio
import ast
import contextlib
import dataclasses
import hashlib
import http.client
import http.server
import json
import logging
import os
import queue
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

import test_imports  # noqa: F401
from server.server import BrowserPlugServer
from server.usage_panels import antigravity_data as ag
from server.usage_panels import usage_panels
from wait_helper import wait_until

# The conftest turns the worker thread off for every test; one test here wants the real one.
_REAL_ENSURE_WORKER = ag._ensure_worker

REPO = Path(__file__).resolve().parents[2]
EMAIL = "user@example.org"
NAME = "Example Person"
PLAN = "Pro"
PICTURE = "data:image/png;base64,QUJD"
GEMINI_5H = "2026-12-15T01:12:05Z"
GEMINI_WEEKLY = "2026-12-21T15:12:05Z"


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


@pytest.fixture
def clock(monkeypatch):
    c = Clock()
    monkeypatch.setattr(ag, "_clock", c)
    monkeypatch.setattr(ag, "_wall", lambda: 1_800_000_000.5)
    return c


def quota(g5=1.0, gw=0.8493233, t5=1.0, tw=1.0, extra_group=None):
    """A RetrieveUserQuotaSummary answer in the shape the probe measured."""
    gemini = [{"bucketId": "gemini-weekly", "window": "weekly", "resetTime": GEMINI_WEEKLY,
               "displayName": "Weekly Limit Remaining", "description": "6 days left"},
              {"bucketId": "gemini-5h", "window": "5h", "resetTime": GEMINI_5H}]
    third = [{"bucketId": "3p-weekly", "window": "weekly"}, {"bucketId": "3p-5h", "window": "5h"}]
    for bucket, left in zip(gemini + third, (gw, g5, tw, t5)):
        if left is not None:
            bucket["remainingFraction"] = left
    groups = [{"displayName": "Gemini Models", "buckets": gemini},
              {"displayName": "Claude and GPT models", "buckets": third}]
    return {"response": {"groups": groups + ([extra_group] if extra_group else []),
                         "description": "Within each group, models share a limit."}}


def user_status(email=EMAIL, plan=PLAN):
    status = {"name": NAME, "email": email, "profilePictureUrl": PICTURE,
              "planStatus": {"planInfo": {"planName": plan, "teamsTier": "TEAMS_TIER_PRO"},
                             "availablePromptCredits": 12345},
              "userTier": {"id": "g1-pro-tier", "description": "Google AI Pro"}}
    return {"userStatus": status}


class World:
    """The machine as the module sees it, with every touch recorded."""

    def __init__(self, monkeypatch, fake_post=True):
        self.touched = []
        self.posts = []                  # (port, method, token)
        self.files = {}                  # path -> (mtime, text)
        self.procs = {}                  # pid -> process name
        self.listening = set()           # (pid, port) pairs the process really listens on
        self.answers = {ag.QUOTA_METHOD: quota(), ag.STATUS_METHOD: user_status()}
        self.on_post = None
        self.installed = True            # the data directory exists
        self.installed_checks = 0
        monkeypatch.setattr(ag, "_is_installed", self._installed)
        monkeypatch.setattr(ag, "_list_discovery", self._list)
        monkeypatch.setattr(ag, "_read_text", self._read)
        monkeypatch.setattr(ag, "_process_name", self._proc)
        monkeypatch.setattr(ag, "_owns_port", self._owns)
        if fake_post:
            monkeypatch.setattr(ag, "_post", self._post)

    def _installed(self):
        self.installed_checks += 1
        return self.installed

    def _list(self):
        self.touched.append(("list",))
        return sorted(((p, m) for p, (m, _t) in self.files.items()),
                      key=lambda item: item[1], reverse=True)

    def _read(self, path):
        self.touched.append(("read", path))
        return self.files[path][1]

    def _proc(self, pid):
        self.touched.append(("proc", pid))
        return self.procs.get(pid)

    def _owns(self, pid, port):
        self.touched.append(("owns", pid, port))
        return (pid, port) in self.listening

    def _post(self, port, method, token):
        self.touched.append(("post", port, method))
        self.posts.append((port, method, token))
        if self.on_post is not None:
            self.on_post(port, method, token)
        answer = self.answers[method]
        if isinstance(answer, BaseException):
            raise answer
        return answer

    def server(self, name="hub_1.json", mtime=100.0, pid=500, port=59186, token=None,
               proc="language_server.exe", listens=True):
        """A discovery file, plus (by default) a live language server behind its pid that
        listens on the file's port."""
        token = token or secrets.token_urlsafe(24)
        text = json.dumps({"pid": pid, "httpPort": port, "httpsPort": port - 1,
                           "lsVersion": "2.37.0", "csrfToken": token})
        self.files[f"/home/.gemini/antigravity/daemon/{name}"] = (mtime, text)
        if proc is not None:
            self.procs[pid] = proc
            if listens:
                self.listening.add((pid, port))
        return token


@pytest.fixture
def world(monkeypatch):
    return World(monkeypatch)


def work():
    """Take the queued refresh off the queue and run it on this thread, as the worker would."""
    while True:
        try:
            ag._queue.get_nowait()
        except queue.Empty:
            break
    ag.process()


def refresh():
    """One refresh on this thread, as the worker would run it."""
    work()
    return ag.lookup()


# --- consent: anything but a literal True touches nothing -----------------------------------

@pytest.mark.parametrize("read", [False, None, "true", "True", 1, 0, "", [True], {"read": True}])
def test_a_request_that_did_not_consent_touches_nothing(world, monkeypatch, read):
    world.server()
    spawned = []
    monkeypatch.setattr(ag, "_ensure_worker", lambda: spawned.append(1))
    answer = usage_panels.antigravity(read)
    assert answer["state"] == "not_selected"
    assert world.touched == []
    assert spawned == [], "no worker thread for a denied request"
    assert ag._queue.qsize() == 0


def test_a_consenting_request_does_reach_the_machine(world, monkeypatch):
    """The positive control for the test above: the same world, `read: True`."""
    token = world.server()
    spawned = []
    monkeypatch.setattr(ag, "_ensure_worker", lambda: spawned.append(1))
    assert usage_panels.antigravity(True)["state"] == "pending"
    assert spawned == [1]
    work()
    answer = usage_panels.antigravity(True)
    assert answer["state"] == "ok"
    assert ("list",) in world.touched and ("proc", 500) in world.touched
    assert {m for _p, m, _t in world.posts} == {ag.QUOTA_METHOD, ag.STATUS_METHOD}
    assert all(t == token for _p, _m, t in world.posts)


def test_a_denied_request_drops_the_cached_reading(world):
    world.server()
    usage_panels.antigravity(True)
    work()
    assert usage_panels.antigravity(True)["state"] == "ok"
    assert usage_panels.antigravity(False)["state"] == "not_selected"
    world.touched.clear()
    again = usage_panels.antigravity(True)
    assert again["state"] == "pending", "nothing survives a denial"
    assert again["plan"] is None and again["label"] is None and again["models"]["weekly"] is None


def test_a_refresh_in_flight_when_consent_is_withdrawn_is_discarded(world):
    world.server()
    world.on_post = lambda *a: ag.not_selected()
    usage_panels.antigravity(True)
    work()
    assert ag._result is None and ag._good is None
    assert usage_panels.antigravity(True)["state"] == "pending"


def test_a_failing_lookup_answers_instead_of_raising(world, monkeypatch, caplog):
    def boom():
        raise RuntimeError(f"boom {EMAIL}")

    monkeypatch.setattr(ag, "lookup", boom)
    with caplog.at_level(logging.DEBUG):
        answer = usage_panels.antigravity(True)
    assert answer["state"] == "unreadable"
    assert EMAIL not in caplog.text, "only the exception's type may be logged"


# --- discovery ----------------------------------------------------------------------------

def test_a_stale_file_gets_no_request_and_its_token_is_never_sent(world):
    dead = world.server("hub_1.json", mtime=300.0, pid=11, proc=None)
    wrong = world.server("hub_2.json", mtime=200.0, pid=22, proc="notepad.exe", port=1111)
    live = world.server("hub_3.json", mtime=100.0, pid=33, port=2222)
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"
    assert {p for p, _m, _t in world.posts} == {2222}, "only the live server's port"
    sent = {t for _p, _m, t in world.posts}
    assert sent == {live} and dead not in sent and wrong not in sent


def test_only_stale_files_mean_not_running_and_no_request(world):
    world.server("hub_1.json", pid=11, proc=None)
    world.server("hub_2.json", mtime=50.0, pid=22, proc="chrome.exe")
    usage_panels.antigravity(True)
    answer = refresh()
    assert answer["state"] == "not_running"
    assert world.posts == []


def test_no_data_directory_means_not_installed_and_touches_nothing_else(world):
    """Antigravity was never installed: one directory check, no listing, process or socket."""
    world.server()                       # even a perfect-looking server is not consulted
    world.installed = False
    usage_panels.antigravity(True)
    answer = refresh()
    assert answer["state"] == "not_installed"
    assert answer["error"] == "Antigravity is not installed"
    assert answer["models"] == {"session": None, "weekly": None}
    assert world.installed_checks == 1
    assert world.touched == [] and world.posts == []


def test_a_data_directory_without_a_live_server_is_not_running_not_not_installed(world):
    """The positive control: the directory exists, only the server is missing."""
    world.installed = True
    usage_panels.antigravity(True)
    assert refresh()["state"] == "not_running"


def test_not_installed_backs_off_like_any_failure(world, clock):
    world.installed = False
    usage_panels.antigravity(True)
    work()
    assert ag._step == ag.BACKOFF_FIRST_SECONDS
    checks = world.installed_checks
    clock.t += 5
    usage_panels.antigravity(True)
    assert ag._queue.qsize() == 0 and world.installed_checks == checks, "no new read before the back-off"


def test_installing_antigravity_later_is_noticed(world, clock):
    world.installed = False
    usage_panels.antigravity(True)
    work()
    assert ag.lookup()["state"] == "not_installed"
    world.server()
    world.installed = True
    clock.t += ag.BACKOFF_FIRST_SECONDS + 1
    ag.lookup()
    assert refresh()["state"] == "ok"


def test_the_data_directory_is_the_parent_of_the_discovery_folder():
    assert Path(ag._discovery_dir()).parent == Path(ag._data_dir())
    assert Path(ag._data_dir()).parts[-2:] == (".gemini", "antigravity")


def test_the_real_installed_check_follows_the_directory(monkeypatch, tmp_path):
    monkeypatch.setattr(ag, "_data_dir", lambda: str(tmp_path / "antigravity"))
    assert ag._is_installed() is False
    (tmp_path / "antigravity").mkdir()
    assert ag._is_installed() is True


def test_a_language_server_on_linux_or_macos_is_found_by_name(world):
    world.server(proc="language_server_linux_x64")
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"


def test_the_newest_live_file_wins(world):
    old = world.server("hub_1.json", mtime=100.0, pid=11, port=1111)
    new = world.server("hub_2.json", mtime=900.0, pid=22, port=2222)
    usage_panels.antigravity(True)
    refresh()
    assert {(p, t) for p, _m, t in world.posts} == {(2222, new)}
    assert old not in {t for _p, _m, t in world.posts}


def test_a_newer_dead_file_does_not_hide_an_older_live_one(world):
    world.server("hub_1.json", mtime=100.0, pid=11, port=1111)
    world.server("hub_2.json", mtime=900.0, pid=22, port=2222, proc=None)
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"
    assert {p for p, _m, _t in world.posts} == {1111}


@pytest.mark.parametrize("text", [
    "{", "", "[]", "null", "42", '"x"', "{}", '{"pid": 5}',
    '{"pid": 5, "httpPort": 59186}',
    '{"pid": 5, "httpPort": 59186, "csrfToken": ""}',
    '{"pid": "5", "httpPort": 59186, "csrfToken": "x"}',
    '{"pid": true, "httpPort": 59186, "csrfToken": "x"}',
    '{"pid": 0, "httpPort": 59186, "csrfToken": "x"}',
])
def test_a_malformed_discovery_file_is_skipped(world, text):
    world.server("hub_good.json", mtime=10.0, pid=77, port=3333)
    world.files["/home/.gemini/antigravity/daemon/hub_bad.json"] = (999.0, text)
    world.procs[5] = "language_server.exe"
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"
    assert {p for p, _m, _t in world.posts} == {3333}


def test_an_unreadable_discovery_file_is_skipped(world, monkeypatch):
    world.server("hub_good.json", mtime=10.0, pid=77, port=3333)
    world.files["/home/.gemini/antigravity/daemon/hub_gone.json"] = (999.0, "{}")
    real_read = world._read

    def read(path):
        if path.endswith("hub_gone.json"):
            raise OSError("fake fs: gone")
        return real_read(path)

    monkeypatch.setattr(ag, "_read_text", read)
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"


@pytest.mark.parametrize("port", [0, -1, 65536, 99999, "59186", None, True, 59186.0, [59186]])
def test_a_bad_port_is_never_dialled(world, port):
    token = secrets.token_urlsafe(24)
    world.files["/home/.gemini/antigravity/daemon/hub_1.json"] = (
        1.0, json.dumps({"pid": 5, "httpPort": port, "csrfToken": token}))
    world.procs[5] = "language_server.exe"
    usage_panels.antigravity(True)
    assert refresh()["state"] == "not_running"
    assert world.posts == []


@pytest.mark.parametrize("token", ["", " ", "a b", "tok\r\nX-Evil: 1", "tök", "x" * 300,
                                   None, 7, ["t"], "\u0000"])
def test_a_token_that_cannot_be_a_header_value_is_refused(world, token):
    world.files["/home/.gemini/antigravity/daemon/hub_1.json"] = (
        1.0, json.dumps({"pid": 5, "httpPort": 59186, "csrfToken": token}))
    world.procs[5] = "language_server.exe"
    usage_panels.antigravity(True)
    assert refresh()["state"] == "not_running"
    assert world.posts == []


def test_a_rejected_token_is_retried_once_with_a_re_read_file(world):
    first = world.server(pid=5, port=1111)
    seen = []

    def on_post(port, method, token):
        seen.append(token)
        if token == first and method == ag.QUOTA_METHOD:
            # The server restarted and wrote a new file after we read the old one.
            world.server(pid=5, port=1111, token=second)
            raise ag._Failure("rejected the local token", status=401)

    second = secrets.token_urlsafe(24)
    world.on_post = on_post
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"
    assert seen[0] == first and set(seen[1:]) == {second}


def test_a_rejected_token_that_is_still_the_same_is_not_retried(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = ag._Failure("rejected the local token", status=401)
    usage_panels.antigravity(True)
    answer = refresh()
    assert answer["state"] == "unreadable" and answer["error"] == "rejected the local token"
    assert [m for _p, m, _t in world.posts] == [ag.QUOTA_METHOD]


def test_the_real_discovery_folder_is_listed_newest_first(tmp_path, monkeypatch):
    for name, mtime in (("hub_1.json", 100), ("hub_2.json", 300), ("hub_3.json", 200)):
        (tmp_path / name).write_text("{}")
        os.utime(tmp_path / name, (mtime, mtime))
    (tmp_path / "notes.txt").write_text("x")
    monkeypatch.setattr(ag, "_discovery_dir", lambda: str(tmp_path))
    assert [Path(p).name for p, _m in ag._list_discovery()] == [
        "hub_2.json", "hub_3.json", "hub_1.json"]
    monkeypatch.setattr(ag, "_discovery_dir", lambda: str(tmp_path / "missing"))
    assert ag._list_discovery() == []


def test_the_real_discovery_dir_is_under_the_home_gemini_folder():
    parts = Path(ag._discovery_dir()).parts
    assert parts[-3:] == (".gemini", "antigravity", "daemon")


def test_an_oversized_discovery_file_is_refused(tmp_path):
    path = tmp_path / "hub_1.json"
    path.write_text(" " * (ag.MAX_DISCOVERY_BYTES + 10))
    with pytest.raises(ValueError):
        ag._read_text(str(path))
    path.write_text("{}")
    assert ag._read_text(str(path)) == "{}"


def test_the_real_process_name_seam():
    assert "python" in ag._process_name(os.getpid())
    assert ag._process_name(2 ** 22 + 12345) is None


# --- the HTTP call, against a real server on 127.0.0.1 -----------------------------------------

class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.server.seen.append({"method": self.command, "path": self.path,
                                 "headers": dict(self.headers), "body": body})
        try:
            self.server.responder(self)
        except OSError:
            pass

    def do_GET(self):
        self.server.seen.append({"method": "GET", "path": self.path,
                                 "headers": dict(self.headers), "body": b""})
        self.send_error(405)

    def log_message(self, *args):
        pass


class _Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        pass


def reply(h, status=200, ctype="application/json", body=b"{}", headers=()):
    h.send_response(status)
    if ctype is not None:
        h.send_header("Content-Type", ctype)
    for key, value in headers:
        h.send_header(key, value)
    h.send_header("Content-Length", str(len(body)))
    h.end_headers()
    h.wfile.write(body)


@contextlib.contextmanager
def serve(responder):
    server = _Server(("127.0.0.1", 0), _Handler)
    server.seen, server.responder = [], responder
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def post(server, method=ag.QUOTA_METHOD, token="t0ken"):
    return ag._post(server.server_address[1], method, token)


def failure(server, **kw):
    with pytest.raises(ag._Failure) as caught:
        post(server, **kw)
    return caught.value


def test_post_sends_the_documented_request_to_loopback_over_http(monkeypatch):
    token = secrets.token_urlsafe(24)
    with serve(lambda h: reply(h, body=b'{"ok": true}')) as srv:
        port = srv.server_address[1]
        made = []
        real = http.client.HTTPConnection

        class Recording(real):
            def __init__(self, host, *a, **k):
                made.append((type(self).__name__, host, a, k))
                super().__init__(host, *a, **k)

        monkeypatch.setattr(http.client, "HTTPConnection", Recording)
        assert ag._post(port, ag.QUOTA_METHOD, token) == {"ok": True}
    assert made[0][0] == "Recording" and made[0][1] == "127.0.0.1"
    (request,) = srv.seen
    assert request["method"] == "POST"
    assert request["path"] == "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary"
    assert request["body"] == b"{}"
    headers = {k.lower(): v for k, v in request["headers"].items()}
    assert headers["content-type"] == "application/json"
    assert headers["connect-protocol-version"] == "1"
    assert headers[ag.CSRF_HEADER.lower()] == token
    assert headers["host"] == f"127.0.0.1:{port}"


def test_the_module_never_builds_an_https_or_non_loopback_url():
    source = Path(ag.__file__).read_text(encoding="utf-8")
    assert "HTTPSConnection" not in source and "urlopen" not in source
    assert "https://" not in source and "localhost" not in source
    assert ag.HOST == "127.0.0.1"


def test_a_json_content_type_with_a_charset_is_accepted():
    with serve(lambda h: reply(h, ctype="application/json; charset=utf-8")) as srv:
        assert post(srv) == {}


def test_a_redirect_is_refused_and_never_followed():
    with serve(lambda h: reply(h, status=200, body=b"{}")) as target:
        where = f"http://127.0.0.1:{target.server_address[1]}/x"
        with serve(lambda h: reply(h, status=302, ctype=None, body=b"",
                                   headers=[("Location", where)])) as srv:
            err = failure(srv)
        assert err.error == "redirect refused"
        assert target.seen == [], "the token header never reaches the redirect target"
    assert len(srv.seen) == 1, "the origin was asked once"


@pytest.mark.parametrize("ctype", ["text/html", "text/plain", None, "application/jsonx"])
def test_a_200_that_is_not_json_is_refused(ctype):
    """An unknown service path answers 200 with the web UI shell (probe doc)."""
    with serve(lambda h: reply(h, ctype=ctype, body=b"<html>window.__APP_CONFIG__</html>")) as srv:
        assert failure(srv).error == "answer was not JSON"


@pytest.mark.parametrize("body,error", [(b"{not json", "answer was not JSON"),
                                        (b"[1, 2]", "answer was not an object"),
                                        (b"\xff\xfe", "answer was not JSON")])
def test_a_json_content_type_with_a_bad_body_is_refused(body, error):
    with serve(lambda h: reply(h, body=body)) as srv:
        assert failure(srv).error == error


@pytest.mark.parametrize("status,error", [
    (401, "rejected the local token"), (404, "answered HTTP 404"),
    (500, "answered HTTP 500"), (501, "answered HTTP 501"), (204, "answered HTTP 204")])
def test_a_non_200_status_is_refused(status, error):
    body = json.dumps({"code": "unauthenticated", "message": "invalid CSRF token"}).encode()
    with serve(lambda h: reply(h, status=status, body=body if status != 204 else b"")) as srv:
        err = failure(srv)
    assert err.error == error and err.status == status
    assert "CSRF" not in err.error, "the server's own text is never passed on"


def test_the_body_is_capped(monkeypatch):
    monkeypatch.setattr(ag, "MAX_BODY_BYTES", 100)
    with serve(lambda h: reply(h, body=b'{"a": "' + b"x" * 5000 + b'"}')) as srv:
        assert failure(srv).error == "answer too large"
    with serve(lambda h: reply(h, body=b'{"a": "x"}')) as srv:
        assert post(srv) == {"a": "x"}, "positive control: a small body passes"


def test_a_silent_server_times_out(monkeypatch):
    monkeypatch.setattr(ag, "TIMEOUT_SECONDS", 0.3)
    release = threading.Event()
    with serve(lambda h: release.wait(5)) as srv:
        t0 = time.monotonic()
        err = failure(srv)
        release.set()
    assert err.error == "Antigravity's local service is not answering"
    assert time.monotonic() - t0 < 3.0


def test_a_slow_trickle_hits_the_total_deadline(monkeypatch):
    monkeypatch.setattr(ag, "TIMEOUT_SECONDS", 0.5)

    def drip(h):
        h.send_response(200)
        h.send_header("Content-Type", "application/json")
        h.send_header("Content-Length", "40")
        h.end_headers()
        for _ in range(40):
            h.wfile.write(b" ")
            h.wfile.flush()
            time.sleep(0.1)

    with serve(drip) as srv:
        t0 = time.monotonic()
        err = failure(srv)
    assert err.error == "Antigravity's local service is not answering"
    assert time.monotonic() - t0 < 3.0, "each read was in time; the sum was not"


def test_a_closed_port_is_connection_refused():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    with pytest.raises(ag._Failure) as caught:
        ag._post(port, ag.QUOTA_METHOD, "t0ken")
    assert caught.value.refused is True


def test_only_the_two_read_only_methods_are_ever_requested():
    assert ag.READ_ONLY_METHODS == ("RetrieveUserQuotaSummary", "GetUserStatus")
    with serve(lambda h: reply(h)) as srv:
        for method in ("ClaimBankedQuotaReset", "LogOutUser", "Exit", "SetUserSettings",
                       "GetAuthStatus", "", "RetrieveUserQuotaSummary/../Exit",
                       "retrieveuserquotasummary"):
            with pytest.raises(ValueError):
                post(srv, method=method)
        assert srv.seen == [], "a refused method is never sent"
        post(srv, method="GetUserStatus")
        post(srv, method="RetrieveUserQuotaSummary")
    assert [r["path"].rsplit("/", 1)[1] for r in srv.seen] == [
        "GetUserStatus", "RetrieveUserQuotaSummary"]


def test_a_full_refresh_over_real_http_requests_exactly_the_two_methods(monkeypatch):
    token = secrets.token_urlsafe(24)

    def answer(h):
        name = h.path.rsplit("/", 1)[1]
        body = {ag.QUOTA_METHOD: quota(gw=0.5), ag.STATUS_METHOD: user_status()}[name]
        reply(h, body=json.dumps(body).encode())

    world = World(monkeypatch, fake_post=False)     # discovery is faked, the HTTP call is real
    with serve(answer) as srv:
        world.server(port=srv.server_address[1], token=token)
        ag.lookup()
        work()
        got = ag.lookup()
    assert got["state"] == "ok"
    assert got["models"]["weekly"]["percent"] == 50.0
    assert [r["path"].rsplit("/", 1)[1] for r in srv.seen] == [
        "RetrieveUserQuotaSummary", "GetUserStatus"]
    assert {r["headers"].get(ag.CSRF_HEADER) for r in srv.seen} == {token}


# --- normalising ----------------------------------------------------------------------------

def window(answer, pool="models", slot="weekly"):
    return answer[pool][slot]


def read_with(world, **kw):
    world.server()
    world.answers[ag.QUOTA_METHOD] = quota(**kw)
    usage_panels.antigravity(True)
    return refresh()


def test_remaining_becomes_used_and_windows_have_their_length(world, clock):
    got = read_with(world, g5=0.25, gw=0.8493233, t5=0.0, tw=1.0)
    assert got["state"] == "ok"
    assert window(got, "models", "weekly") == {
        "percent": 15.07, "resets_at": GEMINI_WEEKLY, "window_seconds": 604800}
    assert window(got, "models", "session") == {
        "percent": 75.0, "resets_at": GEMINI_5H, "window_seconds": 18000}
    assert window(got, "other", "session")["percent"] == 100.0
    assert window(got, "other", "weekly")["percent"] == 0.0
    assert window(got, "other", "weekly")["window_seconds"] == 604800
    assert got["at"] == 1_800_000_000_500


@pytest.mark.parametrize("left,used", [(1, 0.0), (0, 100.0), (0.5, 50.0), (1.7, 0.0),
                                       (-0.3, 100.0), (1e9, 0.0), (0.99999, 0.0)])
def test_the_fraction_is_clamped(world, left, used):
    assert window(read_with(world, gw=left))["percent"] == used


@pytest.mark.parametrize("left", [None, "0.5", True, [0.5], {"v": 1}, float("nan"),
                                  float("inf")])
def test_a_missing_or_unusable_fraction_is_unknown_not_zero_or_full(world, left):
    got = read_with(world, gw=left)
    assert got["state"] == "ok"
    assert window(got) is None
    assert window(got, "models", "session") is not None


def test_a_disabled_bucket_is_unknown(world):
    world.server()
    body = quota()
    body["response"]["groups"][0]["buckets"][0]["disabled"] = True
    world.answers[ag.QUOTA_METHOD] = body
    usage_panels.antigravity(True)
    got = refresh()
    assert window(got) is None
    assert window(got, "models", "session")["percent"] == 0.0


def test_a_missing_reset_time_is_null_not_an_error(world):
    world.server()
    body = quota()
    del body["response"]["groups"][0]["buckets"][0]["resetTime"]
    world.answers[ag.QUOTA_METHOD] = body
    usage_panels.antigravity(True)
    got = refresh()
    assert got["models"]["weekly"] == {"percent": 15.07, "resets_at": None,
                                       "window_seconds": 604800}
    assert got["other"]["weekly"]["resets_at"] is None, "the 3p buckets have none at 100%"


@pytest.mark.parametrize("raw,expected", [
    ("2026-12-21T15:12:05Z", "2026-12-21T15:12:05Z"),
    ("2026-12-21T16:12:05+01:00", "2026-12-21T15:12:05Z"),
    ("tomorrow", None), ("", None), ("2026-12-21T15:12:05", None), (1797865925, None),
    (None, None)])
def test_reset_times_are_normalised_to_utc_or_null(world, raw, expected):
    world.server()
    body = quota()
    body["response"]["groups"][0]["buckets"][0]["resetTime"] = raw
    world.answers[ag.QUOTA_METHOD] = body
    usage_panels.antigravity(True)
    assert window(refresh())["resets_at"] == expected


def test_unknown_buckets_are_ignored_and_the_first_duplicate_wins(world):
    world.server()
    body = quota(extra_group={"buckets": [
        {"bucketId": "gemini-weekly", "remainingFraction": 0.0},
        {"bucketId": "mutate-everything", "remainingFraction": 0.0}, "junk", 5, None]})
    body["response"]["groups"].append("junk")
    world.answers[ag.QUOTA_METHOD] = body
    usage_panels.antigravity(True)
    assert window(refresh())["percent"] == 15.07


def test_groups_without_a_known_bucket_are_unreadable_not_ok(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = {"response": {"groups": [
        {"buckets": [{"bucketId": "new-thing", "remainingFraction": 1}]}]}}
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "unreadable" and got["error"] == "unrecognised quota answer"
    assert got["models"] == {"session": None, "weekly": None}


def test_the_quota_answer_without_the_response_wrapper_is_read_too(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = quota()["response"]
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"


# --- signed out, not running, unreadable -------------------------------------------------------

def test_no_groups_and_no_user_is_signed_out(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = {"response": {}}
    world.answers[ag.STATUS_METHOD] = {"userStatus": {}}
    usage_panels.antigravity(True)
    assert refresh()["state"] == "signed_out"


def test_no_groups_but_a_user_is_unreadable(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = {"response": {"groups": []}}
    usage_panels.antigravity(True)
    assert refresh()["state"] == "unreadable"


def test_no_groups_and_no_status_answer_is_unreadable_not_signed_out(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = {"response": {}}
    world.answers[ag.STATUS_METHOD] = ag._Failure("answered HTTP 500", status=500)
    usage_panels.antigravity(True)
    assert refresh()["state"] == "unreadable"


def test_connection_refused_is_not_running(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = ag._Failure("connection refused", refused=True)
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "not_running" and got["error"] == "Antigravity is not running"


@pytest.mark.parametrize("error,status", [("answer was not JSON", 200), ("answered HTTP 500", 500),
                                          ("Antigravity's local service is not answering", None)])
def test_other_failures_are_unreadable_with_the_fixed_text(world, error, status):
    world.server()
    world.answers[ag.QUOTA_METHOD] = ag._Failure(error, status=status)
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "unreadable" and got["error"] == error


# --- the answer is a whitelist ---------------------------------------------------------------

def test_only_the_label_carries_the_address_and_nothing_else_leaks(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = quota(extra_group={"displayName": "Secret group name",
                                                        "buckets": []})
    usage_panels.antigravity(True)
    got = refresh()
    assert set(got) == {"state", "stale", "error", "at", "plan", "account", "label",
                        "models", "other"}
    assert got["label"] == EMAIL and got["plan"] == PLAN
    assert re.fullmatch(r"[0-9a-f]{16}", got["account"])
    assert got["account"] == hashlib.sha256(EMAIL.encode()).hexdigest()[:16]
    rest = json.dumps({k: v for k, v in got.items() if k != "label"})
    for leaked in (EMAIL, "example.org", NAME, "Example", PICTURE, "12345", "g1-pro-tier",
                   "Google AI Pro", "Secret group name", "Weekly Limit Remaining",
                   "6 days left", "Within each group"):
        assert leaked not in rest, leaked
        if leaked != EMAIL and leaked != "example.org":
            assert leaked not in json.dumps(got), leaked
    for pool in (got["models"], got["other"]):
        for slot in pool.values():
            assert set(slot) == {"percent", "resets_at", "window_seconds"}


def test_the_account_id_ignores_the_case_of_the_address(world):
    world.server()
    world.answers[ag.STATUS_METHOD] = user_status(email="User@Example.ORG")
    usage_panels.antigravity(True)
    assert refresh()["account"] == hashlib.sha256(EMAIL.encode()).hexdigest()[:16]


@pytest.mark.parametrize("status", [
    {"userStatus": {"email": "a\nb@example.org", "planStatus": {"planInfo": {"planName": "P\nQ"}}}},
    {"userStatus": {"email": 7, "planStatus": {"planInfo": {"planName": ["x"]}}}},
    {"userStatus": {"email": "x" * 400, "planStatus": {"planInfo": {"planName": "y" * 400}}}},
    {"userStatus": {"planStatus": "nope"}}, {"userStatus": "nope"}, {}, {"response": []}])
def test_odd_user_fields_give_null_not_a_crash(world, status):
    world.server()
    world.answers[ag.STATUS_METHOD] = status
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "ok"
    assert got["plan"] is None and got["label"] is None and got["account"] is None


def test_the_token_and_the_address_stay_out_of_logs_errors_and_answers(world, caplog):
    token = world.server()
    seen = []
    failures = [ag._Failure("rejected the local token", status=401),
                ag._Failure("answered HTTP 500", status=500),
                RuntimeError(f"boom {token} {EMAIL}"), KeyError(token), ValueError(EMAIL),
                ag._Failure("connection refused", refused=True)]
    with caplog.at_level(logging.DEBUG):
        for bad in failures:
            world.answers[ag.QUOTA_METHOD] = bad
            usage_panels.antigravity(True)
            seen.append(refresh())
            ag._reset()
        world.answers[ag.QUOTA_METHOD] = quota()
        usage_panels.antigravity(True)
        seen.append(refresh())
    blob = json.dumps(seen)
    assert token not in blob and token not in caplog.text
    assert EMAIL not in caplog.text and "example.org" not in caplog.text
    assert [a["state"] for a in seen][:2] == ["unreadable", "unreadable"]
    assert "RuntimeError" in caplog.text, "an unexpected failure is logged by type only"
    for answer in seen[:-1]:
        assert answer["error"] and token not in answer["error"] and EMAIL not in answer["error"]


def test_get_user_status_failing_keeps_the_reading_and_the_previous_plan(world, clock):
    world.server()
    usage_panels.antigravity(True)
    first = refresh()
    assert first["plan"] == PLAN and first["label"] == EMAIL
    clock.t += ag.MIN_INTERVAL_SECONDS + 1
    world.answers[ag.QUOTA_METHOD] = quota(gw=0.0)
    world.answers[ag.STATUS_METHOD] = ag._Failure("answered HTTP 500", status=500)
    ag.lookup()
    got = refresh()
    assert got["state"] == "ok" and got["stale"] is False
    assert window(got)["percent"] == 100.0, "the new numbers are used"
    assert (got["plan"], got["account"], got["label"]) == (
        first["plan"], first["account"], first["label"])


def test_get_user_status_failing_the_first_time_gives_null_plan_and_account(world):
    world.server()
    world.answers[ag.STATUS_METHOD] = ag._Failure("Antigravity's local service is not answering")
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "ok" and window(got)["percent"] == 15.07
    assert got["plan"] is None and got["account"] is None and got["label"] is None


# --- cache, interval, back-off, stale ----------------------------------------------------------

def test_the_first_lookup_is_pending_and_queues_one_refresh(world, clock, monkeypatch):
    world.server()
    spawned = []
    monkeypatch.setattr(ag, "_ensure_worker", lambda: spawned.append(1))
    assert ag.lookup()["state"] == "pending"
    assert ag.lookup()["state"] == "pending", "a second ask queues nothing more"
    assert ag._queue.qsize() == 1 and spawned == [1]
    assert world.touched == []


def test_a_fresh_reading_is_served_from_memory_until_the_interval_passes(world, clock):
    world.server()
    ag.lookup()
    work()
    world.touched.clear()
    for _ in range(10):
        assert ag.lookup()["state"] == "ok"
    clock.t += ag.MIN_INTERVAL_SECONDS - 1
    assert ag.lookup()["state"] == "ok"
    assert ag._queue.qsize() == 0 and world.touched == []
    clock.t += 2
    served = ag.lookup()
    assert served["state"] == "ok" and served["stale"] is False
    assert ag._queue.qsize() == 1, "due: queued, and the cached reading is still served"


def test_an_old_reading_is_flagged_stale_while_the_refresh_runs(world, clock):
    world.server()
    ag.lookup()
    work()
    clock.t += ag.STALE_AFTER_SECONDS + 1
    served = ag.lookup()
    assert served["state"] == "ok" and served["stale"] is True
    assert window(served)["percent"] == 15.07


def test_the_back_off_doubles_to_a_ceiling_and_success_clears_it(world, clock):
    world.server()
    world.answers[ag.QUOTA_METHOD] = ag._Failure("answered HTTP 500", status=500)
    steps = []
    for _ in range(7):
        ag.process()
        steps.append(ag._next_at - clock.t)
        clock.t = ag._next_at
    assert steps == [30.0, 60.0, 120.0, 240.0, 300.0, 300.0, 300.0]
    world.answers[ag.QUOTA_METHOD] = quota()
    work()
    assert ag._step == 0.0 and ag._next_at - clock.t == ag.MIN_INTERVAL_SECONDS


def test_nothing_is_queued_during_the_back_off(world, clock):
    world.server()
    world.answers[ag.QUOTA_METHOD] = ag._Failure("answered HTTP 500", status=500)
    ag.lookup()
    work()
    while ag._queue.qsize():
        ag._queue.get_nowait()
    clock.t += ag.BACKOFF_FIRST_SECONDS - 1
    assert ag.lookup()["state"] == "unreadable"
    assert ag._queue.qsize() == 0
    clock.t += 2
    ag.lookup()
    assert ag._queue.qsize() == 1


def test_the_last_good_reading_is_kept_and_flagged_stale_after_a_failure(world, clock):
    world.server()
    ag.lookup()
    work()
    good = ag.lookup()
    clock.t += ag.MIN_INTERVAL_SECONDS + 1
    world.answers[ag.QUOTA_METHOD] = ag._Failure("answered HTTP 500", status=500)
    ag.lookup()
    work()
    kept = ag.lookup()
    assert kept["state"] == "unreadable" and kept["stale"] is True
    assert kept["error"] == "answered HTTP 500"
    assert kept["models"] == good["models"] and kept["label"] == EMAIL
    clock.t += ag.STALE_KEEP_SECONDS + 1
    gone = ag.lookup()
    assert gone["state"] == "unreadable" and gone["stale"] is False
    assert gone["models"]["weekly"] is None
    assert gone["label"] is None


def test_not_running_after_a_good_reading_keeps_it_stale_too(world, clock):
    world.server()
    ag.lookup()
    work()
    clock.t += ag.MIN_INTERVAL_SECONDS + 1
    world.procs.clear()
    ag.lookup()
    work()
    kept = ag.lookup()
    assert kept["state"] == "not_running" and kept["stale"] is True
    assert kept["error"] == "Antigravity is not running"
    assert kept["models"]["weekly"]["percent"] == 15.07


def test_signed_out_after_a_good_reading_drops_the_cached_numbers_and_label(world, clock):
    world.server()
    ag.lookup()
    work()
    assert ag.lookup()["state"] == "ok"
    clock.t += ag.MIN_INTERVAL_SECONDS + 1
    world.answers[ag.QUOTA_METHOD] = {"response": {}}
    world.answers[ag.STATUS_METHOD] = {"userStatus": {}}
    ag.lookup()
    work()
    out = ag.lookup()
    assert out["state"] == "signed_out" and out["stale"] is False
    assert out["models"] == {"session": None, "weekly": None}
    assert out["other"] == {"session": None, "weekly": None}
    assert out["plan"] is None and out["account"] is None and out["label"] is None
    # A subsequent not_running must not resurrect the signed-out account's numbers.
    clock.t += ag.BACKOFF_FIRST_SECONDS + 1
    world.procs.clear()
    ag.lookup()
    work()
    gone = ag.lookup()
    assert gone["state"] == "not_running" and gone["stale"] is False
    assert gone["models"] == {"session": None, "weekly": None} and gone["label"] is None


def test_not_installed_after_a_good_reading_drops_the_cached_numbers_and_label(world, clock):
    world.server()
    ag.lookup()
    work()
    assert ag.lookup()["state"] == "ok"
    clock.t += ag.MIN_INTERVAL_SECONDS + 1
    world.installed = False
    ag.lookup()
    work()
    gone = ag.lookup()
    assert gone["state"] == "not_installed" and gone["stale"] is False
    assert gone["models"] == {"session": None, "weekly": None} and gone["label"] is None


def test_the_cache_is_a_copy_so_a_caller_cannot_change_it(world):
    world.server()
    ag.lookup()
    work()
    first = ag.lookup()
    first["models"]["weekly"]["percent"] = -1
    first["label"] = "changed"
    again = ag.lookup()
    assert again["models"]["weekly"]["percent"] == 15.07 and again["label"] == EMAIL


# --- the worker ------------------------------------------------------------------------------

def test_lookup_never_waits_for_a_blocked_fetch_and_one_worker_serves_all(world, monkeypatch):
    world.server()
    monkeypatch.setattr(ag, "_ensure_worker", _REAL_ENSURE_WORKER)
    started, release = threading.Event(), threading.Event()

    def blocked(port, method, token):
        started.set()
        release.wait(10)

    world.on_post = blocked
    t0 = time.monotonic()
    try:
        assert ag.lookup()["state"] == "pending"
        assert started.wait(5), "the worker thread took the refresh"
        for _ in range(5):
            assert ag.lookup()["state"] == "pending"
        # A lookup that ran the fetch inline would sit in release.wait(10) above.
        assert time.monotonic() - t0 < 5.0
        workers = [t for t in threading.enumerate() if t.name == "usage-antigravity"]
        assert len(workers) == 1
        assert ag._queue.qsize() == 0, "the one refresh is in flight, none is queued behind it"
        release.set()
        wait_until(lambda: ag.lookup()["state"] == "ok", "the blocked refresh finished")
        assert len([t for t in threading.enumerate() if t.name == "usage-antigravity"]) == 1
    finally:
        release.set()
        ag._queue.put(None)
        if ag._worker is not None:
            ag._worker.join(5)


def test_a_worker_is_restarted_if_it_died(world, monkeypatch):
    monkeypatch.setattr(ag, "_worker", None)
    _REAL_ENSURE_WORKER()
    first = ag._worker
    _REAL_ENSURE_WORKER()
    assert ag._worker is first, "an alive worker is reused"
    ag._queue.put(None)
    first.join(5)
    assert not first.is_alive()
    _REAL_ENSURE_WORKER()
    second = ag._worker
    assert second is not first and second.is_alive()
    ag._queue.put(None)
    second.join(5)


def test_an_unexpected_exception_in_a_refresh_becomes_unreadable(world, caplog):
    world.server()
    world.answers[ag.QUOTA_METHOD] = ZeroDivisionError("secret detail")
    usage_panels.antigravity(True)
    with caplog.at_level(logging.DEBUG):
        got = refresh()
    assert got["state"] == "unreadable" and got["error"] == "unexpected failure"
    assert "secret detail" not in caplog.text and "ZeroDivisionError" in caplog.text
    assert ag._queued is False, "the next lookup can queue again"


# --- the handler, through the real ws_rpc path -------------------------------------------------

@pytest.fixture
def server(monkeypatch, tmp_path):
    monkeypatch.setenv("BROWSERPLUG_STATE_DIR", str(tmp_path))
    usage_panels._reset()
    yield BrowserPlugServer(host="localhost", port=8772, start_mcp=False)
    usage_panels._reset()


def ask(server, **payload):
    """The extension's `server.get_antigravity_usage` request, through handle_message."""
    sent = []

    async def send(message, browser=None):
        sent.append(message)

    server.ws_rpc._h = dataclasses.replace(server.ws_rpc._h, send=send)
    message = {"id": "m1", "type": "request", "action": "server.get_antigravity_usage",
               "data": payload}
    asyncio.run(server.ws_rpc.handle_message(json.dumps(message)))
    assert len(sent) == 1
    assert sent[0]["id"] == "m1" and sent[0]["type"] == "response"
    assert sent[0]["action"] == "server.get_antigravity_usage"
    return sent[0]["data"]


def test_the_handler_answers_through_ws_rpc_and_needs_read_true(server, world):
    token = world.server()
    assert ask(server)["state"] == "not_selected"
    assert ask(server, read=False)["state"] == "not_selected"
    assert ask(server, read="true")["state"] == "not_selected"
    assert world.touched == []
    assert ask(server, read=True)["state"] == "pending", "the first answer never waits"
    work()
    got = ask(server, read=True)
    assert got["state"] == "ok" and got["label"] == EMAIL
    assert got["models"]["weekly"]["percent"] == 15.07
    assert token not in json.dumps(got)


def test_a_non_object_payload_is_a_denial(server, world):
    world.server()
    sent = []

    async def send(message, browser=None):
        sent.append(message)

    server.ws_rpc._h = dataclasses.replace(server.ws_rpc._h, send=send)
    for data in (None, [True], "read", 1):
        message = {"id": "m2", "type": "request", "action": "server.get_antigravity_usage",
                   "data": data}
        asyncio.run(server.ws_rpc.handle_message(json.dumps(message)))
    assert [m["data"]["state"] for m in sent] == ["not_selected"] * 4
    assert world.touched == []


def test_the_handler_does_not_build_a_connection_report(server, world):
    world.server()

    def boom(**kw):
        raise AssertionError("the connection report must not run for this request")

    server.ws_rpc._h = dataclasses.replace(server.ws_rpc._h, connections_info=boom)
    assert ask(server, read=True)["state"] == "pending"


def test_other_callers_never_touch_antigravity_even_after_a_consenting_request(server, world):
    world.server()
    ask(server, read=True)
    work()
    assert ask(server, read=True)["state"] == "ok"
    world.touched.clear()
    ag.lookup()  # drain nothing: the reading is fresh, so no refresh is queued
    assert world.touched == []

    server.get_health_info()
    server.get_connections_info()  # what server_info calls
    sent = []

    async def send(message, browser=None):
        sent.append(message)

    server.ws_rpc._h = dataclasses.replace(server.ws_rpc._h, send=send)
    asyncio.run(server.ws_rpc._action_get_connections({"data": {"kilo_details": True}},
                                                      None, "m3"))
    assert sent, "the connection poll answered"
    assert world.touched == [] and ag._queue.qsize() == 0


def _run_the_other_callers(server):
    """Every other caller that builds a report, the way the product does."""
    server.get_health_info()
    server.get_connections_info()  # what server_info calls
    sent = []

    async def send(message, browser=None):
        sent.append(message)

    server.ws_rpc._h = dataclasses.replace(server.ws_rpc._h, send=send)
    asyncio.run(server.ws_rpc._action_get_connections({"data": {"kilo_details": True}},
                                                      None, "m3"))
    assert sent, "the connection poll answered"


def _antigravity_state():
    return (ag._epoch, ag._result, ag._good, ag._queue.qsize(), ag._queued, ag._asked_at,
            ag._next_at, ag._step)


def test_other_callers_leave_antigravity_exactly_as_it_was_cold_and_with_an_aged_reading(
        server, world, clock):
    """A consenting lookup from the connection poll (every 2 s) would queue work and break the
    per-request consent rule; a denial from it would wipe the cache. Both are visible here only
    when the cache is cold or the reading is old enough to be due: a fresh one hides them."""
    world.server()
    before = _antigravity_state()
    _run_the_other_callers(server)
    assert _antigravity_state() == before and world.touched == [], "cold cache"

    ask(server, read=True)
    work()
    assert ask(server, read=True)["state"] == "ok"
    clock.t += ag.MIN_INTERVAL_SECONDS + 5      # due: a stray consenting lookup would queue
    world.touched.clear()
    before = _antigravity_state()
    _run_the_other_callers(server)
    assert _antigravity_state() == before and world.touched == [], "aged reading"
    assert ag._queue.qsize() == 0


# --- review round 3: each test below failed before its fix ------------------------------------

REAL_OWNS_PORT = ag._owns_port


class Peer:
    """A raw-socket peer on 127.0.0.1 that misbehaves the way `behaviour(conn, stop)` says."""

    def __init__(self, behaviour):
        self.stop = threading.Event()
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(5)
        self.sock.settimeout(0.2)
        self.port = self.sock.getsockname()[1]
        self.behaviour = behaviour
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        while not self.stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except OSError:
                continue
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def _serve(self, conn):
        try:
            conn.settimeout(2)
            data = b""
            while b"\r\n\r\n" not in data:
                data += conn.recv(4096)
            self.behaviour(conn, self.stop)
        except OSError:
            pass
        finally:
            with contextlib.suppress(OSError):
                conn.close()

    def close(self):
        self.stop.set()
        self.thread.join(2)
        self.sock.close()


def _dribble(prefix, fill):
    def behave(conn, stop):
        if prefix:
            conn.sendall(prefix)
        for _ in range(100):
            if stop.is_set():
                return
            conn.sendall(fill)
            time.sleep(0.15)
    return behave


@pytest.mark.parametrize("name,behaviour", [
    ("status line", _dribble(b"", b"H")),
    ("header line", _dribble(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Pad: ", b"a")),
    ("chunk-size line", _dribble(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                 b"Transfer-Encoding: chunked\r\n\r\n", b"0")),
])
def test_a_peer_that_dribbles_before_the_body_hits_the_total_deadline(monkeypatch, name, behaviour):
    """http.client's timeout restarts with every byte and has no total limit before the body:
    only the watchdog ends these."""
    monkeypatch.setattr(ag, "TIMEOUT_SECONDS", 0.5)
    peer = Peer(behaviour)
    try:
        t0 = time.monotonic()
        with pytest.raises(ag._Failure) as caught:
            ag._post(peer.port, ag.QUOTA_METHOD, "t0ken")
        elapsed = time.monotonic() - t0
    finally:
        peer.close()
    assert caught.value.error == "Antigravity's local service is not answering", name
    assert elapsed < 3.0, f"{name}: still stuck after {elapsed:.1f} s"


def test_the_watchdog_does_not_fire_on_a_normal_answer_and_leaves_no_timer(monkeypatch):
    before = threading.active_count()
    with serve(lambda h: reply(h, body=b'{"ok": true}')) as srv:
        assert post(srv) == {"ok": True}
    time.sleep(0.1)
    assert threading.active_count() <= before + 1, "the timer is cancelled with the call"


@pytest.mark.parametrize("name", ["language_server", "language_server.exe", "language_server_linux_x64",
                                  "language_server_macos_arm", "language_server_windows_x64.exe"])
def test_the_real_server_names_are_accepted(name):
    assert ag._is_language_server(name)


@pytest.mark.parametrize("name", [None, "", "my_language_server_helper.exe", "notlanguage_server",
                                  "language_server_helper.exe.bak", "xlanguage_server.exe",
                                  "language_servers.exe", "language_server.exe.exe",
                                  "language_server_a_b_c_d.exe", "language-server.exe"])
def test_lookalike_process_names_are_refused(name):
    assert not ag._is_language_server(name)


def test_a_lookalike_process_name_gets_no_token(world):
    world.server(proc="my_language_server_helper.exe")
    usage_panels.antigravity(True)
    assert refresh()["state"] == "not_running"
    assert world.posts == []


def test_a_pid_that_does_not_listen_on_the_files_port_gets_no_token(world):
    """A reused pid (a language-server-named program) whose port is somebody else's."""
    world.server(listens=False)
    usage_panels.antigravity(True)
    assert refresh()["state"] == "not_running"
    assert world.posts == []
    world.listening.add((500, 59186))
    ag._reset()
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok", "positive control: the same file once the pid listens there"


def _listener_process():
    """A python process that listens on a loopback port: (Popen, its REAL pid, the port). The
    Popen's own pid can be a launcher stub that owns no socket, hence the second pid."""
    code = ("import os, socket, sys, time\n"
            "s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(5)\n"
            "print(os.getpid(), s.getsockname()[1], flush=True); time.sleep(60)\n")
    proc = subprocess.Popen([sys.executable, "-I", "-c", code], stdout=subprocess.PIPE, text=True)
    pid, port = proc.stdout.readline().split()
    return proc, int(pid), int(port)


def test_the_real_port_ownership_check_tells_the_owner_from_a_bystander(monkeypatch):
    other = socket.socket()
    other.bind(("127.0.0.1", 0))
    other.listen(5)
    other_port = other.getsockname()[1]
    proc, pid, port = _listener_process()
    try:
        assert REAL_OWNS_PORT(pid, port) is True
        assert REAL_OWNS_PORT(pid, other_port) is False, "listened on by this test, not by it"
        assert REAL_OWNS_PORT(os.getpid(), other_port) is True
        assert REAL_OWNS_PORT(2 ** 22 + 7, port) is False, "no such process"
    finally:
        proc.kill()
        proc.wait(10)
        proc.stdout.close()
        other.close()


def test_a_live_lookalike_pid_with_somebody_elses_port_is_never_sent_the_token(monkeypatch):
    """The discovery file names a real running process (named like the server) but a port that
    another program owns: that program must not receive the CSRF token."""
    received = []

    def listen(h):
        received.append(dict(h.headers))
        reply(h)

    with serve(listen) as bystander:
        proc, pid, own_port = _listener_process()
        try:
            world = World(monkeypatch, fake_post=False)
            monkeypatch.setattr(ag, "_owns_port", REAL_OWNS_PORT)
            monkeypatch.setattr(ag, "_process_name", lambda pid: "language_server.exe")
            token = world.server(pid=pid, port=bystander.server_address[1], proc=None)
            assert ag._find_server() is None
            assert received == [] and token
            # Positive control: the same pid with the port it really listens on is found.
            world.files.clear()
            world.server(pid=pid, port=own_port, proc=None)
            assert ag._find_server()[0] == own_port
        finally:
            proc.kill()
            proc.wait(10)
            proc.stdout.close()


# hostile input: one odd thing loses that thing, not the reading

def test_a_hostile_discovery_file_does_not_hide_an_older_live_one(world):
    world.server("hub_good.json", mtime=10.0, pid=77, port=3333)
    world.files["/home/.gemini/antigravity/daemon/hub_deep.json"] = (999.0, "[" * 60000)
    world.files["/home/.gemini/antigravity/daemon/hub_nested.json"] = (
        998.0, '{"a":' * 8000 + "1" + "}" * 8000)
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"
    assert {p for p, _m, _t in world.posts} == {3333}


def test_a_discovery_file_that_raises_anything_is_skipped(world, monkeypatch):
    world.server("hub_good.json", mtime=10.0, pid=77, port=3333)
    world.files["/home/.gemini/antigravity/daemon/hub_odd.json"] = (999.0, "{}")
    real_read = world._read

    def read(path):
        if path.endswith("hub_odd.json"):
            raise RuntimeError("anything at all")
        return real_read(path)

    monkeypatch.setattr(ag, "_read_text", read)
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"


def test_a_hostile_status_answer_costs_the_plan_not_the_reading(world):
    world.server()
    world.answers[ag.STATUS_METHOD] = RecursionError("deep")
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "ok" and got["plan"] is None and got["label"] is None
    assert got["models"]["weekly"]["percent"] == 15.07


def test_a_status_body_that_breaks_the_whitelist_costs_the_plan_not_the_reading(world, monkeypatch):
    world.server()

    def boom(status):
        raise OverflowError("hostile")

    monkeypatch.setattr(ag, "_whitelist_user", boom)
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "ok" and got["plan"] is None


def test_a_real_200_kilobyte_nested_status_body_does_not_break_the_post():
    with serve(lambda h: reply(h, body=b"[" * 200_000)) as srv:
        assert failure(srv).error == "answer was not JSON"


def test_an_enormous_fraction_makes_one_bucket_unknown_not_the_whole_reading(world):
    world.server()
    world.answers[ag.QUOTA_METHOD] = quota(g5=10 ** 400)
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "ok"
    assert got["models"]["session"] is None, "unknown, not 0 or 100"
    assert got["models"]["weekly"]["percent"] == 15.07


@pytest.mark.parametrize("stamp", ["0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00",
                                   "0000-12-31T00:00:00Z", "10000-01-01T00:00:00Z"])
def test_a_reset_time_outside_the_calendar_is_null_not_a_lost_reading(world, stamp):
    world.server()
    answer = quota()
    answer["response"]["groups"][0]["buckets"][1]["resetTime"] = stamp
    world.answers[ag.QUOTA_METHOD] = answer
    usage_panels.antigravity(True)
    got = refresh()
    assert got["state"] == "ok"
    assert got["models"]["session"]["resets_at"] is None
    assert got["models"]["session"]["percent"] == 0.0


# the answer reflects the refresh it triggers

def _poll(read=True):
    return asyncio.run(usage_panels.antigravity_async(read))


@pytest.fixture
def real_worker(monkeypatch):
    monkeypatch.setattr(ag, "_ensure_worker", _REAL_ENSURE_WORKER)
    yield
    ag._queue.put(None)
    if ag._worker is not None:
        ag._worker.join(5)


def test_polling_at_the_default_five_minute_cadence_never_serves_a_stale_old_reading(
        world, clock, real_worker):
    world.server()
    used = []
    for n in range(5):
        world.answers[ag.QUOTA_METHOD] = quota(gw=1.0 - 0.1 * (n + 1))
        got = _poll()
        assert got["state"] == "ok", f"poll {n}"
        assert got["stale"] is False, f"poll {n} was flagged stale"
        used.append(got["models"]["weekly"]["percent"])
        clock.t += 300.0
    assert used == [10.0, 20.0, 30.0, 40.0, 50.0], "each answer is the reading of ITS poll"


def test_antigravity_started_between_polls_shows_at_the_next_poll(world, clock, real_worker):
    world.server()
    assert _poll()["state"] == "ok"
    clock.t += 300.0
    saved = dict(world.procs)
    world.procs.clear()
    stopped = _poll()
    assert stopped["state"] == "not_running" and stopped["stale"] is True
    assert stopped["models"]["weekly"] is not None, "stopped: the last numbers, flagged stale"
    clock.t += 300.0
    world.procs.update(saved)
    got = _poll()
    assert got["state"] == "ok" and got["stale"] is False and got["error"] is None


def test_a_state_change_is_not_one_poll_late(world, clock, real_worker):
    world.server(proc=None)
    assert _poll()["state"] == "not_running"
    clock.t += 300.0
    world.procs[500] = "language_server.exe"
    world.listening.add((500, 59186))
    assert _poll()["state"] == "ok", "started between polls: this poll already sees it"


def test_the_wait_is_bounded_and_the_loop_keeps_running(world, clock, real_worker, monkeypatch):
    world.server()
    monkeypatch.setattr(ag, "REFRESH_WAIT_SECONDS", 0.4)
    release = threading.Event()
    world.on_post = lambda *a: release.wait(10)

    async def scenario():
        lag, stop = [], False

        async def ticker():
            loop = asyncio.get_running_loop()
            while not stop:
                t = loop.time()
                await asyncio.sleep(0.02)
                lag.append(loop.time() - t - 0.02)

        task = asyncio.create_task(ticker())
        t0 = time.monotonic()
        answer = await usage_panels.antigravity_async(True)
        took = time.monotonic() - t0
        stop = True
        await task
        return answer, took, max(lag)

    try:
        answer, took, worst = asyncio.run(scenario())
    finally:
        release.set()
    assert answer["state"] == "pending", "the refresh did not finish in time: said so, did not hang"
    assert 0.3 < took < 2.0
    assert worst < 0.25, "the event loop was not blocked while waiting"


def test_a_fresh_reading_is_answered_without_waiting_or_queueing(world, clock, real_worker):
    world.server()
    assert _poll()["state"] == "ok"
    world.touched.clear()
    clock.t += ag.MIN_INTERVAL_SECONDS - 5
    t0 = time.monotonic()
    assert _poll()["state"] == "ok"
    assert time.monotonic() - t0 < 0.3 and world.touched == []


def test_nothing_is_awaited_when_no_worker_is_running(world, clock):
    world.server()
    t0 = time.monotonic()
    assert _poll()["state"] == "pending"
    assert time.monotonic() - t0 < 0.3


# consent and cadence

def test_withdrawing_consent_does_not_reset_the_refresh_rate_limit(world, clock):
    world.server()
    world.answers[ag.QUOTA_METHOD] = ag._Failure("answered HTTP 500", status=500)
    usage_panels.antigravity(True)
    work()
    assert len([1 for _p, m, _t in world.posts if m == ag.QUOTA_METHOD]) == 1
    for _ in range(6):
        assert usage_panels.antigravity(False)["state"] == "not_selected"
        usage_panels.antigravity(True)
        assert ag._queue.qsize() == 0, "still inside the failure back-off"
    assert len([1 for _p, m, _t in world.posts if m == ag.QUOTA_METHOD]) == 1
    assert ag._step == ag.BACKOFF_FIRST_SECONDS


def test_a_refresh_queued_before_a_denial_does_not_touch_the_machine(world):
    world.server()
    usage_panels.antigravity(True)
    assert ag._queue.qsize() == 1
    usage_panels.antigravity(False)
    world.touched.clear()
    ag.process(ag._queue.get_nowait())          # what the worker does with the queued item
    assert world.touched == [] and world.posts == []
    assert ag._result is None and ag._good is None and ag._queued is False
    assert usage_panels.antigravity(True)["state"] == "pending"


def test_an_unrequested_reading_is_forgotten_after_the_idle_time(world, clock):
    world.server()
    usage_panels.antigravity(True)
    work()
    assert usage_panels.antigravity(True)["label"] == EMAIL
    clock.t += ag.IDLE_FORGET_SECONDS - 1
    ag._forget_if_idle()
    assert ag._result is not None, "not yet"
    clock.t += 2
    ag._forget_if_idle()
    assert ag._result is None and ag._good is None, "nobody asked: the e-mail label is gone"


def test_the_next_lookup_after_the_idle_time_never_serves_the_old_reading(world, clock):
    world.server()
    usage_panels.antigravity(True)
    work()
    clock.t += ag.IDLE_FORGET_SECONDS + 1
    again = usage_panels.antigravity(True)
    assert again["state"] == "pending" and again["label"] is None


def test_the_worker_drops_an_idle_cache_when_its_queue_stays_empty(monkeypatch):
    calls = []

    class Quiet:
        def __init__(self):
            self.n = 0

        def get(self, timeout=None):
            self.n += 1
            if self.n == 1:
                raise queue.Empty
            return None

        def get_nowait(self):
            raise queue.Empty

    monkeypatch.setattr(ag, "_queue", Quiet())
    monkeypatch.setattr(ag, "_forget_if_idle", lambda: calls.append(1))
    ag._work()
    assert calls == [1]


def test_a_worker_that_failed_to_start_is_started_by_the_next_lookup(world, monkeypatch):
    world.server()
    monkeypatch.setattr(ag, "_ensure_worker", _REAL_ENSURE_WORKER)
    real_start = threading.Thread.start
    failures = []

    def start(self):
        if self.name == "usage-antigravity" and not failures:
            failures.append(1)
            raise RuntimeError("can't start new thread")
        return real_start(self)

    monkeypatch.setattr(threading.Thread, "start", start)
    try:
        with pytest.raises(RuntimeError):
            ag.lookup()
        assert usage_panels.antigravity(True)["state"] == "pending"
        wait_until(lambda: ag.lookup()["state"] == "ok", "the second lookup started the worker")
        assert failures == [1]
    finally:
        ag._queue.put(None)
        if ag._worker is not None:
            ag._worker.join(5)


# discovery: many dead files

def test_many_dead_files_newer_than_the_live_one_do_not_hide_it(world):
    world.server("hub_live.json", mtime=1.0, pid=900, port=4444)
    for n in range(150):
        world.server(f"ls_{n:03d}.json", mtime=100.0 + n, pid=1000 + n, port=5000 + n, proc=None)
    usage_panels.antigravity(True)
    assert refresh()["state"] == "ok"
    assert {p for p, _m, _t in world.posts} == {4444}


def test_the_discovery_folder_listing_is_not_capped_to_a_few_files(tmp_path, monkeypatch):
    for n in range(80):
        (tmp_path / f"ls_{n}.json").write_text("{}")
        os.utime(tmp_path / f"ls_{n}.json", (n, n))
    monkeypatch.setattr(ag, "_discovery_dir", lambda: str(tmp_path))
    assert len(ag._list_discovery()) == 80
    monkeypatch.setattr(ag, "MAX_LISTED", 10)
    assert len(ag._list_discovery()) == 10, "only the scan is bounded"


# content type

@pytest.mark.parametrize("ctype", ["text/html", "text/plain", None, "application/jsonx",
                                   "application/json-seq", "text/json"])
def test_a_200_with_valid_json_but_the_wrong_content_type_is_refused(ctype):
    with serve(lambda h: reply(h, ctype=ctype, body=b'{"response": {"groups": []}}')) as srv:
        assert failure(srv).error == "answer was not JSON"


# --- structure ----------------------------------------------------------------------------------

def _importers():
    found = set()
    for top in ("server", "launcher", "shared-py", "scripts"):
        for path in (REPO / top).rglob("*.py"):
            if "__pycache__" in path.parts or path.name == "antigravity_data.py":
                continue
            try:
                tree = ast.parse(path.read_text(encoding="utf-8"))
            except (SyntaxError, UnicodeDecodeError):
                continue
            for node in ast.walk(tree):
                names = []
                if isinstance(node, ast.Import):
                    names = [a.name for a in node.names]
                elif isinstance(node, ast.ImportFrom):
                    base = node.module or ""
                    names = [base] + [f"{base}.{a.name}" for a in node.names]
                if any(n.split(".")[-1] == "antigravity_data" for n in names):
                    found.add(path.relative_to(REPO).as_posix())
    return found


def test_only_usage_panels_imports_antigravity_data():
    assert _importers() == {"server/usage_panels/usage_panels.py"}, (
        "the Antigravity reading sits behind usage_panels, like the other detectors")


def test_importing_the_module_starts_nothing():
    code = ("import sys, threading; sys.path[:0] = [sys.argv[1], sys.argv[2]]; "
            "import server.usage_panels.antigravity_data as m; "
            "assert threading.active_count() == 1 and m._worker is None; "
            "assert 'psutil' not in sys.modules")
    done = subprocess.run([sys.executable, "-I", "-c", code, str(REPO), str(REPO / "shared-py")],
                          capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr

"""Safari (engine "webkit") on the server side: who it is, what it cannot do, what it says.

Safari is the third engine. A Safari hello says `engine: "webkit"`, its WebSocket is owned by
the WebKit networking service (shared by every Safari profile, not Safari), it has no proxy
API, and until the user allows every website its tab calls fail with SITE_ACCESS_PENDING or
SITE_ACCESS_DENIED. Everything here runs without a browser, a Mac or a real psutil: the
process table is faked, and the registry, the tools and the reports are the real ones.

  1. webkit_identity itself (pure rules and texts);
  2. naming: family, engine, edition, display name, roster line, never Firefox or Chromium;
  3. the process behind the socket: recognised, never branded, never a pid, never a merge;
  4. the hello: siteAccess, fileAccess false, proxy_supported false;
  5. proxy: refused with a Safari-specific text, Safari is never a proxy holder;
  6. SITE_ACCESS_PENDING / SITE_ACCESS_DENIED: what the agent is told;
  7. capability lines that must not give Firefox or Chrome advice to Safari;
  8. the gecko and blink behaviour these hooks sit beside stays as it was.
"""

import asyncio
from datetime import datetime
from unittest.mock import patch

import psutil
import pytest

import test_imports  # noqa: F401
from server.browsers import browser_identity as bi
from server.browsers import default_browser, mac_bundle, webkit_identity as wk
from server.browsers.browser_identity import ExtBrowser
from server.reporting import client_identity, reports
from server.tools import tool_outcome
from server.tools.browsers import browser_line, tool_description
from server.tools.eval_hints import isolated_world_blindspot_note
from server.tools.mcp_tools import BrowserPlugTools
from test_browser_brand import MockRoutingServer, _browser, _fn, _resp
from test_browser_registry import FakeWS, connect, disconnect, hello, server  # noqa: F401

SAFARI_UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
             "(KHTML, like Gecko) Version/27.0.1 Safari/605.1.15")
SAFARI_INFO = {"engine": "webkit", "name": "Safari", "version": "27.0.1",
               "vendor": "Apple Computer, Inc.", "userAgent": SAFARI_UA}
SAFARI_PLATFORM = {"os": "mac", "arch": "arm"}
NETWORKING_EXE = ("/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/"
                  "com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking")
FIX = 'Settings ▸ Extensions ▸ BrowserPlug ▸ "Always Allow on Every Website"'


def safari_hello(instance_id, **fields):
    """The hello a Safari extension sends (safari-port.md, measured on Safari 27.0.1)."""
    out = {"instance_id": instance_id, "version": "1.9.0", "browserInfo": dict(SAFARI_INFO),
           "platform": dict(SAFARI_PLATFORM), "siteAccess": "all", "fileAccess": False,
           "proxyAccess": {"has_proxy_permission": False, "proxy_supported": False}}
    out.update(fields)
    return out


def safari(slot=1, site_access="all", **overrides):
    """A real ExtBrowser holding what a Safari hello would have put on it."""
    b = ExtBrowser(ws=object(), instance_id=f"safari-{slot}", slot=slot)
    b.engine = "webkit"
    b.browser_info = dict(SAFARI_INFO)
    b.platform = dict(SAFARI_PLATFORM)
    b.version = "1.9.0"
    b.site_access = site_access
    b.proxy_access = {"has_proxy_permission": False, "proxy_supported": False}
    for key, value in overrides.items():
        setattr(b, key, value)
    return b


# =============================================================================
# 1. webkit_identity: the pure rules and texts
# =============================================================================

def test_engine_and_claim_recognition():
    assert wk.is_webkit_engine("webkit") and wk.is_webkit_engine(" WebKit ")
    for other in (None, "", "gecko", "blink", 7):
        assert not wk.is_webkit_engine(other)
    assert wk.is_webkit_browser_info(SAFARI_INFO)
    assert not wk.is_webkit_browser_info({"name": "Safari"})      # a name alone is a claim
    assert not wk.is_webkit_browser_info(None)


def test_claimed_names_are_safari_and_keep_a_longer_edition_name():
    assert wk.claimed_names(SAFARI_INFO) == ("Safari", "Safari")
    assert wk.claimed_names({"engine": "webkit"}) == ("Safari", "Safari")
    assert wk.claimed_names({"engine": "webkit", "name": "Safari Technology Preview"}) \
        == ("Safari", "Safari Technology Preview")
    # A name that is not Safari's does not rename the family.
    assert wk.claimed_names({"engine": "webkit", "name": "Firefox"}) == ("Safari", "Safari")
    assert wk.claimed_names({"engine": "blink", "name": "Safari"}) == (None, None)


@pytest.mark.parametrize("exe, name, expected", [
    (NETWORKING_EXE, "com.apple.WebKit.Networking", True),
    (NETWORKING_EXE, None, True),
    (NETWORKING_EXE.replace("/", "\\"), None, True),
    ("/Applications/Safari Technology Preview.app/Contents/Frameworks/WebKit.framework/"
     "Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/"
     "com.apple.WebKit.Networking", None, True),
    (None, "com.apple.WebKit.Networking", True),
    ("/Applications/Safari.app/Contents/MacOS/Safari", "Safari", False),
    ("/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/"
     "Versions/1/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper",
     "Google Chrome Helper", False),
    ("/usr/bin/python3", "python3", False),
    (None, None, False),
])
def test_the_webkit_networking_service_is_recognised_by_its_xpc_name(exe, name, expected):
    assert wk.is_networking_service(exe, name) is expected


def test_site_access_values_are_whitelisted():
    assert [wk.clean_site_access(v) for v in ("all", "partial", "none", " ALL ")] \
        == ["all", "partial", "none", "all"]
    for junk in (None, "", "some", True, 3, ["all"], {"all": 1}):
        assert wk.clean_site_access(junk) is None


def test_site_access_line_only_speaks_when_access_is_incomplete():
    assert wk.site_access_line("all") == ""
    assert wk.site_access_line(None) == ""
    assert wk.site_access_line("junk") == ""
    for access in ("partial", "none"):
        line = wk.site_access_line(access)
        assert "\n" not in line, "one line"
        assert line.startswith(f"site_access: {access}.")
        assert "SITE_ACCESS_PENDING" in line and "SITE_ACCESS_DENIED" in line
        assert FIX in line


@pytest.mark.parametrize("code", ["SITE_ACCESS_PENDING", "SITE_ACCESS_DENIED"])
def test_site_access_text_states_the_rule_the_fix_and_that_nothing_was_retried(code):
    text = wk.site_access_error(code)
    assert code in text
    assert FIX in text
    assert "Only the user can fix this, you cannot." in text
    assert "did not retry" in text and "repeat the call" in text


def test_site_access_pending_and_denied_say_different_things():
    pending, denied = (wk.site_access_error("SITE_ACCESS_PENDING"),
                       wk.site_access_error("SITE_ACCESS_DENIED"))
    assert "within 3 seconds" in pending and "prompt" in pending
    assert "refused" in denied and "denied it" in denied
    assert "within 3 seconds" not in denied
    # The prompt that may be on screen right now is answerable at once; Settings stays.
    assert ('If a Safari permission prompt for BrowserPlug is showing, the user can answer '
            'it with "Always Allow" and tick "Remember for other websites"; otherwise in Safari,'
            ) in pending
    assert FIX in pending
    # A per-site Deny outlives "Always Allow on Every Website": the second place is named.
    assert "Safari ▸ Settings ▸ Websites ▸ BrowserPlug" in denied
    assert "stays in force even after" in denied
    assert FIX in denied
    assert "Websites ▸ BrowserPlug" not in pending


def test_the_extensions_own_message_is_kept_only_for_what_it_adds():
    assert wk.site_access_error("SITE_ACCESS_PENDING", "tab 9 did not settle").endswith(
        "Extension detail: tab 9 did not settle")
    plain = wk.site_access_error("SITE_ACCESS_PENDING")
    assert wk.site_access_error("SITE_ACCESS_PENDING", f"No access. In Safari: {FIX}") \
        .endswith("Extension detail: No access.")
    assert wk.site_access_error("SITE_ACCESS_PENDING", "  ") == plain
    assert wk.site_access_error("SITE_ACCESS_PENDING", 'Use "Always Allow on Every Website".'
                                ) == plain
    # The call that stalled survives; the sentence that only repeats the switch does not.
    kept = wk.site_access_error(
        "SITE_ACCESS_PENDING",
        'Safari said: tabs.query did not settle in 3 s. Choose "Always Allow on Every Website".')
    assert kept.endswith("Extension detail: Safari said: tabs.query did not settle in 3 s.")
    assert wk.site_access_error("SITE_ACCESS_DENIED", "SITE_ACCESS_DENIED") \
        == wk.site_access_error("SITE_ACCESS_DENIED")
    long = wk.site_access_error("SITE_ACCESS_PENDING", "x" * 900)
    assert long.endswith("x" * 300 + "…")


def test_site_access_code_reads_the_frame_code_or_the_text():
    assert wk.site_access_code("SITE_ACCESS_DENIED", "x") == "SITE_ACCESS_DENIED"
    assert wk.site_access_code(None, "failed: SITE_ACCESS_PENDING after 3 s") \
        == "SITE_ACCESS_PENDING"
    assert wk.site_access_code("EVAL_UNAVAILABLE", "csp") is None
    assert wk.site_access_code(None, None) is None


def test_the_proxy_refusal_names_a_holder_when_there_is_one():
    named = wk.proxy_refusal("[2] Safari", "[1] Firefox Developer Edition pid 4101", 1)
    assert named.startswith("[2] Safari has no proxy API, so BrowserPlug cannot route")
    assert "Safari is Safari" not in named
    assert "the call was not sent" in named
    assert '[1] Firefox Developer Edition pid 4101 can; switch to it with ' \
           'browsers(action="use", target=1) and retry' in named
    alone = wk.proxy_refusal("[1] Safari")
    assert "No other connected browser can route a tab through a proxy" in alone
    assert "browsers(action=" not in alone


# =============================================================================
# 2. Naming: a Safari browser is Safari, engine webkit, with its own version
# =============================================================================

def test_a_safari_record_is_named_safari_from_its_hello():
    b = safari()
    assert b.family == "Safari"
    assert b.edition == "Safari"
    assert b.display_name == "Safari"
    assert b.name == "Safari"                   # no pid: the socket owner is not Safari
    assert b.describe() == "[1] Safari"
    assert b.fork_version is None
    assert b.engine == "webkit"


def test_nothing_about_safari_reads_as_firefox_or_chromium():
    for b in (safari(), safari(browser_info={}), safari(browser_info=None),
              safari(browser_info={"engine": "webkit", "userAgent": SAFARI_UA,
                                   "extra": {"version": "9"}})):
        assert b.family == "Safari"
        assert b.display_name in ("Safari",)
        text = " ".join((b.family, b.edition, b.display_name, b.name, b.describe()))
        assert "Firefox" not in text and "Chromium" not in text


def test_a_webkit_engine_with_no_hello_yet_still_defaults_to_safari():
    b = ExtBrowser(ws=object(), instance_id="pending-1", slot=1)
    b.engine = "webkit"
    assert b.family == "Safari"
    assert b.edition == "Safari"
    assert b.display_name == "Safari"


def test_a_safari_technology_preview_keeps_its_edition():
    b = safari(browser_info={**SAFARI_INFO, "name": "Safari Technology Preview"})
    assert b.family == "Safari"
    assert b.edition == "Safari Technology Preview"
    assert b.display_name == "Safari Technology Preview"


def test_fork_detection_does_not_misread_a_webkit_hello():
    odd = {**SAFARI_INFO, "userAgentData": {"brands": []}, "zen": {"version": "1.0"},
           "nightly": {"version": "3"}}
    assert bi.fork_from_browser_info(odd) == (None, None)
    assert bi.claimed_names(odd) == ("Safari", "Safari")
    assert bi.claimed_names(SAFARI_INFO) == ("Safari", "Safari")


def test_browser_variant_for_webkit_is_the_family():
    assert bi.browser_variant("Safari", "webkit", None) == "Safari"
    assert bi.browser_variant("Safari", "webkit", "/Applications/Firefox Nightly.app/x") \
        == "Safari"
    assert bi.browser_variant(None, "webkit", None) is None


def test_the_roster_line_gives_safaris_own_version_and_no_firefox_base():
    line = browser_line(safari())
    assert line == "  [1] Safari; Safari 27.0.1"
    assert "Firefox" not in line


def test_the_roster_line_without_a_version_is_still_safari():
    line = browser_line(safari(browser_info={"engine": "webkit"}))
    assert line == "  [1] Safari; Safari"


def test_site_access_shows_in_the_list_but_never_in_the_tool_description():
    """The description is re-sent on every tools/list and re-registered when it changes:
    a value that moves with a permission would flip tools_signature."""
    calls = BrowserPlugTools(MockRoutingServer(None, [safari(1, "partial"), safari(2)])).calls
    listed = browser_line(safari(1, "partial"), with_activity=True)
    assert "site access partial" in listed
    assert "site access" not in browser_line(safari(1, "all"), with_activity=True)
    assert "site access" not in browser_line(safari(1, "partial"))
    assert "site access" not in tool_description(calls)


def test_a_safari_remote_browser_is_named_from_its_hello_alone():
    remote = ExtBrowser(ws=object(), instance_id="s-remote", slot=3,
                        remote_addr="192.168.1.20", is_remote=True)
    remote.engine = "webkit"
    remote.browser_info = dict(SAFARI_INFO)
    assert remote.family == "Safari"
    assert remote.name == "remote-192.168.1.20"
    assert remote.display_name == "Safari"


# =============================================================================
# 3. The process behind the socket
# =============================================================================

class _Proc:
    def __init__(self, table, pid, ppid, name, exe):
        self._t, self.pid, self._ppid, self._name, self._exe = table, pid, ppid, name, exe
        table[pid] = self

    def name(self):
        return self._name

    def exe(self):
        return self._exe

    def parent(self):
        return self._t.get(self._ppid)

    def create_time(self):
        return datetime(2026, 12, 11, 9, 0).timestamp()


def networking_table(name="com.apple.WebKit.Networking"):
    """What a Mac shows for a Safari socket: the service, parented by launchd."""
    table = {}
    _Proc(table, 1, 0, "launchd", "/sbin/launchd")
    _Proc(table, 612, 1, name, NETWORKING_EXE)
    return table


@pytest.fixture
def no_stale_caches():
    mac_bundle.clear_caches()
    bi._gecko_dir_cache.clear()
    yield
    mac_bundle.clear_caches()
    bi._gecko_dir_cache.clear()


def test_the_networking_service_is_not_a_browser_by_its_process(no_stale_caches):
    """browser_brand names a browser from its process. The service is shared by every Safari
    profile, so it must never come out as one (or as an unknown fork)."""
    assert bi.browser_brand("com.apple.WebKit.Networking", NETWORKING_EXE) == (None, None)
    assert bi.browser_brand("com.apple.WebKit", NETWORKING_EXE) == (None, None)
    assert mac_bundle.runtime_engine(mac_bundle.outermost_bundle(NETWORKING_EXE)) is None


@pytest.mark.parametrize("name", ["com.apple.WebKit.Networking", "com.apple.WebKit"])
def test_the_probe_recognises_the_service_without_taking_a_brand_from_it(
        monkeypatch, no_stale_caches, name):
    table = networking_table(name)
    monkeypatch.setattr(psutil, "Process", lambda p: table[p])
    ident = client_identity.browser_instance_identity(612)
    assert ident["webkit_service"] is True
    assert ident["is_browser"] is False
    assert ident["engine"] is None and ident["brand"] is None and ident["friendly"] is None


def test_an_ordinary_process_is_not_the_webkit_service(monkeypatch, no_stale_caches):
    table = {}
    _Proc(table, 1, 0, "launchd", "/sbin/launchd")
    _Proc(table, 50, 1, "python3.12", "/opt/homebrew/bin/python3.12")
    monkeypatch.setattr(psutil, "Process", lambda p: table[p])
    assert client_identity.browser_instance_identity(50)["webkit_service"] is False


def test_describe_pid_names_the_service_instead_of_its_executable(
        monkeypatch, no_stale_caches):
    table = networking_table()
    monkeypatch.setattr(psutil, "Process", lambda p: table[p])
    info = client_identity.describe_pid(612)
    assert info["friendly"] == "the WebKit networking service (Safari)"
    assert info["friendly"] != "com.apple.WebKit.Networking"


def test_the_servers_probe_returns_nothing_for_a_safari_socket(
        server, monkeypatch, no_stale_caches):
    """No pid, exe path or brand may reach the registry from the service: apply_identity
    would put its pid on the record and `register` would merge by it."""
    table = networking_table()
    monkeypatch.setattr(psutil, "Process", lambda p: table[p])
    monkeypatch.setattr(client_identity, "pid_for_local_port", lambda port: 612)
    ws = FakeWS(peer=("127.0.0.1", 50123))
    assert server._probe_browser_identity(ws) == {}


@pytest.mark.asyncio
async def test_two_safari_hellos_sharing_one_peer_pid_stay_two_records(
        server, monkeypatch, no_stale_caches):
    """Two Safari profiles, two extension sockets, ONE owning process (pid 612). Going
    through the real probe and the real connection handler."""
    table = networking_table()
    monkeypatch.setattr(psutil, "Process", lambda p: table[p])
    monkeypatch.setattr(client_identity, "pid_for_local_port", lambda port: 612)

    first, second = FakeWS(peer=("127.0.0.1", 50001)), FakeWS(peer=("127.0.0.1", 50002))
    tasks = []
    for ws, instance in ((first, "safari-work"), (second, "safari-home")):
        tasks.append(asyncio.create_task(server.handle_extension_connection(ws)))
        # Registration (a thread hop for the probe) and the hello, one socket at a time.
        from wait_helper import wait_until_async
        await wait_until_async(lambda ws=ws: server.registry.browser_for_ws(ws) is not None,
                               "the socket was registered")
        ws.feed({"type": "extension_hello", "data": safari_hello(instance)})
        await wait_until_async(lambda i=instance: i in server.browsers
                               and not server.browsers[i].provisional,
                               "the hello named the browser")

    assert sorted(server.browsers) == ["safari-home", "safari-work"]
    work, home = server.browsers["safari-work"], server.browsers["safari-home"]
    assert work is not home and work.ws is first and home.ws is second
    assert (work.slot, home.slot) == (1, 2)
    assert work.browser_pid is None and home.browser_pid is None
    assert work.exe_path is None and home.exe_path is None
    assert first.close_code is None and second.close_code is None, "nobody was displaced"
    for b in (work, home):
        assert (b.family, b.engine, b.version) == ("Safari", "webkit", "1.9.0")

    for ws, task in ((first, tasks[0]), (second, tasks[1])):
        await disconnect(ws, task)


@pytest.mark.asyncio
async def test_a_second_safari_socket_cannot_take_over_a_live_instance_id_by_sharing_the_pid(
        server, monkeypatch, no_stale_caches):
    """identity_claim accepts "same pid" as proof of sameness. Every Safari profile shares
    the service's pid, so that proof would let one profile take over another's record. The
    record has no pid, which is what stops it."""
    table = networking_table()
    monkeypatch.setattr(psutil, "Process", lambda p: table[p])
    monkeypatch.setattr(client_identity, "pid_for_local_port", lambda port: 612)
    from wait_helper import wait_until_async

    victim = FakeWS(peer=("127.0.0.1", 50001))
    victim_task = asyncio.create_task(server.handle_extension_connection(victim))
    await wait_until_async(lambda: server.registry.browser_for_ws(victim) is not None,
                           "the victim registered")
    victim.feed({"type": "extension_hello", "data": safari_hello("safari-work")})
    await wait_until_async(lambda: "safari-work" in server.browsers, "the victim's hello")
    record = server.browsers["safari-work"]

    thief = FakeWS(peer=("127.0.0.1", 50002))
    thief_task = asyncio.create_task(server.handle_extension_connection(thief))
    await wait_until_async(lambda: server.registry.browser_for_ws(thief) is not None,
                           "the thief registered")
    thief.feed({"type": "extension_hello", "data": safari_hello("safari-work", version="6.6.6")})
    await wait_until_async(lambda: thief.close_code is not None, "the thief was refused")

    assert server.browsers["safari-work"] is record
    assert record.ws is victim and record.version == "1.9.0"
    assert victim.close_code is None
    await asyncio.wait_for(thief_task, timeout=5)
    await disconnect(victim, victim_task)


# =============================================================================
# 4. The hello
# =============================================================================

@pytest.mark.asyncio
async def test_a_safari_hello_produces_the_record_the_tools_and_reports_read(server):
    ws = FakeWS()
    task = await connect(server, ws)
    await hello(server, ws, **safari_hello("safari-a", siteAccess="partial"))

    b = server.browsers["safari-a"]
    assert (b.engine, b.family, b.edition, b.display_name) == \
        ("webkit", "Safari", "Safari", "Safari")
    assert b.browser_info == SAFARI_INFO
    assert b.platform == SAFARI_PLATFORM
    assert b.site_access == "partial"
    assert b.file_access is False
    assert b.proxy_access == {"has_proxy_permission": False, "proxy_supported": False}
    assert b.describe() == "[1] Safari"
    assert browser_line(b) == "  [1] Safari; Safari 27.0.1"

    info = server.get_connections_info()
    row = next(c for c in info["connections"] if c["kind"] == "extension")
    assert row["label"] == "Safari" and row["engine"] == "webkit"
    assert row["browser_info"]["version"] == "27.0.1"
    inst = info["extension_instances"][0]
    assert inst["friendly"] == "Safari" and inst["site_access"] == "partial"
    await disconnect(ws, task)


@pytest.mark.asyncio
async def test_site_access_is_stored_cleaned_and_forgotten_with_the_socket(server):
    ws = FakeWS()
    task = await connect(server, ws)
    await hello(server, ws, **safari_hello("safari-a", siteAccess="none"))
    b = server.browsers["safari-a"]
    assert b.site_access == "none"

    await hello(server, ws, **safari_hello("safari-a", siteAccess="all"))
    assert b.site_access == "all", "a periodic hello refreshes it"
    await hello(server, ws, **safari_hello("safari-a", siteAccess="<script>"))
    assert b.site_access is None, "junk off the socket reads as unknown"

    await hello(server, ws, **safari_hello("safari-a", siteAccess="partial"))
    server.registry.displace(b, FakeWS())
    assert b.site_access is None, "state of the old extension process is cleared"
    await disconnect(ws, task)


@pytest.mark.asyncio
async def test_a_hello_without_site_access_leaves_it_unknown_and_other_engines_never_have_it(
        server):
    ws = FakeWS()
    task = await connect(server, ws)
    await hello(server, ws, instance_id="ff-a", version="1.9.0",
                browserInfo={"name": "Firefox", "version": "152.0"})
    assert server.browsers["ff-a"].site_access is None
    await disconnect(ws, task)


@pytest.mark.asyncio
async def test_health_carries_site_access_for_safari_only_and_says_no_file_access(server):
    safari_ws, ff_ws = FakeWS(peer=("127.0.0.1", 1111)), FakeWS(peer=("127.0.0.1", 2222))
    safari_task = await connect(server, safari_ws)
    await hello(server, safari_ws, **safari_hello("safari-a", siteAccess="partial"))
    ff_task = await connect(server, ff_ws, identity={"pid": 111, "friendly": "Firefox"})
    await hello(server, ff_ws, instance_id="ff-a", version="1.9.0",
                browserInfo={"name": "Firefox", "version": "152.0"})

    with patch.object(client_identity, "connected_browser_pids", return_value=[]):
        health = server.get_health_info()
    rows = {r["instance_id"]: r for r in health["browsers"]}
    assert rows["safari-a"]["site_access"] == "partial"
    assert rows["safari-a"]["brand"] == "Safari" and rows["safari-a"]["engine"] == "webkit"
    assert "site_access" not in rows["ff-a"], "other browsers keep their row's shape"
    # Safari is the default (first connected): its file access is false, not unknown.
    assert health["extension_file_access"] == {"can_open_file_url": False,
                                               "can_read_opened_file_tab": False}
    await disconnect(safari_ws, safari_task)
    await disconnect(ff_ws, ff_task)


def test_file_access_report_for_safari_is_false_on_both_counts_whatever_it_claims():
    for claimed in (None, False, {}, {"can_read_files": True}):
        assert reports.file_access_report(safari(), claimed) == {
            "can_open_file_url": False, "can_read_opened_file_tab": False}


def test_site_access_field_is_empty_unless_a_value_was_reported():
    assert reports.site_access_field(safari(site_access="partial")) == {"site_access": "partial"}
    assert reports.site_access_field(safari(site_access=None)) == {}
    assert reports.site_access_field(_browser(1, "gecko")) == {}
    assert reports.site_access_field(object()) == {}


@pytest.mark.asyncio
async def test_server_info_says_why_tab_calls_fail_only_when_site_access_is_incomplete(server):
    ws = FakeWS()
    task = await connect(server, ws)
    await hello(server, ws, **safari_hello("safari-a", siteAccess="partial"))
    fn = (await server.mcp_tools.mcp.get_tool("server_info")).fn

    out = await fn()
    assert "Browsers: 1 connected — [1] Safari" in out
    lines = [ln for ln in out.splitlines() if ln.startswith("site_access:")]
    assert len(lines) == 1
    assert FIX in lines[0] and "SITE_ACCESS_PENDING" in lines[0]
    assert "extension_file_access: can_read_opened_file_tab: false, can_open_file_url: false" \
        in out
    assert '"site_access": "partial"' in out, "the compact roster carries it too"

    await hello(server, ws, **safari_hello("safari-a", siteAccess="all"))
    quiet = await fn()
    assert "site_access:" not in quiet
    await disconnect(ws, task)


# =============================================================================
# 5. Proxy
# =============================================================================

@pytest.mark.asyncio
async def test_a_proxy_aimed_at_safari_is_refused_before_the_wire_and_names_a_firefox():
    sf = safari(2)
    ff = _browser(1, "gecko", {"has_proxy_permission": True}, brand="Firefox")
    server = MockRoutingServer(target=sf, browsers=[ff, sf])
    tools = BrowserPlugTools(server)

    out = await (await _fn(tools, "tabs"))(
        action="open", url="http://svc.onion/", proxy="socks5://127.0.0.1:9050")

    assert out.startswith("Error: [2] Safari has no proxy API")
    assert "the call was not sent" in out
    assert 'browsers(action="use", target=1)' in out
    assert "Chromium" not in out and "about:addons" not in out
    assert server.sent == []


@pytest.mark.asyncio
async def test_navigate_with_a_proxy_to_safari_is_refused_and_says_what_to_ask_for():
    sf = safari(1)
    server = MockRoutingServer(target=sf, browsers=[sf])
    tools = BrowserPlugTools(server)

    out = await (await _fn(tools, "navigate"))(
        url="http://x/", proxy="socks5://127.0.0.1:9050")

    assert out.startswith("Error: [1] Safari has no proxy API")
    assert "No other connected browser can route a tab through a proxy" in out
    assert "reload the BrowserPlug extension" not in out     # not a stale build
    assert server.sent == []


@pytest.mark.asyncio
async def test_tor_is_refused_for_safari_the_same_way_and_never_starts_tor():
    sf = safari(1, proxy_access={"has_proxy_permission": True})   # even a lying hello
    server = MockRoutingServer(target=sf, browsers=[sf])
    tools = BrowserPlugTools(server)
    with patch("server.tools.tor_proxy.tor_manager.shared",
               side_effect=AssertionError("Tor must not be started for Safari")):
        out = await (await _fn(tools, "tabs"))(action="open", url="http://x.onion/",
                                               proxy="tor")
    assert out.startswith("Error: [1] Safari has no proxy API")
    assert server.sent == []


@pytest.mark.asyncio
async def test_safari_is_refused_even_when_its_hello_says_nothing_about_proxy_support():
    """Only an explicit proxy_supported:false blocks a gecko-shaped hello. Safari has no
    proxy API whatever its hello says, so the engine decides."""
    for access in (None, {}, {"has_proxy_permission": True}):
        sf = safari(1, proxy_access=access)
        server = MockRoutingServer(target=sf, browsers=[sf])
        out = await (await _fn(BrowserPlugTools(server), "navigate"))(
            url="http://x/", proxy="socks5://127.0.0.1:9050")
        assert "has no proxy API" in out, f"proxy_access={access!r}"
        assert server.sent == []


@pytest.mark.asyncio
async def test_clearing_a_proxy_on_safari_is_not_blocked_and_routing_off_says_why_not():
    sf = safari(1)
    server = MockRoutingServer(target=sf, browsers=[sf])
    server.responses["navigation.navigate"] = _resp({
        "ok": True, "op": "goto", "tabId": 1, "url": "http://x/", "settled": True,
        "waitedMs": 1})
    tools = BrowserPlugTools(server)
    nav = await _fn(tools, "navigate")
    for clearing in ("", "direct"):
        server.sent.clear()
        assert not (await nav(url="http://x/", proxy=clearing)).startswith("Error")
        assert server.sent[-1]["data"]["proxy"] == clearing

    server.sent.clear()
    out = await (await _fn(tools, "tabs"))(action="routing", proxy="")
    assert out.startswith("Error: [1] Safari has no proxy API")
    assert "On Firefox a proxy belongs to one tab" not in out
    assert server.sent == []


def test_safari_is_never_picked_as_a_proxy_capable_holder():
    sf = safari(1, proxy_access={"has_proxy_permission": True, "proxy_supported": True})
    other_sf = safari(3, proxy_access={"has_proxy_permission": True})
    blink = _browser(4, "blink", {"has_proxy_permission": True})
    ff = _browser(2, "gecko", {"has_proxy_permission": True})
    calls = BrowserPlugTools(MockRoutingServer(target=ff, browsers=[sf, other_sf, blink, ff])).calls
    assert calls.proxy_capable_holder() is ff
    calls = BrowserPlugTools(MockRoutingServer(target=sf, browsers=[sf, other_sf, blink])).calls
    assert calls.proxy_capable_holder(exclude=sf) is None


def test_a_proxy_unsupported_answer_from_safari_is_not_called_chromium():
    sf = safari(2)
    ff = _browser(1, "gecko", {"has_proxy_permission": True}, brand="Firefox")
    calls = BrowserPlugTools(MockRoutingServer(target=sf, browsers=[ff, sf])).calls
    out = calls.error_of({"error": "PROXY_UNSUPPORTED: no proxy api"})
    assert "Chromium" not in out
    assert out.startswith("[2] Safari has no proxy API")
    assert 'browsers(action="use", target=1)' in out
    assert out.endswith("Extension error: PROXY_UNSUPPORTED: no proxy api")


def test_the_onion_hint_text_for_safari_is_the_proxy_refusal():
    sf = safari(1)
    calls = BrowserPlugTools(MockRoutingServer(target=sf, browsers=[sf])).calls
    assert calls.proxy_capability_error("tor").startswith(
        "[1] Safari has no proxy API")


# =============================================================================
# 6. SITE_ACCESS_PENDING / SITE_ACCESS_DENIED
# =============================================================================

def site_frame(code, message="tab did not settle"):
    return {"type": "error", "data": {"code": code, "message": message}}


@pytest.mark.parametrize("code", ["SITE_ACCESS_PENDING", "SITE_ACCESS_DENIED"])
def test_error_of_turns_a_site_access_frame_into_the_agent_text(code):
    calls = BrowserPlugTools(MockRoutingServer(target=safari(1), browsers=[safari(1)])).calls
    out = calls.error_of(site_frame(code))
    assert out.startswith(wk.site_access_error(code).split(" Extension detail:")[0])
    assert FIX in out and "did not retry" in out
    assert out.endswith("Extension detail: tab did not settle")


def test_error_of_recognises_the_code_in_plain_error_text_too():
    calls = BrowserPlugTools(MockRoutingServer(target=safari(1), browsers=[safari(1)])).calls
    out = calls.error_of({"error": "Request failed: SITE_ACCESS_PENDING"})
    assert FIX in out and "SITE_ACCESS_PENDING" in out


def test_site_access_codes_are_extension_codes_the_outcome_layer_passes_through():
    assert "SITE_ACCESS_PENDING" in tool_outcome._EXT_CODES
    assert "SITE_ACCESS_DENIED" in tool_outcome._EXT_CODES
    assert tool_outcome.extension_code(site_frame("SITE_ACCESS_DENIED")) == "SITE_ACCESS_DENIED"
    assert tool_outcome.classify("Error: SITE_ACCESS_PENDING ...") == "SITE_ACCESS_PENDING"


@pytest.mark.asyncio
async def test_a_page_tool_gets_the_same_text_wrapped_in_its_own_error_prefix():
    sf = safari(1)
    server = MockRoutingServer(target=sf, browsers=[sf])
    server.responses["content.execute_script"] = site_frame("SITE_ACCESS_DENIED", "")
    out = await (await _fn(BrowserPlugTools(server), "page_eval"))(code="1+1", tab_id=4)
    assert out.startswith("Error executing script: Safari refused BrowserPlug access")
    assert FIX in out and "Extension detail" not in out


# =============================================================================
# 7. Capability lines that must not advise Firefox or Chrome behaviour for Safari
# =============================================================================

DUNDER = "el.__vueParentComponent"


def test_the_isolated_world_note_drops_the_firefox_only_clause_for_safari():
    plain = isolated_world_blindspot_note(DUNDER, "isolated", None)
    safari_note = isolated_world_blindspot_note(DUNDER, "isolated", None, "webkit")
    assert "wrappedJSObject" in plain
    assert "wrappedJSObject" not in safari_note and "Firefox" not in safari_note
    assert safari_note.endswith("to run in the page's own world.")
    assert safari_note.startswith(plain.split(" (on Firefox")[0])
    # The gate itself is unchanged for every engine.
    assert isolated_world_blindspot_note(DUNDER, "main", None, "webkit") == ""
    assert isolated_world_blindspot_note("1+1", "isolated", None, "webkit") == ""
    assert isolated_world_blindspot_note(DUNDER, "isolated", [1], "webkit") == ""


@pytest.mark.asyncio
async def test_page_eval_on_safari_shows_the_safari_note_and_on_firefox_the_original():
    results = {}
    for engine, target in (("webkit", safari(1)), ("gecko", _browser(1, "gecko"))):
        server = MockRoutingServer(target=target, browsers=[target])
        server.responses["content.execute_script"] = _resp({"result": None, "url": "https://e/"})
        out = await (await _fn(BrowserPlugTools(server), "page_eval"))(
            code=DUNDER, tab_id=3)
        results[engine] = out
    assert "wrappedJSObject" not in results["webkit"]
    assert "retry with world" in results["webkit"].lower()
    assert "wrappedJSObject" in results["gecko"]


def test_the_version_skew_text_for_safari_has_no_firefox_or_chrome_steps():
    sf = safari(1)
    calls = BrowserPlugTools(MockRoutingServer(target=sf, browsers=[sf])).calls
    out = calls.error_of({"error": "Unknown tabs action: tabs.zoom"})
    assert "version skew" in out and "v1.9.0" in out
    assert wk.RELOAD_ADVICE in out
    assert "about:debugging" not in out and "extensions page" not in out


def test_the_incognito_hint_is_keyed_to_firefox_messages_a_safari_answer_never_matches():
    from server.tools.response_hints import incognito_hint
    assert incognito_hint("Windows API error: windows.create returned null") == ""
    assert incognito_hint(None) == ""


# =============================================================================
# 8. The other engines are where they were
# =============================================================================

def test_gecko_and_blink_naming_is_untouched():
    gecko = ExtBrowser(ws=object(), instance_id="f", slot=1)
    assert (gecko.family, gecko.display_name) == ("Firefox", "browser extension")
    gecko.engine = "gecko"
    assert gecko.display_name == "Firefox extension"
    blink = ExtBrowser(ws=object(), instance_id="c", slot=2)
    blink.engine = "blink"
    assert (blink.family, blink.display_name) == ("Chromium", "Chromium extension")
    assert bi.claimed_names({"name": "Firefox", "version": "152.0"}) == ("Firefox", "Firefox")
    assert bi.claimed_names({"name": "Google Chrome", "engine": "blink"}) \
        == ("Google Chrome", "Google Chrome")
    assert bi.fork_from_browser_info(
        {"name": "Firefox", "version": "152.0.5", "zen": {"version": "1.21.6b"}}) \
        == ("Zen Browser", "1.21.6b")
    assert bi.browser_variant("Firefox", "gecko", "/x/Firefox Developer Edition/f") \
        == "Firefox Developer Edition"


def test_gecko_and_blink_file_access_reports_are_untouched():
    chrome = _browser(1, "blink")
    ff = _browser(2, "gecko")
    assert reports.file_access_report(chrome, {"can_read_files": True}) == {
        "can_open_file_url": True, "can_read_opened_file_tab": True}
    assert reports.file_access_report(ff, {"can_read_files": True}) == {
        "can_open_file_url": False, "can_read_opened_file_tab": True}


def test_gecko_and_blink_roster_lines_are_untouched(no_stale_caches):
    zen = _browser(2, "gecko", brand="Zen Browser")
    zen.browser_info = {"name": "Firefox", "version": "152.0.5", "zen": {"version": "1.21.6b"}}
    assert "Zen Browser 1.21.6b (Firefox 152.0.5)" in browser_line(zen)
    chrome = _browser(1, "blink", brand="Google Chrome")
    chrome.browser_info = {"name": "Google Chrome", "engine": "blink", "version": "151.0"}
    assert browser_line(chrome).endswith("Google Chrome 151.0")


@pytest.mark.asyncio
async def test_a_gecko_proxy_call_and_a_blink_refusal_read_exactly_as_before():
    ff = _browser(1, "gecko", {"has_proxy_permission": True}, brand="Firefox")
    old_blink = _browser(2, "blink", {"has_proxy_permission": False, "proxy_supported": False})
    server = MockRoutingServer(target=old_blink, browsers=[ff, old_blink])
    out = await (await _fn(BrowserPlugTools(server), "tabs"))(
        action="open", url="http://x/", proxy="socks5://127.0.0.1:9050")
    assert "does not support proxy routing" in out
    assert 'browsers(action="use", target=1)' in out
    assert "Safari" not in out
    calls = BrowserPlugTools(server).calls
    assert calls.webkit_proxy_error() is None
    assert calls.proxy_unsupported_hint().startswith(
        "This browser is Chromium-based and cannot do per-tab SOCKS routing")


def test_extension_errors_of_other_engines_are_not_rewritten_by_the_site_access_hook():
    calls = BrowserPlugTools(MockRoutingServer(target=None, browsers=[])).calls
    assert calls.error_of({"type": "error", "data": {"code": "EVAL_UNAVAILABLE",
                                                     "message": "csp blocks it"}}) \
        == "csp blocks it"


@pytest.mark.asyncio
async def test_a_safari_browser_can_be_pinned_but_never_launched(server):
    """Its record has no exe path (the socket owner is a shared service), so the picker
    lists it as not launchable instead of offering a path that opens nothing."""
    ws = FakeWS()
    task = await connect(server, ws)
    await hello(server, ws, **safari_hello("safari-a"))
    entry = default_browser._browser_entry(server.browsers["safari-a"], {}, None)
    assert entry["engine"] == "webkit"
    assert entry["name"] == "Safari"
    assert entry["exe_path"] is None
    assert entry["can_launch"] is False
    await disconnect(ws, task)



# =============================================================================
# 9. Review round: no second tab request after SITE_ACCESS_*, fused paths, engine gates
# =============================================================================

def actions(server):
    return [req["action"] for req in server.sent]


def safari_server(code=None, message="", action=None):
    sf = safari(1, site_access="none")
    server = MockRoutingServer(target=sf, browsers=[sf])
    if code:
        server.responses[action] = site_frame(code, message)
    return server


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["SITE_ACCESS_PENDING", "SITE_ACCESS_DENIED"])
async def test_a_failed_screenshot_after_site_access_sends_exactly_one_request(code):
    """capture_failure_cause used to ask the tab for its page state, which touches the same
    ungranted tab again (another prompt) after a text that says nothing was retried."""
    server = safari_server(code, "", "tabs.screenshot")
    tool_outcome.arm()
    out = await (await _fn(BrowserPlugTools(server), "page_screenshot"))(tab_id=4)
    assert actions(server) == ["tabs.screenshot"]
    assert out.startswith("Error capturing screenshot: Safari ") and FIX in out
    assert "did not retry" in out
    assert tool_outcome.read()["code"] == code


@pytest.mark.asyncio
async def test_the_page_state_probe_still_runs_after_an_ordinary_capture_failure():
    sf = safari(1)
    server = MockRoutingServer(target=sf, browsers=[sf])
    server.responses["tabs.screenshot"] = {"type": "error", "data": {"message": "capture failed"}}
    await (await _fn(BrowserPlugTools(server), "page_screenshot"))(tab_id=4)
    assert actions(server) == ["tabs.screenshot", "content.page_state"]


@pytest.mark.asyncio
async def test_a_site_access_answer_that_mentions_a_timeout_does_not_trigger_the_tab_listing():
    """page_act re-reads the tab (tabs.list) after a timeout; the extension's own message
    may say "timed out", and that must not make a refused call touch every tab."""
    server = safari_server("SITE_ACCESS_PENDING", "act timed out waiting for the tab",
                           "content.act")
    out = await (await _fn(BrowserPlugTools(server), "page_act"))(
        steps=[{"action": "click", "target": "#go"}], tab_id=4)
    assert actions(server) == ["content.act"]
    assert FIX in out and "The tab is NOW at" not in out


@pytest.mark.asyncio
async def test_a_snapshot_and_a_read_refused_for_site_access_send_one_request_each():
    for tool, wire, kwargs in (("page_snapshot", "content.snapshot", {"tab_id": 4}),
                               ("page_read", "content.read", {"tab_id": 4}),
                               ("page_eval", "content.execute_script",
                                {"code": "1", "tab_id": 4})):
        server = safari_server("SITE_ACCESS_DENIED", "", wire)
        out = await (await _fn(BrowserPlugTools(server), tool))(**kwargs)
        assert actions(server) == [wire], tool
        assert "SITE_ACCESS_DENIED" in out and "did not retry" in out


@pytest.mark.asyncio
async def test_a_refused_viewport_capture_says_nothing_about_calling_it_again():
    sf = safari(1)
    server = MockRoutingServer(target=sf, browsers=[sf])
    server.responses["viewports.prepare"] = _resp({
        "harnessTabId": 77, "sourceTabId": 4,
        "frames": [{"index": 0, "ok": True, "w": 375, "h": 812, "label": "375x812",
                    "frameId": 1, "contentHeight": 812}]})
    server.responses["viewports.capture"] = {"type": "error", "data": {
        "code": "SITE_ACCESS_PENDING", "message": ""}}
    out = await (await _fn(BrowserPlugTools(server), "page_screenshot"))(
        tab_id=4, viewports=["375x812"])
    assert "SITE_ACCESS_PENDING" in out and FIX in out
    assert "tries again" not in out and "call page_screenshot" not in out
    assert "still open" not in out
    assert actions(server) == ["viewports.prepare", "viewports.capture"]


NAV_OK = {"ok": True, "op": "goto", "tabId": 9, "url": "http://x/", "title": "x",
          "settled": True, "waitedMs": 5}


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["SITE_ACCESS_PENDING", "SITE_ACCESS_DENIED"])
async def test_navigate_read_refused_for_site_access_keeps_the_move_drops_the_retry_and_fails(
        code):
    server = safari_server(code, "", "content.read")
    server.responses["navigation.navigate"] = _resp(dict(NAV_OK))
    tool_outcome.arm()
    out = await (await _fn(BrowserPlugTools(server), "navigate"))(
        url="http://x/", read="markdown")

    assert actions(server) == ["navigation.navigate", "content.read"]
    assert "Navigated tab 9" in out, "the navigation result is still in the text"
    assert "READ FAILED after a successful navigation: Safari " in out
    assert "the tab DID move (see above)." in out
    assert "retry the read alone" not in out and "page_read(tab_id=9)" not in out
    assert FIX in out and "did not retry" in out
    outcome = tool_outcome.read()
    assert outcome["failed"] is True and outcome["code"] == code
    assert outcome["message"] == out
    assert outcome["retryable"] is False


@pytest.mark.asyncio
async def test_navigate_read_failing_for_another_reason_keeps_its_retry_and_stays_a_success():
    sf = safari(1)
    server = MockRoutingServer(target=sf, browsers=[sf])
    server.responses["navigation.navigate"] = _resp(dict(NAV_OK))
    server.responses["content.read"] = {"type": "error", "data": {"message": "boom"}}
    tool_outcome.arm()
    out = await (await _fn(BrowserPlugTools(server), "navigate"))(
        url="http://x/", read="markdown")
    assert "retry the read alone with page_read(tab_id=9)" in out
    outcome = tool_outcome.read()
    assert not outcome.get("failed")
    assert outcome["degraded"][0]["kind"] == "read_leg_failed"


@pytest.mark.asyncio
async def test_page_read_with_a_url_gets_the_same_refusal_through_navigate():
    server = safari_server("SITE_ACCESS_PENDING", "", "content.read")
    server.responses["navigation.navigate"] = _resp(dict(NAV_OK))
    tool_outcome.arm()
    out = await (await _fn(BrowserPlugTools(server), "page_read"))(url="http://x/")
    assert "retry the read alone" not in out and FIX in out
    assert tool_outcome.read()["code"] == "SITE_ACCESS_PENDING"


# --- the engine gates --------------------------------------------------------------

@pytest.mark.asyncio
async def test_a_firefox_hello_carrying_site_access_stores_and_prints_nothing_of_it(server):
    ws = FakeWS()
    task = await connect(server, ws, identity={"pid": 111, "friendly": "Firefox"})
    await hello(server, ws, instance_id="ff-a", version="1.9.0", siteAccess="none",
                browserInfo={"name": "Firefox", "version": "152.0"})
    b = server.browsers["ff-a"]
    assert b.site_access is None
    assert wk.site_access_of(b) is None
    assert "site access" not in browser_line(b, with_activity=True)
    out = await (await server.mcp_tools.mcp.get_tool("server_info")).fn()
    assert "site_access" not in out
    with patch.object(client_identity, "connected_browser_pids", return_value=[]):
        assert "site_access" not in server.get_health_info()["browsers"][0]
    await disconnect(ws, task)


def test_a_record_that_somehow_holds_site_access_is_still_silent_unless_it_is_safari():
    ff = _browser(1, "gecko")
    ff.site_access = "none"
    assert wk.site_access_of(ff) is None
    assert reports.site_access_field(ff) == {}
    assert "site access" not in browser_line(ff, with_activity=True)
    assert wk.site_access_of(safari(site_access="partial")) == "partial"


def test_page_text_naming_the_code_is_not_turned_into_safari_advice_on_firefox():
    ff = _browser(1, "gecko", {"has_proxy_permission": True}, brand="Firefox")
    calls = BrowserPlugTools(MockRoutingServer(target=ff, browsers=[ff])).calls
    text = "ReferenceError: SITE_ACCESS_DENIED is not defined"
    for frame in ({"type": "error", "data": {"code": "SCRIPT_ERROR", "message": text}},
                  {"error": text}):
        assert calls.error_of(frame) == text
        assert calls.site_access_code(frame) is None


def test_the_frame_code_is_believed_on_any_engine_and_the_text_only_on_safari():
    ff = _browser(1, "gecko", {"has_proxy_permission": True}, brand="Firefox")
    frame = site_frame("SITE_ACCESS_PENDING")
    firefox_calls = BrowserPlugTools(MockRoutingServer(target=ff, browsers=[ff])).calls
    assert firefox_calls.site_access_code(frame) == "SITE_ACCESS_PENDING"
    sf = safari(1)
    safari_calls = BrowserPlugTools(MockRoutingServer(target=sf, browsers=[sf])).calls
    assert safari_calls.site_access_code({"error": "x SITE_ACCESS_DENIED y"}) \
        == "SITE_ACCESS_DENIED"
    assert safari_calls.site_access_code({"type": "response", "data": {"ok": True}}) is None


@pytest.mark.asyncio
async def test_a_hello_claiming_webkit_on_a_record_the_process_named_keeps_the_process(server):
    """A Firefox the probe found says engine webkit in its hello: it is not Safari. The
    process wins, so it keeps its brand, its proxy rules and no site-access line."""
    ws = FakeWS()
    task = await connect(server, ws, identity={
        "pid": 4101, "friendly": "Firefox", "brand": "Firefox", "engine": "gecko",
        "exe_path": "/x/firefox"})
    await hello(server, ws, instance_id="ff", version="1.9.0", siteAccess="none",
                browserInfo={"name": "Firefox", "version": "152", "engine": "webkit"},
                proxyAccess={"has_proxy_permission": True})
    b = server.browsers["ff"]
    assert b.engine == "gecko"
    assert b.family == "Firefox"
    assert b.site_access is None
    await disconnect(ws, task)


@pytest.mark.asyncio
async def test_a_hello_claiming_webkit_on_an_unprobed_record_is_believed(server):
    ws = FakeWS()
    task = await connect(server, ws)
    await hello(server, ws, **safari_hello("sf"))
    assert server.browsers["sf"].engine == "webkit"
    await disconnect(ws, task)


# --- a record that has not said hello ------------------------------------------------

@pytest.mark.asyncio
async def test_a_proxy_aimed_at_a_record_that_has_not_said_hello_is_not_assumed_capable():
    pending = ExtBrowser(ws=object(), instance_id="pending-3", slot=2)    # engine None, "Firefox"
    assert pending.provisional and pending.family == "Firefox"
    server = MockRoutingServer(target=pending, browsers=[pending])
    out = await (await _fn(BrowserPlugTools(server), "navigate"))(
        url="http://x/", proxy="socks5://127.0.0.1:9050")
    assert out.startswith("Error: ") and "has not finished connecting (no hello yet)" in out
    assert "the call was not sent" in out and "Repeat the call in a moment." in out
    assert server.sent == []


# --- reconnects ------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_a_safari_reconnect_with_the_same_device_label_takes_its_own_record_over(server):
    old = FakeWS()
    old.device_label = "mac-1"
    old_task = await connect(server, old)
    await hello(server, old, **safari_hello("sf-1"))
    record, slot = server.browsers["sf-1"], server.browsers["sf-1"].slot

    new = FakeWS()
    new.device_label = "mac-1"
    new_task = await connect(server, new)
    await hello(server, new, **safari_hello("sf-1"))

    assert list(server.browsers) == ["sf-1"]
    assert server.browsers["sf-1"] is record and record.slot == slot
    assert record.ws is new
    assert record.connect_count == 2
    assert record.family == "Safari" and record.engine == "webkit"
    await asyncio.wait_for(old_task, timeout=5)
    await disconnect(new, new_task)


@pytest.mark.asyncio
async def test_a_safari_reconnect_without_a_label_is_refused_until_the_old_socket_dies(server):
    old = FakeWS()
    old_task = await connect(server, old)
    await hello(server, old, **safari_hello("sf-1"))
    record, slot = server.browsers["sf-1"], server.browsers["sf-1"].slot

    early = FakeWS()
    early_task = await connect(server, early)
    await hello(server, early, **safari_hello("sf-1", version="9.9.9"))
    await asyncio.wait_for(early_task, timeout=5)
    assert early.close_code is not None, "refused: a Safari record has no pid to prove sameness"
    assert server.browsers["sf-1"] is record and record.ws is old
    assert record.version == "1.9.0"

    await disconnect(old, old_task)
    late = FakeWS()
    late_task = await connect(server, late)
    await hello(server, late, **safari_hello("sf-1", version="2.0.0"))
    assert list(server.browsers) == ["sf-1"]
    assert server.browsers["sf-1"].slot == slot and server.browsers["sf-1"].ws is late
    assert server.browsers["sf-1"].version == "2.0.0"
    await disconnect(late, late_task)


# --- the Technology Preview's networking service ----------------------------------------

def test_the_technology_previews_networking_service_is_not_branded_either(no_stale_caches):
    exe = ("/Applications/Safari Technology Preview.app/Contents/Frameworks/WebKit.framework/"
           "Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/"
           "com.apple.WebKit.Networking")
    assert wk.is_networking_service(exe, "com.apple.WebKit.Networking")
    assert bi.browser_brand("com.apple.WebKit.Networking", exe) == (None, None)
    assert bi.browser_brand("com.apple.WebKit", exe) == (None, None)
    assert bi.browser_brand("Safari Technology Preview", exe) == (None, None)


# --- the no-retry half, on the real RPC ---------------------------------------------------

@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["SITE_ACCESS_PENDING", "SITE_ACCESS_DENIED"])
async def test_a_site_access_answer_is_sent_once_over_the_real_rpc_and_never_resent(
        server, code):
    """Through ExtensionRpc and a fake socket: what leaves for the browser is one request,
    and it is still one after the answer has been handled and the loop has run on."""
    ws = FakeWS()
    ws.device_label = "mac-1"
    task = await connect(server, ws)
    await hello(server, ws, **safari_hello("sf-1", siteAccess="none"))
    start = len(ws.sent)

    async def extension():
        for _ in range(500):
            await asyncio.sleep(0.01)
            asked = [m for m in ws.sent[start:] if m.get("type") == "request"]
            if asked:
                ws.feed({"id": asked[0]["id"], "type": "error",
                         "data": {"code": code, "message": "Safari said: tabs.query stalled"}})
                return

    answering = asyncio.create_task(extension())
    tool_outcome.arm()
    out = await (await server.mcp_tools.mcp.get_tool("tabs")).fn(action="list")
    await answering
    await asyncio.sleep(0.3)        # a retry would have gone out by now

    sent = [m["action"] for m in ws.sent[start:] if m.get("type") == "request"]
    assert sent == ["tabs.list"]
    assert code in out and FIX in out and "did not retry" in out
    assert out.endswith("Extension detail: Safari said: tabs.query stalled")
    outcome = tool_outcome.read()
    assert outcome["failed"] and outcome["code"] == code and outcome["retryable"] is False
    await disconnect(ws, task)

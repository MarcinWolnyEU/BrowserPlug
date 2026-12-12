"""What the server knows about a Safari (WebKit) browser, and what it tells an agent.

Safari is the third engine, `"webkit"`. It differs from the other two in ways that touch the
server's naming, routing and error texts, and this module holds every rule that is specific
to it so the shared code (browser_identity, browser_registry, browser_calls, reports) only
asks. Pure and stdlib-only, no I/O, nothing happens on import.

How a Safari browser reaches the server (measured on Safari 27.0.1, safari-port.md):

  * Its hello says so: `browserInfo.engine == "webkit"`, `name == "Safari"`. That claim is
    reliable (there are no Safari forks that answer for another browser), so unlike a Firefox
    fork it is believed.
  * Its WebSocket is NOT owned by Safari. The peer process is the WebKit networking service
    (`com.apple.WebKit.Networking`), whose parent is launchd and which every Safari window
    and every Safari extension shares. So the process is never a brand and never an
    identity: two Safari profiles arrive from the SAME pid. `browser_instance_identity`
    recognises that executable and the server drops its probe result, which leaves the
    record without a pid and without an exe path. That is deliberate. A pid would let the
    registry merge two profiles (`BrowserRegistry.register`) and would let one profile's
    socket take over another's record (`identity_claim.claim_verdict`).
  * It has no proxy API of any kind, no `file://` access, and no sidebar.
  * Until the user grants "Always Allow on Every Website", calls that touch a tab fail with
    the extension codes SITE_ACCESS_PENDING or SITE_ACCESS_DENIED.
"""

import re
from typing import Optional

ENGINE = "webkit"
FAMILY = "Safari"

#: What the WebKit networking service is called wherever its process would otherwise print
#: as an unknown executable.
NETWORKING_SERVICE_LABEL = "the WebKit networking service (Safari)"

SITE_ACCESS_PENDING = "SITE_ACCESS_PENDING"
SITE_ACCESS_DENIED = "SITE_ACCESS_DENIED"
SITE_ACCESS_CODES = (SITE_ACCESS_PENDING, SITE_ACCESS_DENIED)

#: The hello's `siteAccess` values. Anything else is dropped: it came off a socket.
SITE_ACCESS_VALUES = ("all", "partial", "none")

#: The one switch that fixes every SITE_ACCESS_* failure. Only the user can turn it.
SITE_ACCESS_FIX = ('in Safari, Settings ▸ Extensions ▸ BrowserPlug ▸ "Always Allow on Every '
                   'Website"')


def is_webkit_engine(engine) -> bool:
    """Is `engine` (a record's or a hello's engine string) WebKit?"""
    return isinstance(engine, str) and engine.strip().lower() == ENGINE


def is_webkit_browser_info(browser_info) -> bool:
    """Does a hello's `browserInfo` declare itself a WebKit browser?"""
    return (isinstance(browser_info, dict)
            and is_webkit_engine(browser_info.get("engine")))


def claimed_names(browser_info):
    """(family, edition) of a WebKit hello, or (None, None) when it is not one.

    The family is always "Safari". The edition keeps the browser's own name when it says
    more ("Safari Technology Preview"), and falls back to the family.
    """
    if not is_webkit_browser_info(browser_info):
        return None, None
    name = browser_info.get("name")
    name = name.strip() if isinstance(name, str) else ""
    edition = name if name.lower().startswith(FAMILY.lower()) else FAMILY
    return FAMILY, edition


# --- the process behind the socket ---------------------------------------------------

_NETWORKING_SERVICE_PATH = "/com.apple.webkit.networking.xpc/contents/macos/"
_NETWORKING_SERVICE_NAME = "com.apple.webkit.networking"


def is_networking_service(exe_path: Optional[str], proc_name: Optional[str] = None) -> bool:
    """Is this process the WebKit networking service that owns every Safari extension socket?

    Matched on the XPC service's own name, wherever WebKit.framework sits (the system
    framework, or the one inside Safari Technology Preview). The process name is the
    fallback for a caller that could not read the path; psutil cuts a name to 16
    characters, which still starts with `com.apple.WebKit`, so only the full name counts
    here and a cut one is left unrecognised.
    """
    path = (exe_path or "").replace("\\", "/").lower()
    if _NETWORKING_SERVICE_PATH in path:
        return True
    return (proc_name or "").strip().lower().startswith(_NETWORKING_SERVICE_NAME)


# --- site access ---------------------------------------------------------------------

def clean_site_access(value) -> Optional[str]:
    """`"all"`, `"partial"`, `"none"`, or None for anything else (absent, junk, a build
    that does not send it)."""
    if isinstance(value, str) and value.strip().lower() in SITE_ACCESS_VALUES:
        return value.strip().lower()
    return None


def site_access_of(browser) -> Optional[str]:
    """The cleaned site access of a registry record, or None unless it is a Safari record.

    Only Safari has a site-access grant. A hello from another engine that carries the field
    anyway (a junk or hostile peer) must not put a Safari line in server_info or the roster.
    """
    if not is_webkit_engine(getattr(browser, "engine", None)):
        return None
    return clean_site_access(getattr(browser, "site_access", None))


def site_access_line(access) -> str:
    """One line for server_info when Safari has not been given every site; "" otherwise.

    It explains every SITE_ACCESS_* failure that follows, and names the fix, which only the
    user can apply.
    """
    access = clean_site_access(access)
    if access in (None, "all"):
        return ""
    what = ("on no website" if access == "none" else "only on some websites")
    return (f"site_access: {access}. Safari lets BrowserPlug work {what}, so calls that touch "
            f"a tab can fail with {SITE_ACCESS_PENDING} or {SITE_ACCESS_DENIED}. The user "
            f"fixes it: {SITE_ACCESS_FIX}.")


#: What the user can do about a prompt that is showing right now. Only a person can answer it.
_PROMPT_FIX = ('If a Safari permission prompt for BrowserPlug is showing, the user can answer '
               'it with "Always Allow" and tick "Remember for other websites"; otherwise ')

#: A per-site Deny outlives "Always Allow on Every Website" (measured on Safari 27): that site
#: stays denied until it is switched back to Allow under Websites.
_DENY_FIX = ('A Deny the user gave one site stays in force even after "Always Allow on Every '
             'Website": that site is switched back to Allow in Safari ▸ Settings ▸ Websites ▸ '
             'BrowserPlug. For every other site, ')

_DETAIL_LIMIT = 300


def _extension_detail(message: Optional[str]) -> str:
    """What the extension's own message adds to the instruction, or "".

    Sentences that only repeat the switch or the code are dropped; what is left usually names
    the call that stalled ("Safari said: tabs.query ...")."""
    kept = []
    for sentence in re.split(r"(?<=[.!?])\s+", (message or "").strip()):
        sentence = sentence.strip()
        if (sentence and "Always Allow on Every Website" not in sentence
                and "SITE_ACCESS_" not in sentence):
            kept.append(sentence)
    detail = " ".join(kept)
    return detail if len(detail) <= _DETAIL_LIMIT else detail[:_DETAIL_LIMIT] + "…"


def site_access_error(code: str, extension_message: Optional[str] = None) -> str:
    """The agent-facing text for an extension answer of SITE_ACCESS_PENDING or _DENIED.

    States what happened, that only the user can fix it and how, and that nothing was
    retried (a retry of a pending call raises a second Safari prompt). The extension's own
    message follows only for what it adds: which call stalled.
    """
    if code == SITE_ACCESS_DENIED:
        text = (f"Safari refused BrowserPlug access to this tab ({SITE_ACCESS_DENIED}): the "
                "user denied it for this site, or BrowserPlug is not allowed on it. Only the "
                f"user can fix this, you cannot. {_DENY_FIX}{SITE_ACCESS_FIX}. Ask the user to "
                "do that, then repeat the call. BrowserPlug did not retry this call.")
    else:
        text = (f"Safari did not give BrowserPlug access to this tab within 3 seconds "
                f"({SITE_ACCESS_PENDING}): it is waiting for an answer to a per-site "
                "permission prompt, or BrowserPlug is not allowed on this site yet. Only the "
                f"user can fix this, you cannot. {_PROMPT_FIX}{SITE_ACCESS_FIX}. Ask the user "
                "to do that, then repeat the call. BrowserPlug did not retry this call, "
                "because a retry raises another prompt.")
    detail = _extension_detail(extension_message)
    if detail:
        text += f" Extension detail: {detail}"
    return text


def site_access_code(code: Optional[str], message: Optional[str]) -> Optional[str]:
    """Which SITE_ACCESS_* code an extension answer carries, from its frame's code or, as
    for the proxy pair, from its text; None for any other answer."""
    for candidate in SITE_ACCESS_CODES:
        if code == candidate or (message and candidate in message):
            return candidate
    return None


# --- proxy -----------------------------------------------------------------------------

def proxy_refusal(browser_name: str, holder_name: Optional[str] = None,
                  holder_slot: Optional[int] = None) -> str:
    """The refusal of a proxy aimed at Safari. Safari has no proxy API at all, neither per
    tab (Firefox) nor browser-wide (Chrome), so there is nothing to grant or turn on.

    `browser_name` is a record's describe(), which names Safari itself ("[2] Safari").
    `holder_name` / `holder_slot` name another connected browser that can route a tab and
    holds the grant (BrowserCalls.proxy_capable_holder); without one the text says what
    the user would have to connect.
    """
    head = (f"{browser_name} has no proxy API, so BrowserPlug cannot route its traffic "
            "through a proxy; the call was not sent")
    if holder_name and holder_slot is not None:
        return (f"{head}. {holder_name} can; switch to it with "
                f'browsers(action="use", target={holder_slot}) and retry, or repeat the '
                "call without proxy.")
    return (f"{head}. No other connected browser can route a tab through a proxy: repeat "
            "the call without proxy, or ask the user to connect a Firefox that has the "
            "proxy permission allowed.")


# --- version skew --------------------------------------------------------------------

#: What a Safari agent is told after an "Unknown <x> action:" answer (an extension older than
#: the server). The Firefox and Chrome texts name their extension pages; no Safari reload
#: procedure has been measured, so this one names none rather than guess.
RELOAD_ADVICE = "Reload the BrowserPlug extension or install the freshly built package, then retry."

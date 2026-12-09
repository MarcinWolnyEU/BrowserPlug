"""Which tabs are viewport harness tabs, and the frames each holds.

The extension owns the harness (`viewports.prepare` builds it); the server only remembers
what that call reported, so a later call can tell that a tab id is a harness without asking
the browser. Two things use it: `page_screenshot(tab_id=H)` with no `viewports` reshoots the
frames, and the page tools name the frame_ids when they read the harness's shell document.

Per browser CONNECTION, because tab ids belong to one browser and the extension's own list of
harnesses dies with its background page. The key is the instance id plus the moment the
current socket was accepted (`browser_key`), so a browser that reconnects starts with an empty
list. A server restart forgets everything; the extension then flags a harness itself
(`harness` on a `tabs.screenshot` reply) and the next `viewports.prepare` re-learns it. An
entry is also dropped when the tab is closed (`tabs(action="close")`, a `closed` capture, a
`harnessClosed` prepare, a "closed viewport tab N" warning) and when the extension answers
NOT_A_VIEWPORT_TAB.
"""

from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Dict, Optional, Tuple

MAX_REMEMBERED = 32


@dataclass(frozen=True)
class HarnessFrame:
    index: int
    label: str
    w: int
    h: int
    touch: bool
    frame_id: Optional[int]


@dataclass(frozen=True)
class Harness:
    source_tab_id: Optional[int]
    frames: Tuple[HarnessFrame, ...]


def browser_key(calls: Any) -> str:
    """The key a harness tab is remembered under for the browser `calls` reaches.

    `accepted_at` is the monotonic time of the socket the browser record currently holds, so
    a reconnect (extension reloaded, service worker restarted, browser restarted) is a new
    key. A test double with no registry has neither, and gets one empty key."""
    browser = calls.routed_browser()
    if browser is None:
        return ""
    return f"{getattr(browser, 'instance_id', '')}|{getattr(browser, 'accepted_at', '')}"


def frames_of(data: Dict[str, Any]) -> Tuple[HarnessFrame, ...]:
    """The loaded frames of a `viewports.prepare` reply."""
    out = []
    for f in data.get("frames") or []:
        if not isinstance(f, dict) or not f.get("ok") or f.get("frameId") is None:
            continue
        out.append(HarnessFrame(index=int(f.get("index", len(out))), label=str(f.get("label", "")),
                                w=int(f.get("w", 0)), h=int(f.get("h", 0)),
                                touch=bool(f.get("touch")), frame_id=f.get("frameId")))
    return tuple(out)


class HarnessRegistry:
    """A small least-recently-used map of (browser, tab id) to the harness it holds."""

    def __init__(self) -> None:
        self._entries: "OrderedDict[Tuple[str, int], Harness]" = OrderedDict()

    def __len__(self) -> int:
        return len(self._entries)

    def remember(self, browser: str, tab_id: int, harness: Harness) -> None:
        key = (browser, tab_id)
        self._entries[key] = harness
        self._entries.move_to_end(key)
        while len(self._entries) > MAX_REMEMBERED:
            self._entries.popitem(last=False)

    def get(self, browser: str, tab_id: Optional[int]) -> Optional[Harness]:
        if tab_id is None:
            return None
        return self._entries.get((browser, tab_id))

    def forget(self, browser: str, tab_id: Optional[int]) -> None:
        if tab_id is not None:
            self._entries.pop((browser, tab_id), None)

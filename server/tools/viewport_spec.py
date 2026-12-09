"""`page_screenshot(viewports=[...])`: reading and checking the list of sizes.

Pure and stdlib-only, so it runs before any wire action and a bad entry costs nothing.
An entry is `WxH`, a bare width `W`, or either followed by `@touch`; an int is a bare
width. A missing height comes from the width. Every refusal shows a complete correct call,
because a weak model copies the example it is given (`.tmp/dev-docs/tool-economy.md`).
"""

import re
from dataclasses import dataclass
from typing import Any, List, Optional, Tuple

MAX_VIEWPORTS = 8
MIN_WIDTH, MAX_WIDTH = 200, 3840
MIN_HEIGHT, MAX_HEIGHT = 200, 2400

# The placeholder the repo uses where a call to copy needs a tab id the server does not have
# (`response_hints.frame_id_hint`).
TAB_PLACEHOLDER = "<your tab's id>"
DEFAULT_SIZES = '["375x812", "768x1024", "1280"]'

_ENTRY = re.compile(r"^(\d{1,5})(?:x(\d{1,5}))?$")
_TOUCH = "@touch"


@dataclass(frozen=True)
class Viewport:
    """One requested frame size in CSS pixels."""
    w: int
    h: int
    touch: bool = False

    def wire(self) -> dict:
        return {"w": self.w, "h": self.h, "touch": self.touch}

    def text(self) -> str:
        return f"{self.w}x{self.h}" + (" touch" if self.touch else "")


def default_height(width: int) -> int:
    """The height a bare width gets: a phone, a tablet or a desktop window."""
    if width <= 480:
        return 812
    if width <= 1024:
        return 1024
    return 800


def example_call(tab_id: Optional[int] = None, sizes: Optional[str] = None) -> str:
    """The call every refusal ends with. Arguments in schema order, the caller's own tab id
    when it gave one, the repo's placeholder otherwise. `sizes` replaces the stock list with
    the text of a real one (`["390x844@touch"]`)."""
    who = tab_id if tab_id is not None else TAB_PLACEHOLDER
    return f'page_screenshot(tab_id={who}, viewports={sizes or DEFAULT_SIZES})'


def _refusal(problem: str, tab_id: Optional[int]) -> str:
    return f"Error: {problem}. A correct call: {example_call(tab_id)}"


def _parse_entry(entry: Any, tab_id: Optional[int]) -> Tuple[Optional[Viewport], Optional[str]]:
    """(viewport, error) for one list entry."""
    shown = repr(entry) if not isinstance(entry, str) else f'"{entry}"'
    touch = False
    if isinstance(entry, bool) or not isinstance(entry, (str, int, float)):
        return None, _refusal(f"viewports entry {shown} is not a size (write WxH or a width, "
                              "such as 375x812; add @touch for touch)", tab_id)
    if isinstance(entry, float):
        if entry != entry or not entry.is_integer():
            return None, _refusal(f"viewports entry {shown} is not a whole number of pixels", tab_id)
        entry = int(entry)
    if isinstance(entry, int):
        text = str(entry)
    else:
        text = re.sub(r"\s+", "", entry).lower().replace("×", "x")
        if text.endswith(_TOUCH):
            touch = True
            text = text[:-len(_TOUCH)]
    match = _ENTRY.match(text)
    if not match:
        return None, _refusal(f"viewports entry {shown} is not a size (write WxH or a width, "
                              "such as 375x812; add @touch for touch)", tab_id)
    w = int(match.group(1))
    h = int(match.group(2)) if match.group(2) is not None else default_height(w)
    if not MIN_WIDTH <= w <= MAX_WIDTH or not MIN_HEIGHT <= h <= MAX_HEIGHT:
        return None, _refusal(f"viewports entry {shown} is out of range (width {MIN_WIDTH} to "
                              f"{MAX_WIDTH}, height {MIN_HEIGHT} to {MAX_HEIGHT})", tab_id)
    return Viewport(w, h, touch), None


def parse_viewports(value: Any, tab_id: Optional[int] = None
                    ) -> Tuple[Optional[List[Viewport]], Optional[str]]:
    """(viewports, error). Duplicates stay: a plain and a touch copy of one size is a real
    comparison. `tab_id` is the caller's, for the call a refusal ends with."""
    if not isinstance(value, (list, tuple)):
        return None, _refusal("viewports must be a list of sizes", tab_id)
    if not 1 <= len(value) <= MAX_VIEWPORTS:
        return None, _refusal(f"viewports takes 1 to {MAX_VIEWPORTS} sizes, got {len(value)}",
                              tab_id)
    out: List[Viewport] = []
    for entry in value:
        viewport, err = _parse_entry(entry, tab_id)
        if err:
            return None, err
        out.append(viewport)
    return out, None


def selector_conflict(tab_id: Optional[int] = None) -> str:
    """The refusal for `selector` together with `viewports`."""
    who = tab_id if tab_id is not None else TAB_PLACEHOLDER
    return ("Error: selector and viewports cannot be combined. Capture an element with "
            f'page_screenshot(tab_id={who}, selector="#card"), or the sizes with '
            f"{example_call(tab_id)}")

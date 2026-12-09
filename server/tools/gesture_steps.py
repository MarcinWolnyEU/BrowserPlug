"""`page_act`'s gesture verbs (tap, drag, swipe, pinch): the check before the wire and the
words under a finished step.

Pure text. The events themselves are sent by the extension (`automation.js`); this module
only keeps a batch from half-running on a step that cannot run, and prints what the step's
result carries (`moved`, `to`, `dnd`, `pinch`, `notes`).
"""

import re
from typing import Any, Dict, List, Optional, Tuple

from server.tools.viewport_spec import TAB_PLACEHOLDER

GESTURE_ACTIONS = ("tap", "drag", "swipe", "pinch")

# The note the extension attaches when the browser has no TouchEvent. Every touch step
# carries it; a reply says it once.
PLAIN_TOUCH_NOTE = "touch events sent as plain Events (no TouchEvent in this browser)"

# Same reading as the extension's parsePinchScale: a number, or text holding one.
_SCALE_TEXT = re.compile(r"^\s*(\d+(\.\d*)?|\.\d+)\s*$")

_EXAMPLES = {
    "tap": '{"action": "tap", "target": "e12"}',
    "drag": '{"action": "drag", "target": "e12", "value": "e30"}',
    "swipe": '{"action": "swipe", "target": "e12", "value": "-300,+0"}',
    "pinch": '{"action": "pinch", "target": "e12", "value": 2}',
}


def _call(action: str, tab_id: Optional[int]) -> str:
    """A complete call to copy: the caller's own tab id, else the repo's placeholder. The
    refs in the examples (e12, e30) are shapes a snapshot gives, not ids of this session."""
    who = tab_id if tab_id is not None else TAB_PLACEHOLDER
    return f"page_act(steps=[{_EXAMPLES[action]}], tab_id={who})"


def pinch_scale(value: Any) -> Optional[float]:
    """The scale a pinch step asks for, or None when it is not a number above 0."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str) and _SCALE_TEXT.match(value):
        number = float(value)
    else:
        return None
    return number if 0 < number < float("inf") else None


def gesture_step_error(index: int, action: Any, target: Any, value: Any,
                       tab_id: Optional[int] = None) -> Optional[str]:
    """Error text for a gesture step that cannot run, else None. Other actions pass."""
    kind = str(action).strip().lower() if action is not None else ""
    if kind not in GESTURE_ACTIONS:
        return None
    if not isinstance(target, str) or not target.strip():
        return (f"Error: step {index} {kind} needs a target (a ref from page_snapshot, a CSS "
                f"selector or visible text). A correct call: {_call(kind, tab_id)}")
    if kind in ("drag", "swipe") and (not isinstance(value, str) or not value.strip()):
        return (f"Error: step {index} {kind} needs a value, where to: a target such as e30 or an "
                f"offset in CSS px such as +0,+200. A correct call: {_call(kind, tab_id)}")
    if kind == "pinch" and pinch_scale(value) is None:
        given = "none was given" if value in (None, "") else f"got {value!r}"
        return (f"Error: step {index} pinch needs value, a scale factor above 0 (2 spreads the "
                f"fingers to twice the distance, 0.5 brings them to half); {given}. "
                f"A correct call: {_call(kind, tab_id)}")
    return None


def gesture_bits(kind: str, res: Dict[str, Any]) -> List[str]:
    """The pieces of a finished gesture step's line: what moved, where to, what landed."""
    bits: List[str] = []
    if kind in ("drag", "swipe"):
        moved = res.get("moved")
        if isinstance(moved, dict) and isinstance(moved.get("dx"), int) \
                and isinstance(moved.get("dy"), int):
            text = f"{'dragged' if kind == 'drag' else 'swiped'} {moved['dx']:+d},{moved['dy']:+d}"
            to = res.get("to")
            if isinstance(to, dict) and to.get("ref"):
                text += f" to {to['ref']}"
            bits.append(text)
        dnd = res.get("dnd")
        if isinstance(dnd, dict):
            bits.append("dropped" if dnd.get("dropped") else "not dropped")
    elif kind == "pinch":
        pinch = res.get("pinch")
        if isinstance(pinch, dict) and pinch.get("from") is not None and pinch.get("to") is not None:
            text = f"pinched {pinch['from']}->{pinch['to']} px"
            if isinstance(pinch.get("scale"), (int, float)):
                text += f" (scale {pinch['scale']:g})"
            bits.append(text)
    return bits


def gesture_note_lines(res: Dict[str, Any], plain_shown: bool) -> Tuple[List[str], bool]:
    """(lines under the step, whether the plain-Event note has now been printed).

    `plain_shown` carries across the steps of one reply: the note names a property of the
    browser, so the second step that carries it adds nothing."""
    lines: List[str] = []
    for note in res.get("notes") or []:
        if note == PLAIN_TOUCH_NOTE:
            if plain_shown:
                continue
            plain_shown = True
        lines.append(f"  note: {note}")
    return lines, plain_shown

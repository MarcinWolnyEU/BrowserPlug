"""What an agent reads back from the multi-viewport features: the screenshot summary, the
failure text, the one-line frame list on the harness tab, and a mirrored `page_act`.

Pure text; no wire, no browser. `viewport_shot.py` does the calls and hands the results here.
Every warning the extension sends is printed (`prepare`'s, a frame's own, `capture`'s, and the
viewports a mirrored act skipped), because a warning that never reaches the agent is a shot it
believes is cleaner than it is.
"""

import re
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from server.tools.act import format_act_result, resolve_navigated_steps
from server.tools.formatting import one_line
from server.tools.gesture_steps import PLAIN_TOUCH_NOTE
from server.tools.viewport_registry import Harness
from server.tools.viewport_spec import (MAX_HEIGHT, MAX_WIDTH, MIN_HEIGHT, MIN_WIDTH,
                                        TAB_PLACEHOLDER, default_height, example_call)
from server.tools.viewport_tiling import MAX_CONTENT_H, MAX_EDGE, Cut, Layout

TOUCH_NOTE = "touch (JS only; CSS pointer/hover queries still describe the host)"
CLOSED_NOTE = "viewport tab closed (Options > Advanced keeps it)"
_PLAIN_NOTE_LINE = "  note: " + PLAIN_TOUCH_NOTE
# Below this the pictures are too small to read; say how to get a sharper one.
_SMALL_SCALE = 0.3

# The extension's two warnings about touch (extension-gecko/background.js, viewportTouchOn and
# viewportVerifyTouch). They carry no structured field, so the server reads the words; the
# wording is pinned in WIRE_NOTES.md.
_TOUCH_UNAVAILABLE = "touch emulation is unavailable"
_TOUCH_PARTIAL = re.compile(r"touch emulation did not take effect in ([^()]+?)\s*\(")
# "closed viewport tab 31 (limit 4)": the extension closed an older harness to stay under its limit.
_CLOSED_TAB = re.compile(r"closed viewport tab (\d+)")


def closed_tab_ids(warnings: Iterable[Any]) -> List[int]:
    """The harness tabs the extension says it closed on its own, from a warning list."""
    out: List[int] = []
    for warning in warnings:
        out.extend(int(m) for m in _CLOSED_TAB.findall(str(warning)))
    return out


def effective_frames(frames: Sequence[Dict[str, Any]], warnings: Iterable[Any]
                     ) -> List[Dict[str, Any]]:
    """The frames with `touch` true only where the touch faking took effect.

    A touch frame carries `touchApplied` (the extension verified the fake in it); false makes it
    plain. A frame without the field, from an extension that does not send it, falls back to the
    words of the extension's touch warnings. A plain frame is labelled so, and `touchLost` keeps
    the fact for the label. Frames are copied."""
    texts = [str(w) for w in warnings]
    lost_all = any(t.startswith(_TOUCH_UNAVAILABLE) for t in texts)
    lost: Set[str] = set()
    for text in texts:
        match = _TOUCH_PARTIAL.search(text)
        if match:
            lost.update(part.strip() for part in match.group(1).split(","))
    out = []
    for frame in frames:
        if not frame.get("touch"):
            out.append(frame)
            continue
        applied = frame.get("touchApplied")
        if isinstance(applied, bool):
            plain = not applied
        else:
            plain = lost_all or str(frame.get("label")) in lost
        if plain:
            frame = dict(frame, touch=False, touchLost=True)
        out.append(frame)
    return out


def frame_title(frame: Dict[str, Any]) -> str:
    """`A 375x812` or `B 768x1024 touch`: the caption of a frame and the name in a reply."""
    text = f"{frame.get('label', '?')} {frame.get('w', '?')}x{frame.get('h', '?')}"
    if frame.get("touch"):
        return text + " touch"
    if frame.get("touchLost"):
        return text + " (touch not applied)"
    return text


def _frame_ref(frame: Dict[str, Any]) -> str:
    """`(frame_id 7)`, or "" for a frame the browser could not name."""
    return f" (frame_id {frame['frameId']})" if frame.get("frameId") is not None else ""


def _viewport(frame: Dict[str, Any]) -> str:
    """`viewport 375x812 @1.25x`, from what the frame measured; "" when it measured nothing."""
    vp = frame.get("viewport")
    if not isinstance(vp, dict) or not vp.get("w") or not vp.get("h"):
        return ""
    text = f"viewport {vp['w']}x{vp['h']}"
    if isinstance(vp.get("dpr"), (int, float)) and vp["dpr"] > 0:
        text += f" @{vp['dpr']:g}x"
    return text


def _frame_line(frame: Dict[str, Any], layout: Layout) -> str:
    if not frame.get("ok"):
        return f"{frame_title(frame)}: not captured: {one_line(frame.get('error') or 'the frame did not load')}"
    placed = next((t for t in layout.tiles if t.index == frame.get("index")), None)
    bits: List[str] = []
    if placed is not None:
        where = f"tile at {placed.x},{placed.y} size {placed.width}x{placed.height}"
        if placed.columns > 1:
            where += f" in {placed.columns} columns"
        bits.append(f"{where} (scale {layout.scale:.3g})")
    if frame.get("frameId") is not None:
        bits.append(f"frame_id {frame['frameId']}")
    measured = _viewport(frame)
    if measured:
        bits.append(measured)
    if frame.get("contentHeight"):
        vp = frame.get("viewport") or {}
        bits.append(f"page {vp.get('w') or frame.get('w')}x{frame['contentHeight']}")
    if frame.get("warning"):
        bits.append(f"warning: {one_line(frame['warning'])}")
    return f"{frame_title(frame)}: " + ", ".join(bits)


def window_viewport_text(viewport: Any, asked_width: Any, asked_height: Any,
                         tab_id: Any = None, window: Any = None) -> str:
    """The lines `tabs(action="window")` adds: the inner viewport of the window's active tab
    after the resize, and, when the browser refused the size asked for, which one and the way
    to an exact size. "" when the extension measured no viewport.

    A window's size is its outer size and the page's viewport is always smaller, so a
    viewport LARGER than the size asked for means the window was clamped. The cause is named
    only when the reply's own outer size says so too: a resize still in flight, or a
    maximised window, can leave the viewport large for another reason, and the line then
    states the viewport and no cause."""
    if not isinstance(viewport, dict) or not viewport.get("w") or not viewport.get("h"):
        return ""
    text = "\n" + _viewport({"viewport": viewport})
    outer = window if isinstance(window, dict) else {}

    def refused(asked: Any, inner: Any, outer_size: Any) -> bool:
        return (isinstance(asked, int) and asked > 0 and inner > asked
                and isinstance(outer_size, (int, float)) and outer_size > asked)

    wide = refused(asked_width, viewport["w"], outer.get("width"))
    tall = refused(asked_height, viewport["h"], outer.get("height"))
    if not (wide or tall):
        return text
    asked = (f"asked width {asked_width} and height {asked_height}" if wide and tall
             else f"asked width {asked_width}" if wide else f"asked height {asked_height}")
    limit = "size" if wide and tall else "width" if wide else "height"
    text += f" ({asked}; the browser's minimum window {limit})"
    if wide and MIN_WIDTH <= asked_width <= MAX_WIDTH:
        usable = isinstance(asked_height, int) and MIN_HEIGHT <= asked_height <= MAX_HEIGHT
        height = asked_height if usable else default_height(asked_width)
        who = tab_id if tab_id is not None else TAB_PLACEHOLDER
        text += (f". For an exact narrow viewport use page_screenshot(tab_id={who}, "
                 f"viewports=[\"{asked_width}x{height}\"]).")
    return text


def _warning_lines(*lists: Iterable[Any], skip: Iterable[str] = ()) -> List[str]:
    """`NOTE:` lines for every warning in the lists, once each, minus those in `skip`."""
    skipped = set(skip)
    out: List[str] = []
    for warnings in lists:
        for warning in warnings or []:
            text = one_line(warning)
            line = f"NOTE: {text}"
            if text in skipped or line in out:
                continue
            out.append(line)
    return out


def _frame_warnings(frames: Iterable[Dict[str, Any]]) -> Set[str]:
    """What the extension also folds into `warnings` for a frame's own warning."""
    return {f"{f.get('label')}: {one_line(f['warning'])}" for f in frames if f.get("warning")}


def failure_text(frames: Sequence[Dict[str, Any]], warnings: Iterable[Any] = ()) -> str:
    """The text of a call where no frame loaded: every cause, one per line."""
    lines = ["Error: no viewport loaded, so there is nothing to capture."]
    for frame in frames:
        lines.append(f"{frame_title(frame)}: {one_line(frame.get('error') or 'the frame did not load')}")
    return "\n".join(lines + _warning_lines(warnings))


def screenshot_text(prep: Dict[str, Any], frames: Sequence[Dict[str, Any]], layout: Layout,
                    capture: Dict[str, Any], *, image_format: str, image_bytes: int,
                    full_page: bool, cuts: Sequence[Cut] = ()) -> str:
    """The summary that goes with the composed image. `frames` are `effective_frames`; `cuts`
    are the pages `plan_capped` shortened to bound the number of pictures."""
    head = f"Screenshot (viewports, {image_format}, {image_bytes} bytes); image {layout.width}x{layout.height}"
    if prep.get("sourceTabId") is not None:
        head += f"; source tab {prep['sourceTabId']}"
    if prep.get("sourceUrl"):
        head += f" {one_line(prep['sourceUrl'])}"
    lines = [head] + [_frame_line(f, layout) for f in frames]
    harness = prep.get("harnessTabId")
    loaded = [f for f in frames if f.get("ok")]
    if capture.get("closed") or prep.get("harnessClosed") or harness is None:
        lines.append(CLOSED_NOTE)
    else:
        named = next((f for f in loaded if f.get("frameId") is not None), None)
        use = f"Viewport tab {harness} holds the frames."
        if named is not None:
            verb = "tap" if named.get("touch") else "click"
            use += (f" page_act(steps=[{{\"action\": \"{verb}\", \"target\": \"Menu\"}}], "
                    f"tab_id={harness}, frame_id={named['frameId']}) acts in one viewport; "
                    "without frame_id the steps run in every viewport.")
        use += (f" page_screenshot(tab_id={harness}) shoots them all again; "
                f"tabs(action=\"close\", tab_id={harness}) closes the tab.")
        lines.append(use)
        # Without a frame id page_act cannot name a viewport, and the mirror needs them too. The
        # lines above leave the id out; this says why, so the agent does not read it as optional.
        nameless = [f for f in loaded if f.get("frameId") is None]
        if nameless and named is None:
            lines.append("frame ids unavailable: page_act on this tab cannot target or mirror "
                         "viewports")
        elif nameless:
            lines.append("frame ids unavailable for "
                         + ", ".join(str(f.get("label")) for f in nameless)
                         + ": page_act cannot target or mirror those viewports")
    if any(f.get("touch") for f in loaded):
        lines.append(TOUCH_NOTE)
    for tile in layout.tiles:
        if tile.truncated:
            lines.append(f"NOTE: page {tile.label} is taller than {MAX_CONTENT_H} px; "
                         f"the picture stops there.")
    for cut in cuts:
        lines.append(f"NOTE: page {cut.label} cut at {cut.kept} px of {cut.original} "
                     "(capture limit)")
    if layout.scale < _SMALL_SCALE:
        lines.append(f"NOTE: scale {layout.scale:.2f}, shrunk to fit {MAX_EDGE} px; fewer sizes"
                     + (", or full_page=false," if full_page else "") + " give a sharper picture.")
    lines.extend(_warning_lines(prep.get("warnings"), capture.get("warnings"),
                                skip=_frame_warnings(frames)))
    return "\n".join(lines)


_READ_CALLS = {
    "page_read": "page_read(tab_id={tab}, frame_id={frame})",
    "page_snapshot": "page_snapshot(tab_id={tab}, frame_id={frame})",
    "page_eval": 'page_eval(code="document.title", tab_id={tab}, frame_id={frame})',
}


def frames_hint(harness: Harness, tab_id: int, tool: str = "page_read") -> str:
    """One line for a read of the harness's shell document: the frame_ids of its viewports and
    a complete call that reads one of them. "" when no frame has an id.

    The ids are those of the last `page_screenshot` that built or reshot the tab."""
    frames = [f for f in harness.frames if f.frame_id is not None]
    if not frames:
        return ""
    listed = ", ".join(f"{f.label} {f.w}x{f.h}{' touch' if f.touch else ''} frame_id={f.frame_id}"
                       for f in frames)
    call = _READ_CALLS.get(tool, _READ_CALLS["page_read"]).format(tab=tab_id,
                                                                 frame=frames[0].frame_id)
    return (f"Viewport tab {tab_id} holds: {listed}. Reach one with {call}; page_act without "
            f"frame_id runs in all of them; page_screenshot(tab_id={tab_id}) shoots them all.")


def rebuild_call(harness: Optional[Harness]) -> str:
    """The `page_screenshot` call that builds a harness's viewports again: its source tab and
    its sizes when the server knows them, the repo's placeholder and a stock list otherwise."""
    sizes = None
    if harness is not None and harness.frames:
        sizes = "[" + ", ".join(
            f'"{f.w}x{f.h}{"@touch" if f.touch else ""}"' for f in harness.frames) + "]"
    return example_call(harness.source_tab_id if harness is not None else None, sizes)


GONE_TEXT = ("Error: the viewport tab no longer holds the viewports (it was closed, or "
             "navigated away from the page that held them), so nothing ran. Build them again "
             "with ")


def mirrored_budget_text(seconds: float, ceiling: float, harness: Harness, tab_id: Optional[int],
                         first_step: str, count: Optional[int] = None) -> str:
    """The refusal for a mirrored `page_act` that cannot finish inside one call. `count` is the
    number of viewports when the extension named it and the server has no list of them."""
    frames = [f for f in harness.frames if f.frame_id is not None]
    named = frames[0].frame_id if frames else None
    where = tab_id if tab_id is not None else TAB_PLACEHOLDER
    one = (f"page_act(steps=[{first_step}], tab_id={where}, frame_id={named}) acts in one "
           "viewport" if named is not None else "send fewer steps")
    return (f"Error: these steps would take up to {seconds:.0f} s, because they run in each of "
            f"{count or len(harness.frames)} viewports in turn, and one call may last {ceiling:.0f} s. "
            f"Send fewer steps or shorter waits per call; for example {one}.")


def _mirrored_title(item: Dict[str, Any], harness: Optional[Harness]) -> str:
    """`A 375x812` or `A 375x812 touch` for a mirrored section header.

    A row says which size it asked for, not whether the touch fake took effect: `touch` comes
    from the harness the server remembers (`effective_frames`), and a viewport it does not know
    is named without it rather than claimed."""
    known = next((f for f in (harness.frames if harness else ()) if f.index == item.get("index")),
                 None)
    return frame_title({"label": item.get("label", "?"), "w": item.get("w", "?"),
                        "h": item.get("h", "?"), "touch": bool(known and known.touch)})


def format_mirrored(mirrored: Sequence[Any], step_dicts: List[Dict[str, Any]],
                    skipped: Sequence[Any] = (), harness: Optional[Harness] = None
                    ) -> Tuple[str, bool, int, int]:
    """(text, every viewport ok, steps completed over all viewports, steps sent over all).

    One section per viewport, headed `Viewport A 375x812 (frame_id 7):`, each the usual
    per-step report. A viewport the extension skipped (its frame is gone or never loaded) gets
    one line with its reason, and the call is then not ok. A hint, or the plain-Event note,
    that every section would repeat is printed once. When nothing ran anywhere the text says
    so: that is a failure, never an empty reply."""
    sections: List[str] = []
    seen_hints = set()
    all_ok = True
    completed = total = 0
    for item in mirrored:
        item = item if isinstance(item, dict) else {}
        head = f"Viewport {_mirrored_title(item, harness)}{_frame_ref(item)}:"
        result = item.get("result")
        if isinstance(result, dict):
            resolved = resolve_navigated_steps(result)
            body, done, sent = format_act_result(resolved, step_dicts)
            ok = bool(resolved.get("ok"))
        else:
            body = f"FAILED: {one_line(item.get('error') or 'this viewport returned no result')}"
            done, sent, ok = 0, len(step_dicts), False
        kept = []
        for line in body.split("\n"):
            if line.startswith("  HINT:") or line == _PLAIN_NOTE_LINE:
                if line in seen_hints:
                    continue
                seen_hints.add(line)
            kept.append(line)
        sections.append(head + "\n" + "\n".join(kept))
        all_ok = all_ok and ok
        completed += done
        total += sent
    for item in skipped:
        item = item if isinstance(item, dict) else {}
        reason = one_line(item.get("error") or "the viewport was not available")
        sections.append(f"Viewport {_mirrored_title(item, harness)}{_frame_ref(item)}: "
                        f"skipped: {reason}")
        all_ok = False
    if not mirrored:
        sections.insert(0, "FAILED: no viewport ran the steps.")
        all_ok = False
        total = len(step_dicts)
    return "\n\n".join(sections), all_ok, completed, total

"""`page_screenshot(viewports=...)`: the wire calls and the order they run in.

`viewports.prepare` builds (or rebuilds) the harness tab and measures each frame; the layout
comes from `viewport_tiling` (run off the event loop); `viewports.capture` draws it into one
image. A harness tab is remembered (`viewport_registry`) so `page_screenshot(tab_id=H)` with no
`viewports` can reshoot it, and so the page tools can name its frame_ids. The entry is dropped
the moment the server learns the tab is gone or was never a harness.
"""

import asyncio
import base64
import json
from typing import Any, Dict, List, Optional, Tuple, Union

from mcp_types import CallToolResult, ImageContent, TextContent

from server.tools.act import MAX_MIRRORED_CALL_SECONDS, plan_act
from server.tools.browser_calls import BrowserCalls
from server.tools.tool_outcome import degrade, fail, invalid
from server.tools.viewport_registry import Harness, HarnessFrame, browser_key, frames_of
from server.tools.viewport_reply import (GONE_TEXT, closed_tab_ids, effective_frames, failure_text,
                                         frame_title, frames_hint, mirrored_budget_text,
                                         rebuild_call, screenshot_text)
from server.tools.viewport_spec import Viewport, example_call
from server.tools.viewport_tiling import Tile, plan_capped

# Both calls wait for frames to load and paint; the extension bounds each frame itself.
PREPARE_TIMEOUT = 90.0
CAPTURE_TIMEOUT = 90.0
# The code an extension puts on its error frame for a tab it does not know as a harness.
NOT_A_VIEWPORT_TAB = "NOT_A_VIEWPORT_TAB"
# The tab does not exist at all: as gone as one the extension never knew.
STALE_TAB = "STALE_TAB"
# The extension refuses a mirrored act whose time per frame would be too small.
MIRROR_BUDGET = "MIRROR_BUDGET"


def _error_data(response: Dict[str, Any]) -> Dict[str, Any]:
    data = response.get("data") if response.get("type") == "error" else None
    return data if isinstance(data, dict) else {}


def error_code(response: Dict[str, Any]) -> str:
    """The code on an extension's error frame, "" when it has none."""
    code = _error_data(response).get("code")
    return code if isinstance(code, str) else ""


def error_details(response: Dict[str, Any]) -> Dict[str, Any]:
    """The fields an extension's error frame carries besides its code and message.

    The frame is `{type: "error", data: {code, message, details: {...}}}` (`sendError` in
    background.js), so `frames` and `frameRows` of MIRROR_BUDGET, `closed` of a failed capture
    and `harness` of a failed `tabs.screenshot` are in `data.details`. A field that sits in
    `data` itself is read too, as a fallback for a build that puts it there; `details` wins.
    Every read of such a field goes through here, so the shape is stated once."""
    data = _error_data(response)
    fields = {k: v for k, v in data.items() if k not in ("code", "message", "details")}
    details = data.get("details")
    if isinstance(details, dict):
        fields.update(details)
    return fields


def is_not_a_harness(response: Dict[str, Any], message: str) -> bool:
    """Whether the extension says the tab is not a viewport tab or not a tab at all (the codes,
    or the word in the message of a build that does not send codes). Only these, a `closed`
    answer, `harnessClosed`, the limit warning and `tabs(action="close")` make the server forget
    a harness: a stall or a timeout says nothing about whether the tab is still there."""
    return (error_code(response) in (NOT_A_VIEWPORT_TAB, STALE_TAB)
            or NOT_A_VIEWPORT_TAB in message)


def harness_of(calls: BrowserCalls, tab_id: Optional[int]) -> Optional[Harness]:
    """The harness `tab_id` is, as far as the server has seen, else None.

    Asks the routing nothing until a harness has been made: every page tool calls this."""
    if tab_id is None or not len(calls.harness_tabs):
        return None
    return calls.harness_tabs.get(browser_key(calls), tab_id)


def harness_note(calls: BrowserCalls, tab_id: Optional[int], frame_id: Optional[int],
                 tool: str = "page_read") -> str:
    """The line a page tool appends after reading a harness tab's shell document, or "".

    Not with a frame_id: the agent is already inside a viewport."""
    if frame_id is not None:
        return ""
    harness = harness_of(calls, tab_id)
    if harness is None or tab_id is None:
        return ""
    hint = frames_hint(harness, tab_id, tool)
    return "\n" + hint if hint else ""


def relearn_from_mirror_refusal(calls: BrowserCalls, tab_id: Optional[int],
                                response: Dict[str, Any]) -> Optional[int]:
    """The frame count of a MIRROR_BUDGET refusal, else None; the harness is remembered again
    from the rows the refusal carries.

    The extension refuses a mirrored act whose share of the time per frame is too small before
    running anything, and says how many frames it has (`frames`) and which (`frameRows`, the
    rows a mirrored answer would carry). That is what a server with an empty list (restarted,
    or the browser reconnected) needs to budget the call for every frame. A row's `touch` is
    the size asked for, not proof of the fake, so it is kept only when the row says
    `touchApplied`."""
    if error_code(response) != MIRROR_BUDGET:
        return None
    data = error_details(response)
    count = data.get("frames")
    if not isinstance(count, int) or isinstance(count, bool) or count < 1:
        return None
    rows = [r for r in data.get("frameRows") or [] if isinstance(r, dict)
            and r.get("frameId") is not None]
    if tab_id is not None and rows:
        frames = tuple(HarnessFrame(
            index=int(r.get("index", i)), label=str(r.get("label", "")), w=int(r.get("w", 0)),
            h=int(r.get("h", 0)), touch=r.get("touchApplied") is True, frame_id=r["frameId"])
            for i, r in enumerate(rows))
        calls.harness_tabs.remember(browser_key(calls), tab_id, Harness(None, frames))
    return count


async def request_act(calls: BrowserCalls, steps: Any, tab_id: Optional[int],
                       frame_id: Optional[int]
                       ) -> Tuple[Optional[str], Dict[str, Any], List[Dict[str, Any]], Optional[Harness]]:
    """The `content.act` request of `page_act`, with everything a viewport harness adds.

    Returns (text, response, step dicts, harness). `text` is a finished reply (a refusal or a
    failure, already recorded) when the call must not go on, else None.

    On a tab the server holds as a harness, with no frame_id, the steps run in every frame in
    turn: the budget covers all of them (refused up front past `MAX_MIRRORED_CALL_SECONDS`),
    and the request says `expectHarness`, so an extension that no longer holds the tab as a
    harness refuses (NOT_A_VIEWPORT_TAB) instead of acting on whatever page the user has
    there. That answer drops the entry and names the call that builds the viewports again.
    A server with no list of harnesses sends the ordinary request; the extension's MIRROR_BUDGET
    refusal names the frames, and the request is made once more for all of them."""
    key = browser_key(calls)
    harness = harness_of(calls, tab_id) if frame_id is None else None

    def plan(frames: int):
        step_dicts, timeout, data = plan_act(steps, tab_id, frame_id, mirror_frames=frames)
        text = None
        if frames > 1 and timeout > MAX_MIRRORED_CALL_SECONDS:
            text = invalid(mirrored_budget_text(timeout, MAX_MIRRORED_CALL_SECONDS,
                                                harness or Harness(None, ()), tab_id,
                                                json.dumps(step_dicts[0]), frames))
        return step_dicts, timeout, data, text

    step_dicts, timeout, data, text = plan(len(harness.frames) if harness else 1)
    if text is not None:
        return text, {}, step_dicts, harness
    if harness:
        data["expectHarness"] = True
    response = await calls.request("content.act", data, timeout=timeout)
    err = calls.error_of(response)
    frames = relearn_from_mirror_refusal(calls, tab_id, response) if err and frame_id is None else None
    if frames:
        harness = harness_of(calls, tab_id)
        step_dicts, timeout, data, text = plan(frames)
        if text is not None:
            return text, {}, step_dicts, harness
        data["expectHarness"] = True
        response = await calls.request("content.act", data, timeout=timeout)
        err = calls.error_of(response)
    if err and data.get("expectHarness") and is_not_a_harness(response, err):
        calls.harness_tabs.forget(key, tab_id)
        return fail(GONE_TEXT + rebuild_call(harness)), response, step_dicts, None
    return None, response, step_dicts, harness


def _forget(calls: BrowserCalls, key: str, tab_ids: List[Optional[int]]) -> None:
    for tab_id in tab_ids:
        calls.harness_tabs.forget(key, tab_id)


def _sentence(text: str) -> str:
    """`text` ended with a full stop, unless it has one (or ends a question or exclamation)."""
    text = text.rstrip()
    return text if text.endswith((".", "!", "?")) else text + "."


def _sizes_of(frames: List[Dict[str, Any]]) -> str:
    """The viewports list of a call that rebuilds these frames, as written in a call."""
    touch = [bool(f.get("touch") or f.get("touchLost")) for f in frames]
    parts = [f'"{f.get("w")}x{f.get("h")}' + ('@touch"' if t else '"') for f, t in zip(frames, touch)]
    return "[" + ", ".join(parts) + "]"


async def screenshot_viewports(calls: BrowserCalls, *, tab_id: Optional[int],
                               viewports: Optional[List[Viewport]], full_page: bool,
                               image_format: str, quality: int, settle_ms: Optional[int],
                               fall_through: bool = False
                               ) -> Optional[Union[CallToolResult, str]]:
    """One multi-size screenshot. `viewports=None` reshoots the harness `tab_id` as it is.

    With `fall_through`, a reshoot the extension refuses as NOT_A_VIEWPORT_TAB returns None: the
    server believed `tab_id` was a harness and it is an ordinary tab, so the caller takes an
    ordinary screenshot."""
    key = browser_key(calls)
    prepare: Dict[str, Any] = {"viewports": [v.wire() for v in viewports or ()],
                               "fullPage": full_page}
    if tab_id is not None:
        prepare["tabId"] = tab_id
    if settle_ms is not None:
        prepare["settleMs"] = settle_ms
    response = await calls.request("viewports.prepare", prepare, timeout=PREPARE_TIMEOUT)
    err = calls.error_of(response)
    if err:
        if is_not_a_harness(response, err):
            calls.harness_tabs.forget(key, tab_id)
            if fall_through and viewports is None:
                return None
        return fail(f"Error preparing viewports: {err}")
    prep = response["data"]
    raw_frames = [f for f in prep.get("frames") or [] if isinstance(f, dict)]
    prep_warnings = [str(w) for w in prep.get("warnings") or []]
    frames = effective_frames(raw_frames, prep_warnings)
    harness_id = prep.get("harnessTabId")
    if not isinstance(harness_id, int) or isinstance(harness_id, bool):
        harness_id = None
    # Tabs the extension closed to stay under its own limit.
    _forget(calls, key, list(closed_tab_ids(prep_warnings)))
    if prep.get("harnessClosed"):
        _forget(calls, key, [harness_id])
    elif harness_id is not None:
        calls.harness_tabs.remember(key, harness_id,
                                    Harness(prep.get("sourceTabId"), frames_of({"frames": frames})))
    loaded = [f for f in frames if f.get("ok")]
    if not loaded:
        return fail(failure_text(frames, prep_warnings), code="PAGE_ERROR")
    if harness_id is None:
        return fail("Error capturing viewports: the extension named no viewport tab")
    try:
        # The search is bounded, but it is CPU work and the event loop also serves every other
        # client and the extension's sockets.
        layout, cuts = await asyncio.to_thread(plan_capped, [
            Tile(index=int(f.get("index", i)), label=str(f.get("label", "?")), w=int(f.get("w", 0)),
                 h_view=int(f.get("h", 0)), h_content=int(f.get("contentHeight") or 0),
                 full_page=full_page, caption=frame_title(f))
            for i, f in enumerate(loaded)])
    except (TypeError, ValueError) as e:
        return fail(f"Error capturing viewports: a frame reported an unusable size ({e})")

    capture: Dict[str, Any] = {"harnessTabId": harness_id, "format": image_format,
                               "quality": quality, "layout": layout.to_wire()}
    if settle_ms is not None:
        capture["settleMs"] = settle_ms
    response = await calls.request("viewports.capture", capture, timeout=CAPTURE_TIMEOUT)
    err = calls.error_of(response)
    if err:
        if calls.site_access_code(response):
            # Safari refused access: the text says the user must act first, so no "call it
            # again" is glued on. A tab the extension closed is still forgotten.
            if error_details(response).get("closed") is True:
                calls.harness_tabs.forget(key, harness_id)
            return fail(f"Error capturing viewports: {err}")
        source = prep.get("sourceTabId") if isinstance(prep.get("sourceTabId"), int) else tab_id
        again = example_call(source, _sizes_of(loaded))
        if error_details(response).get("closed") is True:
            # With the keep setting off a failed capture closes the tab too.
            calls.harness_tabs.forget(key, harness_id)
            return fail(f"Error capturing viewports: {_sentence(err)} The viewport tab was closed "
                        f"(Options > Advanced keeps it); call {again} again.")
        if is_not_a_harness(response, err):
            # The tab is gone (the user closed it, the extension restarted): say so, and give the
            # call that builds it again, with the source tab and the sizes it held.
            calls.harness_tabs.forget(key, harness_id)
            return fail(f"Error capturing viewports: {_sentence(err)} The viewport tab is gone; build it "
                        f"again with {again}")
        return fail(f"Error capturing viewports: {_sentence(err)} Viewport tab {harness_id} is still open; "
                    f"page_screenshot(tab_id={harness_id}) tries again.")
    result = response["data"]
    result_warnings = [str(w) for w in result.get("warnings") or []]
    _forget(calls, key, list(closed_tab_ids(result_warnings)))
    if result.get("closed"):
        _forget(calls, key, [harness_id])
    data_url = result.get("dataUrl", "")
    if not data_url or "base64," not in data_url:
        return fail("No screenshot data received (method=viewports)")
    header, b64 = data_url.split("base64,", 1)
    shown_format = result.get("format", image_format)
    mime = header[5:].rstrip(";") or f"image/{shown_format}"
    try:
        raw = base64.b64decode(b64)
    except Exception as e:
        return fail(f"Screenshot decode failed: {e}")
    if len(loaded) < len(frames):
        degrade("viewport_failed", tool="page_screenshot",
                failed=[str(f.get("label")) for f in frames if not f.get("ok")])
    text = screenshot_text(prep, frames, layout, result, image_format=shown_format,
                           image_bytes=len(raw), full_page=full_page, cuts=cuts)
    return CallToolResult(content=[TextContent(type="text", text=text),
                                   ImageContent(type="image", data=b64, mime_type=mime)])

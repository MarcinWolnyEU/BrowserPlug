"""The server half of multi-viewport screenshots and gestures.

`page_screenshot(viewports=...)` with its two wire calls, the harness tab it leaves behind
(a follow-up screenshot, the frame_id hint on the page tools), the mirrored `page_act` reply,
the gesture verbs' check and report, and the inner viewport in the ordinary screenshot and
`tabs(action="window")` replies. A recording double stands in for the extension; the
extension's own half is tested in tests/js.
"""

import threading
from types import SimpleNamespace

import pytest

import test_imports  # noqa: F401  (path setup)
from facade_double import FacadeDouble
from server.tools import tool_outcome
from server.tools import viewport_shot
from server.tools.act import MAX_MIRRORED_CALL_SECONDS, ActStep, format_act_result, plan_act
from server.tools.gesture_steps import PLAIN_TOUCH_NOTE, gesture_step_error, pinch_scale
from server.tools.mcp_tools import BrowserPlugTools
from server.tools.page import screenshot_summary
from server.tools.response_hints import watch_hint
from server.tools.validation import act_steps_error
from server.tools.viewport_registry import Harness, HarnessFrame, HarnessRegistry, frames_of
from server.tools.viewport_reply import (CLOSED_NOTE, TOUCH_NOTE, closed_tab_ids, effective_frames,
                                         format_mirrored, window_viewport_text)
from server.tools.viewport_shot import harness_note
from server.tools.viewport_spec import example_call

PNG_B64 = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDw"
           "AChwGA60e6kgAAAABJRU5ErkJggg==")
PNG_URL = f"data:image/png;base64,{PNG_B64}"


class Rec(FacadeDouble):
    """Answers each wire action from `responses` (a reply, or a function of the request)."""

    def __init__(self):
        super().__init__()
        self.sent = []
        self.timeouts = []
        self.responses = {}

    async def send_request_and_wait(self, request, timeout=30.0, browser=None):
        self.sent.append(request)
        self.timeouts.append(timeout)
        reply = self.responses.get(request["action"])
        if reply is None:
            return {"type": "response", "data": {"ok": True}}
        return reply(request) if callable(reply) else reply

    def actions(self):
        return [r["action"] for r in self.sent]


def ok(data):
    return {"type": "response", "data": data}


def error(code, message, **details):
    """An extension's error frame, as `sendError` in background.js builds it: the extras of
    the failure (`frames`, `closed`, `harness`...) are in `data.details`, not beside the code."""
    return {"id": "req-1", "type": "error", "action": "",
            "data": {"code": code, "message": message, "details": details},
            "timestamp": "2026-12-08T12:00:00.000Z"}


def frame(index, label, w, h, *, touch=False, frame_id=None, good=True, content=2498, **extra):
    data = {"index": index, "label": label, "w": w, "h": h, "touch": touch,
            "frameId": frame_id, "ok": good, "url": "https://example.com/"}
    if good:
        data["viewport"] = {"w": w, "h": h, "dpr": 1.25}
        data["contentHeight"] = content
    data.update(extra)
    return data


def prepared(frames, harness=31, source=12):
    return ok({"harnessTabId": harness, "sourceTabId": source, "sourceUrl": "https://example.com/",
               "reused": False, "frames": frames})


def captured(**extra):
    return ok({"dataUrl": PNG_URL, "format": "png", "warnings": [], "closed": False, **extra})


THREE = [frame(0, "A", 375, 812, touch=True, frame_id=7),
         frame(1, "B", 768, 1024, frame_id=9),
         frame(2, "C", 1280, 800, frame_id=11)]


@pytest.fixture
def rec():
    r = Rec()
    r.responses["viewports.prepare"] = prepared(THREE)
    r.responses["viewports.capture"] = captured()
    return r


@pytest.fixture
def tools(rec):
    return BrowserPlugTools(rec)


async def run(tools, name, **kwargs):
    """(result, recorded outcome) of one tool call."""
    fn = (await tools.mcp.get_tool(name)).fn
    tool_outcome.arm()
    out = await fn(**kwargs)
    return out, tool_outcome.read()


def text_of(result):
    return next(b.text for b in result.content if b.type == "text")


def kinds(outcome):
    return [d["kind"] for d in (outcome or {}).get("degraded", [])]


SIZES = ["375x812@touch", "768x1024", "1280"]
# What a call to copy names when the server does not know the caller's tab id.
PH = "<your tab's id>"


# =============================================================================
# page_screenshot(viewports=...)
# =============================================================================

@pytest.mark.asyncio
async def test_prepare_then_tiling_then_capture(tools, rec):
    result, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert rec.actions() == ["viewports.prepare", "viewports.capture"]
    assert rec.sent[0]["data"] == {
        "viewports": [{"w": 375, "h": 812, "touch": True}, {"w": 768, "h": 1024, "touch": False},
                      {"w": 1280, "h": 800, "touch": False}],
        "fullPage": False, "tabId": 12}
    capture = rec.sent[1]["data"]
    assert capture["harnessTabId"] == 31 and capture["format"] == "png" and capture["quality"] == 90
    layout = capture["layout"]
    assert [t["index"] for t in layout["tiles"]] == [0, 1, 2]
    assert 0 < layout["scale"] <= 1 and layout["width"] <= 1600 and layout["height"] <= 1600
    assert [t["caption"]["text"] for t in layout["tiles"]] == ["A 375x812 touch", "B 768x1024",
                                                                "C 1280x800"]
    assert rec.timeouts == [90.0, 90.0]
    kinds_of_blocks = [b.type for b in result.content]
    assert kinds_of_blocks == ["text", "image"]
    image = result.content[1]
    assert image.data == PNG_B64 and image.mime_type == "image/png"
    assert not (outcome or {}).get("failed")


@pytest.mark.asyncio
async def test_the_summary_names_each_viewport_and_the_harness(tools, rec):
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    lines = text_of(result).split("\n")
    assert lines[0].startswith("Screenshot (viewports, png, 70 bytes); image ")
    assert lines[0].endswith("; source tab 12 https://example.com/")
    layout = rec.sent[1]["data"]["layout"]
    tile_a = layout["tiles"][0]
    first = tile_a["segments"][0]
    assert lines[1].startswith(
        f"A 375x812 touch: tile at {first['dstX']},{first['dstY']} size ")
    assert ", frame_id 7, viewport 375x812 @1.25x, page 375x2498" in lines[1]
    assert lines[2].startswith("B 768x1024: tile at ")
    assert "frame_id 9, viewport 768x1024 @1.25x" in lines[2]
    use = next(line for line in lines if line.startswith("Viewport tab 31 holds the frames."))
    assert ('page_act(steps=[{"action": "tap", "target": "Menu"}], tab_id=31, frame_id=7) acts '
            "in one viewport; without frame_id the steps run in every viewport." in use)
    assert "page_screenshot(tab_id=31) shoots them all again" in use
    assert 'tabs(action="close", tab_id=31)' in use
    assert lines.count(TOUCH_NOTE) == 1


@pytest.mark.asyncio
async def test_without_a_touch_frame_the_example_clicks_and_no_touch_note(tools, rec):
    rec.responses["viewports.prepare"] = prepared([frame(0, "A", 1280, 800, frame_id=7)])
    result, _ = await run(tools, "page_screenshot", viewports=[1280])
    text = text_of(result)
    assert '{"action": "click", "target": "Menu"}' in text
    assert TOUCH_NOTE not in text
    assert "tabId" not in rec.sent[0]["data"]


@pytest.mark.asyncio
async def test_options_ride_both_calls(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES, full_page=True,
              format="jpeg", quality=60, settle_ms=0)
    prepare, capture = rec.sent[0]["data"], rec.sent[1]["data"]
    assert prepare["fullPage"] is True and prepare["settleMs"] == 0
    assert capture["format"] == "jpeg" and capture["quality"] == 60 and capture["settleMs"] == 0
    # full_page: the page height decides each tile's height, and tall pages are cut in columns
    heights = {t["index"]: sum(s["srcH"] for s in t["segments"]) for t in capture["layout"]["tiles"]}
    assert heights == {0: 2498, 1: 2498, 2: 2498}


@pytest.mark.asyncio
async def test_a_viewport_only_shot_uses_the_frame_height(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    heights = {t["index"]: sum(s["srcH"] for s in t["segments"])
               for t in rec.sent[1]["data"]["layout"]["tiles"]}
    assert heights == {0: 812, 1: 1024, 2: 800}


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", [["abc"], [100], [], ["375x812"] * 9, "375x812"])
async def test_a_bad_list_is_refused_before_the_wire(tools, rec, bad):
    out, outcome = await run(tools, "page_screenshot", viewports=bad)
    assert out.startswith("Error:") and out.endswith(example_call())
    assert example_call() == ("page_screenshot(tab_id=<your tab's id>, "
                              'viewports=["375x812", "768x1024", "1280"])')
    assert rec.sent == []
    assert outcome["code"] == "INVALID_ARGUMENT"
    # the caller's own tab id goes into the call it is told to copy
    out, _ = await run(tools, "page_screenshot", tab_id=7, viewports=bad)
    assert out.endswith(example_call(7)) and "tab_id=7," in out


@pytest.mark.asyncio
async def test_a_selector_cannot_be_combined(tools, rec):
    out, outcome = await run(tools, "page_screenshot", viewports=SIZES, selector="#card")
    assert out.startswith("Error: selector and viewports cannot be combined")
    assert rec.sent == [] and outcome["code"] == "INVALID_ARGUMENT"


@pytest.mark.asyncio
async def test_viewports_is_the_last_parameter_and_an_array_of_strings_or_ints(tools):
    shot = await tools.mcp.get_tool("page_screenshot")
    props = shot.parameters["properties"]
    assert list(props)[-1] == "viewports"
    assert props["viewports"]["type"] == "array"
    assert props["viewports"]["items"]["anyOf"] == [{"type": "string"}, {"type": "integer"}]
    assert "viewports" not in shot.parameters.get("required", [])


@pytest.mark.asyncio
async def test_one_frame_that_did_not_load_is_reported_and_left_out(tools, rec):
    frames = [THREE[0], THREE[1],
              frame(2, "C", 1280, 800, good=False,
                    error="refused to be framed (X-Frame-Options: DENY)")]
    rec.responses["viewports.prepare"] = prepared(frames)
    result, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert "C 1280x800: not captured: refused to be framed (X-Frame-Options: DENY)" in text_of(result)
    assert [t["index"] for t in rec.sent[1]["data"]["layout"]["tiles"]] == [0, 1]
    assert not outcome.get("failed")
    assert kinds(outcome) == ["viewport_failed"]


@pytest.mark.asyncio
async def test_when_every_frame_failed_the_call_fails_with_the_causes(tools, rec):
    rec.responses["viewports.prepare"] = prepared([
        frame(0, "A", 375, 812, good=False, error="load timed out after 15 s"),
        frame(1, "B", 768, 1024, good=False, error="navigated cross-origin to https://other.test/")])
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=["375x812", "768x1024"])
    assert out.split("\n") == [
        "Error: no viewport loaded, so there is nothing to capture.",
        "A 375x812: load timed out after 15 s",
        "B 768x1024: navigated cross-origin to https://other.test/"]
    assert rec.actions() == ["viewports.prepare"]
    assert outcome["failed"] and outcome["code"] == "PAGE_ERROR"


@pytest.mark.asyncio
async def test_an_error_from_prepare_is_a_failure(tools, rec):
    rec.responses["viewports.prepare"] = {
        "type": "error", "data": {"code": "VIEWPORT_SOURCE_UNSUPPORTED",
                                  "message": "viewports need an http(s) page, this tab is about:blank",
                                  "details": {}}}
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert out.startswith("Error preparing viewports: ") and "about:blank" in out
    assert outcome["failed"]
    assert rec.actions() == ["viewports.prepare"]


@pytest.mark.asyncio
async def test_an_error_from_capture_names_the_open_harness(tools, rec):
    rec.responses["viewports.capture"] = error("VIEWPORT_STALLED", "capture stalled")
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert out.startswith("Error capturing viewports: capture stalled")
    assert "Viewport tab 31 is still open; page_screenshot(tab_id=31) tries again." in out
    assert outcome["failed"]


@pytest.mark.asyncio
async def test_a_reply_without_image_data_fails(tools, rec):
    rec.responses["viewports.capture"] = ok({"format": "png"})
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert out == "No screenshot data received (method=viewports)" and outcome["failed"]


@pytest.mark.asyncio
async def test_a_closed_harness_is_said_instead_of_how_to_use_it(tools, rec):
    rec.responses["viewports.capture"] = captured(closed=True)
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    text = text_of(result)
    assert CLOSED_NOTE in text and "Viewport tab 31 holds" not in text
    assert CLOSED_NOTE == "viewport tab closed (Options > Advanced keeps it)"


@pytest.mark.asyncio
async def test_capture_warnings_and_cut_pages_are_noted(tools, rec):
    rec.responses["viewports.prepare"] = prepared([frame(0, "A", 375, 812, frame_id=7, content=30000)])
    rec.responses["viewports.capture"] = captured(warnings=["frame A painted late"])
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=[375], full_page=True)
    text = text_of(result)
    assert "NOTE: frame A painted late" in text
    assert "NOTE: page A is taller than 20000 px; the picture stops there." in text


@pytest.mark.asyncio
async def test_a_tiny_scale_says_how_to_get_a_sharper_picture(tools, rec):
    rec.responses["viewports.prepare"] = prepared(
        [frame(i, "ABCDEFGH"[i], 375 + 200 * i, 812, frame_id=7 + i, content=20000) for i in range(8)])
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=[375] * 8, full_page=True)
    text = text_of(result)
    assert "NOTE: scale 0." in text and "shrunk to fit 1600 px; fewer sizes, or full_page=false," in text


# =============================================================================
# the harness tab afterwards
# =============================================================================

@pytest.mark.asyncio
async def test_a_screenshot_of_a_known_harness_reshoots_its_frames(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.sent.clear()
    result, _ = await run(tools, "page_screenshot", tab_id=31, full_page=True)
    assert rec.actions() == ["viewports.prepare", "viewports.capture"]
    assert rec.sent[0]["data"] == {"viewports": [], "fullPage": True, "tabId": 31}
    assert rec.sent[1]["data"]["harnessTabId"] == 31
    assert text_of(result).startswith("Screenshot (viewports, png")


@pytest.mark.asyncio
async def test_new_sizes_for_a_known_harness_rebuild_it(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.sent.clear()
    await run(tools, "page_screenshot", tab_id=31, viewports=["320x640"])
    assert rec.sent[0]["data"] == {"viewports": [{"w": 320, "h": 640, "touch": False}],
                                   "fullPage": False, "tabId": 31}


@pytest.mark.asyncio
async def test_a_selector_or_another_tab_takes_the_ordinary_path(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.sent.clear()
    rec.responses["tabs.screenshot"] = ok({"dataUrl": PNG_URL, "format": "png"})
    await run(tools, "page_screenshot", tab_id=31, selector="#card")
    await run(tools, "page_screenshot", tab_id=12)
    await run(tools, "page_screenshot")
    assert rec.actions() == ["tabs.screenshot"] * 3


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["NOT_A_VIEWPORT_TAB", "STALE_TAB"])
async def test_a_prepare_that_says_the_tab_is_gone_drops_the_harness(tools, rec, code):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.sent.clear()
    rec.responses["viewports.prepare"] = error(code, "Tab 31 is not there")
    rec.responses["tabs.screenshot"] = ok({"dataUrl": PNG_URL, "format": "png"})
    await run(tools, "page_screenshot", tab_id=31)
    assert len(tools.calls.harness_tabs) == 0
    assert rec.actions() == ["viewports.prepare", "tabs.screenshot"]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [
    error("VIEWPORT_STALLED", "the multi-size screenshot setup did not answer within 45 s"),
    error("VIEWPORT_HARNESS_FAILED", "the viewport tab could not be built"),
    {"error": "Request timed out after 90.0s"},
    error("CAPTURE_ERROR", "No tab with id 31"),                          # no code the server reads
])
async def test_a_transient_prepare_error_keeps_the_harness(tools, rec, failure):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.responses["viewports.prepare"] = failure
    out, outcome = await run(tools, "page_screenshot", tab_id=31)
    assert out.startswith("Error preparing viewports") and outcome["failed"]
    assert len(tools.calls.harness_tabs) == 1                  # the next call may still reshoot it
    assert rec.actions()[-1] == "viewports.prepare"             # and no ordinary shot was taken


@pytest.mark.asyncio
async def test_an_extension_that_flags_a_harness_sends_the_shot_through_the_viewports(tools, rec):
    # a server that never saw the harness (restarted): the extension may say so itself
    rec.responses["tabs.screenshot"] = ok({"harness": True})
    result, _ = await run(tools, "page_screenshot", tab_id=31)
    assert rec.actions() == ["tabs.screenshot", "viewports.prepare", "viewports.capture"]
    assert rec.sent[1]["data"] == {"viewports": [], "fullPage": False, "tabId": 31}
    assert text_of(result).startswith("Screenshot (viewports, png")


@pytest.mark.asyncio
async def test_the_page_tools_name_the_viewport_frames_on_the_harness(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.responses["content.read"] = ok({"ok": True, "format": "markdown", "url": "u", "title": "t",
                                        "totalChars": 2, "content": "hi", "offset": 0})
    rec.responses["content.snapshot"] = ok({"ok": True, "elements": [], "url": "u", "title": "t"})
    rec.responses["content.execute_script"] = ok({"result": 1, "url": "u"})
    calls = {"page_read": "page_read(tab_id=31, frame_id=7)",
             "page_snapshot": "page_snapshot(tab_id=31, frame_id=7)",
             "page_eval": 'page_eval(code="document.title", tab_id=31, frame_id=7)'}

    def hint(name):
        return ("Viewport tab 31 holds: A 375x812 touch frame_id=7, B 768x1024 frame_id=9, "
                f"C 1280x800 frame_id=11. Reach one with {calls[name]}; page_act without "
                "frame_id runs in all of them; page_screenshot(tab_id=31) shoots them all.")

    for name, kwargs in (("page_read", {}), ("page_snapshot", {}), ("page_eval", {"code": "1"})):
        out, _ = await run(tools, name, tab_id=31, **kwargs)
        assert out.endswith("\n" + hint(name)), (name, out)
        # inside a frame, or on another tab, the line has no business being there
        out, _ = await run(tools, name, tab_id=31, frame_id=7, **kwargs)
        assert "Viewport tab" not in out, name
        out, _ = await run(tools, name, tab_id=12, **kwargs)
        assert "Viewport tab" not in out, name
        out, _ = await run(tools, name, **kwargs)
        assert "Viewport tab" not in out, name


@pytest.mark.asyncio
async def test_no_hint_before_a_harness_has_been_seen(tools, rec):
    rec.responses["content.execute_script"] = ok({"result": 1, "url": "u"})
    out, _ = await run(tools, "page_eval", tab_id=31, code="1")
    assert "Viewport tab" not in out


def test_the_registry_is_per_browser_and_bounded():
    reg = HarnessRegistry()
    harness = Harness(12, (HarnessFrame(0, "A", 375, 812, False, 7),))
    reg.remember("b1", 31, harness)
    assert reg.get("b1", 31) is harness
    assert reg.get("b2", 31) is None and reg.get("b1", 32) is None and reg.get("b1", None) is None
    reg.forget("b1", 31)
    assert reg.get("b1", 31) is None
    for tab in range(100, 140):
        reg.remember("b1", tab, harness)
    assert reg.get("b1", 100) is None and reg.get("b1", 139) is harness


def test_only_loaded_frames_with_an_id_are_remembered():
    data = {"frames": [frame(0, "A", 375, 812, frame_id=7), frame(1, "B", 768, 1024, good=False),
                       frame(2, "C", 1280, 800, frame_id=None), "junk"]}
    assert frames_of(data) == (HarnessFrame(0, "A", 375, 812, False, 7),)


# =============================================================================
# page_act on a harness tab: mirrored
# =============================================================================

def tap_result(delta=3, **extra):
    return {"step": 0, "stepAction": "tap", "ok": True, "tapped": True,
            "target": {"ref": "e5", "role": "button", "name": "Menu"}, "domChanged": True,
            "nodeDelta": delta, "nodesBefore": 100, "nodesAfter": 100 + delta, **extra}


def section(index, label, w, h, frame_id, result):
    return {"index": index, "label": label, "w": w, "h": h, "frameId": frame_id, "result": result}


def batch(*results, ok_=True):
    return {"ok": ok_, "completedSteps": len(results), "totalSteps": len(results),
            "results": list(results)}


@pytest.mark.asyncio
async def test_page_act_without_frame_id_reports_one_section_per_viewport(tools, rec):
    rec.responses["content.act"] = ok({"mirrored": [
        section(0, "A", 375, 812, 7, batch(tap_result(3))),
        section(1, "B", 768, 1024, 9, batch(tap_result(0, domChanged=False,
                                                       notes=["synthetic gestures reach page scripts only; "
                                                              "they do not scroll or zoom the page natively"]))),
    ]})
    steps = [{"action": "tap", "target": "Menu"}]
    out, outcome = await run(tools, "page_act", steps=steps, tab_id=31)
    assert out.split("\n\n")[0].split("\n") == [
        "Viewport A 375x812 (frame_id 7):",
        "OK: 1/1 steps completed",
        'Step 0 tap: ok — e5 button "Menu"; +3 element nodes (100 -> 103)']
    second = out.split("\n\n")[1].split("\n")
    assert second[0] == "Viewport B 768x1024 (frame_id 9):"
    assert second[2].startswith("Step 0 tap: ok")
    assert second[3] == ("  note: synthetic gestures reach page scripts only; they do not scroll "
                         "or zoom the page natively")
    assert not (outcome or {}).get("failed") and not kinds(outcome)
    assert "mirrored" not in rec.sent[0]["data"]


@pytest.mark.asyncio
async def test_a_mirrored_failure_everywhere_fails_and_a_partial_one_degrades(tools, rec):
    bad = batch({"step": 0, "stepAction": "tap", "ok": False, "error": "No element matched"},
                ok_=False)
    bad["completedSteps"] = 0
    rec.responses["content.act"] = ok({"mirrored": [section(0, "A", 375, 812, 7, bad),
                                                    section(1, "B", 768, 1024, 9, bad)]})
    steps = [{"action": "tap", "target": "Menu"}]
    out, outcome = await run(tools, "page_act", steps=steps, tab_id=31)
    assert out.count("FAILED: 0/1 steps completed") == 2
    assert outcome["failed"] and outcome["code"] == "PAGE_ERROR"

    rec.responses["content.act"] = ok({"mirrored": [
        section(0, "A", 375, 812, 7, batch(tap_result())), section(1, "B", 768, 1024, 9, bad)]})
    out, outcome = await run(tools, "page_act", steps=steps, tab_id=31)
    assert not outcome.get("failed") and kinds(outcome) == ["partial_steps"]
    assert "Viewport B 768x1024 (frame_id 9):\nFAILED: 0/1 steps completed" in out


@pytest.mark.asyncio
async def test_a_viewport_with_no_result_is_a_failed_section(tools, rec):
    rec.responses["content.act"] = ok({"mirrored": [
        section(0, "A", 375, 812, 7, batch(tap_result())),
        {"index": 1, "label": "B", "w": 768, "h": 1024, "frameId": 9,
         "error": "the frame navigated away"}]})
    out, _ = await run(tools, "page_act", steps=[{"action": "tap", "target": "Menu"}], tab_id=31)
    assert "Viewport B 768x1024 (frame_id 9):\nFAILED: the frame navigated away" in out


def test_a_hint_every_section_repeats_is_printed_once():
    def section_for(label, frame_id):
        res = {"step": 0, "stepAction": "click", "ok": True, "target": {"ref": "e5", "role": "button",
               "name": "Save"}, "domChanged": True}
        return section(0, label, 375, 812, frame_id, batch(res))
    text, all_ok, done, sent = format_mirrored(
        [section_for("A", 7), section_for("B", 9)], [{"action": "click", "target": "Save"}])
    assert all_ok and (done, sent) == (2, 2)
    assert text.count('HINT: add "watch"') == 1


@pytest.mark.asyncio
async def test_the_mirrored_budget_covers_every_frame(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.responses["content.act"] = ok(batch(tap_result()))
    steps = [{"action": "wait", "timeout_ms": 5000, "target": "#x"}]
    await run(tools, "page_act", steps=steps, tab_id=31)
    mirrored_timeout, mirrored_budget = rec.timeouts[-1], rec.sent[-1]["data"]["budgetMs"]
    await run(tools, "page_act", steps=steps, tab_id=31, frame_id=7)
    single_timeout, single_budget = rec.timeouts[-1], rec.sent[-1]["data"]["budgetMs"]
    await run(tools, "page_act", steps=steps, tab_id=12)
    assert rec.timeouts[-1] == single_timeout
    assert single_timeout == 25.0 and mirrored_timeout == 35.0       # 20 s + 5 s per frame
    assert single_budget == 21000 and mirrored_budget == 31000


def test_plan_act_takes_the_frame_count_and_defaults_to_one():
    steps = [ActStep(action="wait", target="#x", timeout_ms=5000)]
    assert plan_act(steps, 1, None)[1] == 25.0
    assert plan_act(steps, 1, None, mirror_frames=3)[1] == 35.0
    assert plan_act(steps, 1, None, mirror_frames=0)[1] == 25.0


# =============================================================================
# gesture steps: the check before the wire
# =============================================================================

@pytest.mark.parametrize("step, fragment, call", [
    ({"action": "tap"}, "step 0 tap needs a target",
     'page_act(steps=[{"action": "tap", "target": "e12"}], tab_id=' + PH + ')'),
    ({"action": "tap", "target": "  "}, "step 0 tap needs a target", None),
    ({"action": "drag", "target": "e12"}, "step 0 drag needs a value, where to",
     'page_act(steps=[{"action": "drag", "target": "e12", "value": "e30"}], tab_id=' + PH + ')'),
    ({"action": "drag", "value": "e30"}, "step 0 drag needs a target", None),
    ({"action": "swipe", "target": "e12", "value": 5}, "step 0 swipe needs a value",
     'page_act(steps=[{"action": "swipe", "target": "e12", "value": "-300,+0"}], tab_id=' + PH + ')'),
    ({"action": "pinch", "target": "e12"}, "pinch needs value, a scale factor above 0 (2 spreads the fingers to twice the distance, 0.5 brings them to half); none was given",
     'page_act(steps=[{"action": "pinch", "target": "e12", "value": 2}], tab_id=' + PH + ')'),
    ({"action": "pinch", "target": "e12", "value": 0}, "got 0", None),
    ({"action": "pinch", "target": "e12", "value": "-2"}, "got '-2'", None),
    ({"action": "pinch", "target": "e12", "value": "big"}, "got 'big'", None),
    ({"action": "pinch", "target": "e12", "value": True}, "got True", None),
])
def test_a_gesture_that_cannot_run_is_refused_with_a_call_to_copy(step, fragment, call):
    err = act_steps_error([dict(step)])
    assert fragment in err
    if call:
        assert err.endswith("A correct call: " + call)
        # with the caller's own tab id the example uses it
        assert act_steps_error([dict(step)], 5).endswith(call.replace(PH, "5"))
    # the index names the step: the click ahead of it is step 0
    assert act_steps_error([{"action": "click", "target": "Save"}, dict(step)]).startswith(
        "Error: step 1 ")


@pytest.mark.parametrize("step", [
    {"action": "tap", "target": "e12"},
    {"action": "TAP", "target": "Menu"},
    {"action": "drag", "target": "e12", "value": "e30"},
    {"action": "drag", "target": "#card", "value": "-40,+300"},
    {"action": "swipe", "target": "e12", "value": "+0,-200"},
    {"action": "pinch", "target": "e12", "value": 2},
    {"action": "pinch", "target": "e12", "value": 0.5},
    {"action": "pinch", "target": "e12", "value": "0.5"},
    {"action": "pinch", "target": "e12", "value": ".5"},
    {"action": "click", "target": "Save"},
    {"action": "wait", "timeout_ms": 100},
])
def test_valid_gesture_steps_pass(step):
    assert act_steps_error([step]) is None
    assert gesture_step_error(0, step["action"], step.get("target"), step.get("value")) is None


def test_the_gesture_examples_are_themselves_valid():
    for action, value in (("tap", None), ("drag", "e30"), ("swipe", "-300,+0"), ("pinch", 2)):
        step = {"action": action, "target": "e12", **({} if value is None else {"value": value})}
        assert act_steps_error([step]) is None


def test_pinch_scale_reads_numbers_and_numeric_text():
    assert pinch_scale(2) == 2 and pinch_scale(0.5) == 0.5 and pinch_scale(" 1.5 ") == 1.5
    for bad in (0, -1, "0", "-1", "x2", "", None, True, float("inf"), float("nan"), [2]):
        assert pinch_scale(bad) is None


def test_a_fractional_pinch_scale_survives_the_step_model():
    step = ActStep.model_validate({"action": "pinch", "target": "e12", "value": 0.5})
    assert step.value == "0.5"
    assert ActStep.model_validate({"action": "pinch", "target": "e12", "value": 2}).value == 2
    # other verbs keep refusing a float they cannot use
    with pytest.raises(ValueError):
        ActStep.model_validate({"action": "fill", "target": "#q", "value": 0.5})


@pytest.mark.asyncio
async def test_page_act_refuses_a_bad_gesture_before_anything_runs(tools, rec):
    out, outcome = await run(tools, "page_act", steps=[
        {"action": "click", "target": "Save"}, {"action": "drag", "target": "e12"}], tab_id=5)
    assert out.startswith("Error: step 1 drag needs a value")
    assert rec.sent == [] and outcome["code"] == "INVALID_ARGUMENT"


@pytest.mark.asyncio
async def test_the_step_fields_list_the_new_verbs(tools):
    act = await tools.mcp.get_tool("page_act")
    step = act.parameters["properties"]["steps"]["items"]["properties"]
    assert step["action"]["description"].endswith("wait, tap, drag, swipe or pinch")
    assert "drag, swipe:" in step["value"]["description"]
    assert "pinch:" in step["value"]["description"]


# =============================================================================
# gesture steps: the report
# =============================================================================

def report(*results):
    return format_act_result(batch(*results), [{"action": r.get("stepAction")} for r in results])[0]


def test_a_drag_says_how_far_to_what_and_whether_it_dropped():
    res = {"step": 0, "stepAction": "drag", "ok": True, "dragged": True,
           "target": {"ref": "e12", "role": "listitem", "name": "Task"},
           "moved": {"dx": 0, "dy": 300}, "to": {"ref": "e30", "role": "list", "name": "Done"},
           "dnd": {"dropped": True}, "domChanged": True, "nodeDelta": 0, "effect": "rerendered",
           "nodesAdded": 1, "nodesRemoved": 1}
    line = report(res).split("\n")[1]
    assert line.startswith('Step 0 drag: ok — e12 listitem "Task"; dragged +0,+300 to e30; dropped;')
    res["dnd"] = {"dropped": False}
    res["notes"] = ["the source is draggable and drag events were sent, but the destination did "
                    "not cancel dragover, so no drop event was sent"]
    lines = report(res).split("\n")
    assert "dragged +0,+300 to e30; not dropped" in lines[1]
    assert lines[2].startswith("  note: the source is draggable")


def test_a_swipe_with_an_offset_and_a_pinch_get_compact_lines():
    swipe = {"step": 0, "stepAction": "swipe", "ok": True, "swiped": True,
             "target": {"ref": "e7", "role": "region", "name": "Carousel"}, "moved": {"dx": -300, "dy": 0},
             "domChanged": True, "nodeDelta": 2, "nodesBefore": 10, "nodesAfter": 12}
    pinch = {"step": 1, "stepAction": "pinch", "ok": True, "pinched": True,
             "target": {"ref": "e8", "role": "img", "name": "Map"},
             "pinch": {"from": 100, "to": 200, "scale": 2}, "domChanged": True,
             "nodeDelta": 0, "effect": "rerendered"}
    lines = report(swipe, pinch).split("\n")
    assert 'swiped -300,+0;' in lines[1] and "dragged" not in lines[1]
    assert "pinched 100->200 px (scale 2)" in lines[2]


def test_a_tap_on_a_toggle_reports_the_control_like_a_click():
    res = {"step": 0, "stepAction": "tap", "ok": True, "tapped": True,
           "target": {"ref": "e4", "role": "checkbox", "name": "Agree"},
           "control": {"ref": "e4", "kind": "native", "checked": True, "checkedBefore": False},
           "domChanged": False}
    assert "control e4 is now checked (was unchecked)" in report(res)


def test_the_plain_event_note_is_printed_once_per_reply():
    def tap(step):
        return {"step": step, "stepAction": "tap", "ok": True, "tapped": True, "domChanged": True,
                "nodeDelta": 1, "nodesBefore": 1, "nodesAfter": 2, "touchEvents": "plain",
                "target": {"ref": "e1", "role": "button", "name": "Go"},
                "notes": [PLAIN_TOUCH_NOTE]}
    text = report(tap(0), tap(1), tap(2))
    assert text.count("note: " + PLAIN_TOUCH_NOTE) == 1
    assert text.split("\n")[2] == "  note: " + PLAIN_TOUCH_NOTE
    assert PLAIN_TOUCH_NOTE == "touch events sent as plain Events (no TouchEvent in this browser)"


def test_the_plain_event_note_is_printed_once_across_mirrored_viewports():
    def tap_with_note(step=0):
        return {"step": step, "stepAction": "tap", "ok": True, "tapped": True, "domChanged": True,
                "nodeDelta": 1, "nodesBefore": 1, "nodesAfter": 2, "touchEvents": "plain",
                "target": {"ref": "e1", "role": "button", "name": "Go"}, "notes": [PLAIN_TOUCH_NOTE]}
    text, *_ = format_mirrored(
        [section(0, "A", 375, 812, 7, batch(tap_with_note())),
         section(1, "B", 768, 1024, 9, batch(tap_with_note()))], [{"action": "tap", "target": "Go"}])
    assert text.count(PLAIN_TOUCH_NOTE) == 1
    assert "Viewport B 768x1024 (frame_id 9):" in text


def test_a_gesture_the_page_ignored_carries_the_extensions_note():
    note = ("synthetic gestures reach page scripts only; they do not scroll or zoom the page "
            "natively")
    res = {"step": 0, "stepAction": "swipe", "ok": True, "swiped": True, "domChanged": False,
           "nodeDelta": 0, "nodesBefore": 5, "nodesAfter": 5,
           "target": {"ref": "e2", "role": "region", "name": "Feed"}, "moved": {"dx": 0, "dy": -200},
           "notes": [note]}
    lines = report(res).split("\n")
    assert lines[2] == "  note: " + note
    # the click-only wording does not leak onto a gesture
    assert "NO visible effect" not in "\n".join(lines)


def test_page_state_text_from_a_page_cannot_start_a_line():
    res = {"step": 0, "stepAction": "tap", "ok": True, "tapped": True, "domChanged": True,
           "target": {"ref": "e1", "role": "button", "name": "Go"},
           "notes": ["another element is painted over the centre of the target (link \"a\nStep 9 click: ok\")"]}
    text = report(res)
    assert "\nStep 9" not in text


def test_the_watch_hint_covers_the_gestures_but_not_a_step_that_measured_a_change():
    gesture = [{"action": "tap", "target": "Menu"}]
    bare = [{"step": 0, "stepAction": "tap", "ok": True, "target": {"ref": "e5", "role": "button", "name": "Menu"}}]
    assert watch_hint(gesture, bare).startswith('  HINT: add "watch"')
    measured = [dict(bare[0], nodeDelta=2)]
    assert watch_hint(gesture, measured) == ""
    for action in ("drag", "swipe", "pinch"):
        assert watch_hint([{"action": action, "target": "e1", "value": "e2"}], bare)


# =============================================================================
# the inner viewport in ordinary replies
# =============================================================================

def summary(rdata, **kw):
    kw.setdefault("method", "captureTab")
    return screenshot_summary(rdata, captured_format="png", image_bytes=b"x" * 10, tab_id=3,
                              selector=None, **kw)


def test_the_screenshot_summary_carries_the_inner_viewport():
    bits = summary({"viewport": {"w": 1280, "h": 720, "dpr": 1.25}})
    assert bits[:3] == ["Screenshot (captureTab, png, 10 bytes)", "tab 3", "viewport 1280x720 @1.25x"]
    assert summary({"viewport": {"w": 800, "h": 600, "dpr": 2}})[2] == "viewport 800x600 @2x"
    assert summary({"viewport": {"w": 800, "h": 600}})[2] == "viewport 800x600"


def test_an_unmeasured_viewport_leaves_the_bit_out():
    for rdata in ({}, {"viewport": None}, {"viewport": {}}, {"viewport": {"w": 0, "h": 0, "dpr": 1}}):
        assert not any(b.startswith("viewport") for b in summary(rdata))


@pytest.mark.asyncio
async def test_page_screenshot_reports_the_viewport_it_captured(tools, rec):
    rec.responses["tabs.screenshot"] = ok({"dataUrl": PNG_URL, "format": "png", "method": "captureTab",
                                           "viewport": {"w": 1280, "h": 720, "dpr": 1}})
    result, _ = await run(tools, "page_screenshot", tab_id=3)
    assert "; viewport 1280x720 @1x" in text_of(result)


@pytest.mark.asyncio
async def test_window_reply_keeps_its_prefix_and_adds_the_viewport(tools, rec):
    rec.responses["windows.update"] = ok({
        "window": {"state": "normal", "width": 1000, "height": 700},
        "viewport": {"w": 986, "h": 601, "dpr": 1}})
    out, _ = await run(tools, "tabs", action="window", window_id=10, width=1000, height=700)
    assert out == "Window 10 updated: state=normal, 1000x700\nviewport 986x601 @1x"


@pytest.mark.asyncio
async def test_a_clamped_window_says_so_and_points_at_viewports(tools, rec):
    rec.responses["windows.update"] = ok({
        "window": {"state": "normal", "width": 500, "height": 700},
        "viewport": {"w": 494, "h": 601, "dpr": 1, "tabId": 4}})
    out, _ = await run(tools, "tabs", action="window", window_id=10, width=375, height=700)
    assert out == (
        "Window 10 updated: state=normal, 500x700\n"
        "viewport 494x601 @1x (asked width 375; the browser's minimum window width). "
        'For an exact narrow viewport use page_screenshot(tab_id=4, viewports=["375x700"]).')


def test_window_viewport_text_cases():
    clamped = {"w": 494, "h": 601, "dpr": 1}
    outer = {"width": 500, "height": 700}
    assert window_viewport_text(None, 375, 700, None, outer) == ""
    assert window_viewport_text({}, 375, 700, None, outer) == ""
    assert window_viewport_text({"w": 0, "h": 0}, 375, 700, None, outer) == ""
    assert window_viewport_text(clamped, None, None, None, outer) == "\nviewport 494x601 @1x"
    # a viewport smaller than the window asked for is just the window's frame
    assert window_viewport_text({"w": 986, "h": 601}, 1000, 700, None,
                                {"width": 1000, "height": 700}) == "\nviewport 986x601"
    # no height asked: the default height for the width; no tab id known: the placeholder
    both_ask = window_viewport_text(clamped, 375, None, None, outer)
    assert both_ask.endswith('page_screenshot(tab_id=<your tab\'s id>, viewports=["375x812"]).')
    # both clamped
    both = window_viewport_text({"w": 494, "h": 601}, 375, 300, 4, {"width": 500, "height": 640})
    assert "(asked width 375 and height 300; the browser's minimum window size)" in both
    assert both.endswith('page_screenshot(tab_id=4, viewports=["375x300"]).')
    # height only: no width to name, so no call to copy
    tall = window_viewport_text({"w": 900, "h": 601}, 900, 300, None, {"width": 900, "height": 640})
    assert tall == "\nviewport 900x601 (asked height 300; the browser's minimum window height)"
    # a width the viewports parameter would refuse is not offered
    assert "page_screenshot" not in window_viewport_text({"w": 494, "h": 601}, 150, None, None, outer)


def test_the_minimum_window_is_named_only_when_the_outer_size_agrees():
    # the viewport is wider than asked, but the reply's own window is not (a resize still in
    # flight, a maximised window): the line states the viewport and claims no cause
    for window in ({"width": 375, "height": 700}, {"width": 300}, {}, None, "junk"):
        assert window_viewport_text({"w": 494, "h": 601, "dpr": 1}, 375, 700, 4, window) == \
            "\nviewport 494x601 @1x"
    assert "minimum window width" in window_viewport_text(
        {"w": 494, "h": 601, "dpr": 1}, 375, 700, 4, {"width": 500, "height": 700})


# =============================================================================
# review fixes: warnings, skipped viewports, the registry's lifetime, budgets, captions
# =============================================================================

class Routed(Rec):
    """A double whose browser has an identity, so a reconnect (a new socket) can be staged."""

    def __init__(self):
        super().__init__()
        self.browser = SimpleNamespace(instance_id="firefox-1", accepted_at=100.0,
                                       describe=lambda: "Firefox")

    def resolve_target_browser(self, client_key):
        return self.browser

    def live_browsers(self):
        return [self.browser]


@pytest.fixture
def routed():
    r = Routed()
    r.responses["viewports.prepare"] = prepared(THREE)
    r.responses["viewports.capture"] = captured()
    return r


@pytest.mark.asyncio
async def test_the_layout_is_planned_off_the_event_loop(tools, rec, monkeypatch):
    seen = []
    real = viewport_shot.plan_capped

    def spy(tiles):
        seen.append(threading.get_ident())
        return real(tiles)

    monkeypatch.setattr(viewport_shot, "plan_capped", spy)
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert len(seen) == 1 and seen[0] != threading.get_ident()


@pytest.mark.asyncio
async def test_every_warning_reaches_the_agent_once(tools, rec):
    frames = [dict(f) for f in THREE]
    frames[1]["warning"] = "the page had not fired its load event after 15 s"
    data = prepared(frames)
    data["data"]["warnings"] = ["a warning of its own",
                                "B: the page had not fired its load event after 15 s"]
    rec.responses["viewports.prepare"] = data
    rec.responses["viewports.capture"] = captured(
        warnings=["frame C painted late", "a warning of its own"])
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    text = text_of(result)
    lines = text.split("\n")
    # a frame's own warning sits on its line, and is not printed a second time as a NOTE
    assert "warning: the page had not fired its load event after 15 s" in next(
        ln for ln in lines if ln.startswith("B 768x1024:"))
    assert text.count("load event") == 1
    assert lines.count("NOTE: a warning of its own") == 1
    assert "NOTE: frame C painted late" in lines


@pytest.mark.asyncio
async def test_warnings_ride_a_failure_too(tools, rec):
    data = prepared([frame(0, "A", 375, 812, good=False, error="timed out")])
    data["data"]["warnings"] = ["touch emulation is unavailable, so @touch frames are plain: x"]
    data["data"]["harnessClosed"] = True
    rec.responses["viewports.prepare"] = data
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=["375x812@touch"])
    assert out.split("\n")[-1].startswith("NOTE: touch emulation is unavailable")
    assert outcome["failed"]


@pytest.mark.asyncio
async def test_touch_that_did_not_take_is_plain(tools, rec):
    frames = [frame(0, "A", 375, 812, touch=True, frame_id=7),
              frame(1, "B", 768, 1024, frame_id=9),
              frame(2, "C", 390, 844, touch=True, frame_id=11)]
    data = prepared(frames)
    data["data"]["warnings"] = ["touch emulation did not take effect in C (maxTouchPoints is "
                                "still 0 there), so those frames are plain"]
    rec.responses["viewports.prepare"] = data
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=["375@touch", 768, "390@touch"])
    text = text_of(result)
    lines = text.split("\n")
    assert next(ln for ln in lines if ln.startswith("A ")).startswith("A 375x812 touch:")
    assert next(ln for ln in lines if ln.startswith("C ")).startswith("C 390x844 (touch not applied):")
    assert lines.count(TOUCH_NOTE) == 1                      # A's faking did take effect
    captions = {t["index"]: t["caption"]["text"] for t in rec.sent[1]["data"]["layout"]["tiles"]}
    assert captions[0].startswith("A 375x812") and "touch" not in captions[2].split("(")[0]

    # nothing took: no touch note, no touch label, the example clicks
    data["data"]["warnings"] = ["touch emulation is unavailable, so @touch frames are plain: boom"]
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=["375@touch", 768, "390@touch"])
    text = text_of(result)
    assert TOUCH_NOTE not in text and " touch:" not in text
    assert '{"action": "click", "target": "Menu"}' in text and "(touch not applied)" in text
    # and the harness the server remembers lists them as plain
    hint = harness_note(rec_calls(tools), 31, None, "page_read")
    assert " touch " not in hint


def rec_calls(tools):
    return tools.calls


@pytest.mark.asyncio
async def test_a_skipped_viewport_is_named_with_its_reason(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    steps = [{"action": "tap", "target": "Menu"}]
    rec.responses["content.act"] = ok({
        "mirrored": [section(0, "A", 375, 812, 7, batch(tap_result()))],
        "skipped": [{"index": 1, "label": "B", "w": 768, "h": 1024, "frameId": 9,
                     "error": "the frame navigated to another origin"},
                    {"index": 2, "label": "C", "w": 1280, "h": 800, "error": "the frame never loaded"}]})
    out, outcome = await run(tools, "page_act", steps=steps, tab_id=31)
    assert "Viewport B 768x1024 (frame_id 9): skipped: the frame navigated to another origin" in out
    assert "Viewport C 1280x800: skipped: the frame never loaded" in out      # no frame_id: none printed
    assert "None" not in out
    assert not outcome.get("failed") and kinds(outcome) == ["partial_steps"]


@pytest.mark.asyncio
async def test_when_every_viewport_was_skipped_the_call_fails_with_the_reasons(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.responses["content.act"] = ok({"mirrored": [], "skipped": [
        {"index": 0, "label": "A", "w": 375, "h": 812, "frameId": 7, "error": "gone"},
        {"index": 1, "label": "B", "w": 768, "h": 1024, "frameId": 9, "error": "refused"}]})
    out, outcome = await run(tools, "page_act", steps=[{"action": "tap", "target": "Menu"}], tab_id=31)
    assert out == ("FAILED: no viewport ran the steps.\n\n"
                   "Viewport A 375x812 touch (frame_id 7): skipped: gone\n\n"
                   "Viewport B 768x1024 (frame_id 9): skipped: refused")
    assert outcome["failed"] and outcome["code"] == "PAGE_ERROR"
    # nothing skipped and nothing mirrored is no reply to hand back either
    rec.responses["content.act"] = ok({"mirrored": []})
    out, outcome = await run(tools, "page_act", steps=[{"action": "tap", "target": "Menu"}], tab_id=31)
    assert out == "FAILED: no viewport ran the steps." and outcome["failed"]


def test_format_mirrored_names_what_it_was_given():
    text, all_ok, done, sent = format_mirrored([], [{"action": "tap", "target": "x"}])
    assert (text, all_ok, done, sent) == ("FAILED: no viewport ran the steps.", False, 0, 1)


@pytest.mark.asyncio
async def test_a_closed_capture_forgets_the_harness(tools, rec):
    rec.responses["viewports.capture"] = captured(closed=True)
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert len(tools.calls.harness_tabs) == 0
    rec.sent.clear()
    rec.responses["tabs.screenshot"] = ok({"dataUrl": PNG_URL, "format": "png"})
    await run(tools, "page_screenshot", tab_id=31)
    assert rec.actions() == ["tabs.screenshot"]


@pytest.mark.asyncio
async def test_a_prepare_that_closed_its_own_harness_is_not_remembered(tools, rec):
    data = prepared([dict(f, ok=False, error="x") for f in THREE], harness=77)
    data["data"]["harnessClosed"] = True
    rec.responses["viewports.prepare"] = data
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert len(tools.calls.harness_tabs) == 0


@pytest.mark.asyncio
async def test_a_tab_the_extension_does_not_know_is_shot_as_an_ordinary_tab(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.sent.clear()
    rec.responses["viewports.prepare"] = error("NOT_A_VIEWPORT_TAB", "Tab 31 is not a viewport tab.")
    rec.responses["tabs.screenshot"] = ok({"dataUrl": PNG_URL, "format": "png", "method": "captureTab"})
    result, outcome = await run(tools, "page_screenshot", tab_id=31)
    assert rec.actions() == ["viewports.prepare", "tabs.screenshot"]
    assert text_of(result).startswith("Screenshot (captureTab, png")
    assert not (outcome or {}).get("failed")
    assert len(tools.calls.harness_tabs) == 0
    # and a read of that tab no longer carries the harness line
    rec.responses["content.read"] = ok({"ok": True, "format": "markdown", "url": "u", "title": "t",
                                        "totalChars": 2, "content": "hi", "offset": 0})
    out, _ = await run(tools, "page_read", tab_id=31)
    assert "Viewport tab" not in out


@pytest.mark.asyncio
async def test_asking_for_sizes_of_a_tab_that_is_not_a_harness_is_an_error(tools, rec):
    # `viewports` names a source tab, never a reshoot: no fall-through, the error is the answer
    rec.responses["viewports.prepare"] = error("NOT_A_VIEWPORT_TAB", "no")
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert out == "Error preparing viewports: no" and outcome["failed"]
    assert rec.actions() == ["viewports.prepare"]


@pytest.mark.asyncio
async def test_a_capture_that_finds_the_tab_gone_says_so_and_how_to_rebuild(tools, rec):
    rec.responses["viewports.capture"] = error("NOT_A_VIEWPORT_TAB", "Tab 31 is not a viewport tab.")
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert out == ("Error capturing viewports: Tab 31 is not a viewport tab. The viewport tab is "
                   "gone; build it again with page_screenshot(tab_id=12, "
                   'viewports=["375x812@touch", "768x1024", "1280x800"])')
    assert "is still open" not in out and outcome["failed"]
    assert len(tools.calls.harness_tabs) == 0
    # any other capture error leaves the tab open, and the text says that without a double stop
    rec.responses["viewports.capture"] = error("VIEWPORT_STALLED", "capture stalled.")
    out, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert out == ("Error capturing viewports: capture stalled. Viewport tab 31 is still open; "
                   "page_screenshot(tab_id=31) tries again.")
    assert len(tools.calls.harness_tabs) == 1


@pytest.mark.asyncio
async def test_closing_the_tab_forgets_it(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert len(tools.calls.harness_tabs) == 1
    out, _ = await run(tools, "tabs", action="close", tab_id=31)
    assert out == "Closed tab 31" and len(tools.calls.harness_tabs) == 0
    # a close that failed leaves the entry alone
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.responses["tabs.close"] = error("X", "no such tab")
    await run(tools, "tabs", action="close", tab_id=31)
    assert len(tools.calls.harness_tabs) == 1


@pytest.mark.asyncio
async def test_a_reconnected_browser_starts_with_no_harnesses(routed):
    tools = BrowserPlugTools(routed)
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    routed.responses["content.read"] = ok({"ok": True, "format": "markdown", "url": "u", "title": "t",
                                           "totalChars": 2, "content": "hi", "offset": 0})
    out, _ = await run(tools, "page_read", tab_id=31)
    assert "Viewport tab 31 holds" in out
    # the extension reloaded: same profile, a new socket
    routed.browser.accepted_at = 250.0
    out, _ = await run(tools, "page_read", tab_id=31)
    assert "Viewport tab" not in out
    routed.sent.clear()
    routed.responses["tabs.screenshot"] = ok({"dataUrl": PNG_URL, "format": "png"})
    await run(tools, "page_screenshot", tab_id=31)
    assert routed.actions() == ["tabs.screenshot"]
    # another browser has its own list
    routed.browser.instance_id = "firefox-2"
    routed.browser.accepted_at = 100.0
    out, _ = await run(tools, "page_read", tab_id=31)
    assert "Viewport tab" not in out


@pytest.mark.asyncio
async def test_a_harness_the_extension_closed_on_its_own_is_forgotten(tools, rec):
    first = prepared(THREE, harness=5)
    rec.responses["viewports.prepare"] = first
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    second = prepared(THREE, harness=31)
    second["data"]["warnings"] = ["closed viewport tab 5 (limit 4)"]
    rec.responses["viewports.prepare"] = second
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert "NOTE: closed viewport tab 5 (limit 4)" in text_of(result)
    assert tools.calls.harness_tabs.get("", 5) is None and tools.calls.harness_tabs.get("", 31)
    # the same word in a capture's warnings
    rec.responses["viewports.capture"] = captured(warnings=["closed viewport tab 31 (limit 4)"])
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert len(tools.calls.harness_tabs) == 0                       # 31 was the one it closed


def test_the_closed_tab_words_are_read_from_a_warning_list():
    assert closed_tab_ids(["x", "closed viewport tab 5 (limit 4)", "closed viewport tab 12"]) == [5, 12]
    assert closed_tab_ids([]) == []


def test_the_extensions_touch_warnings_are_read_as_written():
    frames = [{"label": "A", "touch": True}, {"label": "B", "touch": True}, {"label": "C"}]
    kept = effective_frames(frames, [])
    assert [f.get("touch") for f in kept] == [True, True, None]
    some = effective_frames(frames, ["touch emulation did not take effect in A, C (maxTouchPoints "
                                     "is still 0 there), so those frames are plain"])
    assert [f.get("touch") for f in some] == [False, True, None]
    assert some[0]["touchLost"] and "touchLost" not in some[1] and "touchLost" not in some[2]
    none = effective_frames(frames, ["touch emulation is unavailable, so @touch frames are plain: x"])
    assert [f.get("touch") for f in none] == [False, False, None]
    assert frames[0]["touch"] is True                               # the input is not changed


def test_touch_applied_wins_over_the_warning_words():
    warning = ["touch emulation did not take effect in A (maxTouchPoints is still 0 there), so "
               "those frames are plain"]
    frames = [{"label": "A", "touch": True, "touchApplied": True},
              {"label": "B", "touch": True, "touchApplied": False},
              {"label": "C", "touch": True},                     # an extension without the field
              {"label": "D"}]                                    # a plain frame has none
    kept = effective_frames(frames, warning)
    # A: the field says it took, so the warning's words do not matter; B: the field says it did
    # not, with no warning at all; C: no field, so the words decide (it is not named: still touch)
    assert [f.get("touch") for f in kept] == [True, False, True, None]
    assert kept[1]["touchLost"] and "touchLost" not in kept[0]
    # without the field the words still decide
    assert effective_frames([{"label": "A", "touch": True}], warning)[0]["touchLost"]
    # a non-boolean is no answer
    assert effective_frames([{"label": "A", "touch": True, "touchApplied": None}], [])[0]["touch"]


@pytest.mark.asyncio
async def test_touch_applied_decides_the_summary(tools, rec):
    frames = [frame(0, "A", 375, 812, touch=True, frame_id=7, touchApplied=False),
              frame(1, "B", 390, 844, touch=True, frame_id=9, touchApplied=True)]
    rec.responses["viewports.prepare"] = prepared(frames)          # no warning words at all
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=["375@touch", "390@touch"])
    lines = text_of(result).split("\n")
    assert next(ln for ln in lines if ln.startswith("A ")).startswith("A 375x812 (touch not applied):")
    assert next(ln for ln in lines if ln.startswith("B ")).startswith("B 390x844 touch:")
    assert lines.count(TOUCH_NOTE) == 1
    # the example names the first frame, now a plain one, so it clicks
    assert '"action": "click", "target": "Menu"}], tab_id=31, frame_id=7)' in text_of(result)


@pytest.mark.asyncio
async def test_a_frame_without_an_id_never_prints_none(tools, rec):
    frames = [dict(f, frameId=None) for f in THREE]
    frames[1]["frameId"] = 9
    rec.responses["viewports.prepare"] = prepared(frames)
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    text = text_of(result)
    assert "None" not in text
    # the example names the first frame that HAS an id
    assert 'tab_id=31, frame_id=9) acts in one viewport' in text
    # no frame has one: the act example is left out, the rest stays
    rec.responses["viewports.prepare"] = prepared([dict(f, frameId=None) for f in THREE])
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    text = text_of(result)
    assert "None" not in text and "frame_id" not in text
    assert "Viewport tab 31 holds the frames. page_screenshot(tab_id=31) shoots them all again;" in text
    # and the read hint has nothing to name
    rec.responses["content.execute_script"] = ok({"result": 1, "url": "u"})
    out, _ = await run(tools, "page_eval", tab_id=31, code="1")
    assert "Viewport tab" not in out


# ---- budgets -------------------------------------------------------------------------------

def test_a_tap_is_budgeted_like_a_click():
    click = plan_act([ActStep(action="click", target="a")], 1, None)
    tap = plan_act([ActStep(action="tap", target="a")], 1, None)
    drag = plan_act([ActStep(action="drag", target="a", value="b")], 1, None)
    assert tap[1] == click[1] == 23.6 and tap[2]["budgetMs"] == click[2]["budgetMs"]
    assert drag[1] == 20.5              # the other verbs keep the ordinary reserve
    # an explicit settle still wins
    assert plan_act([ActStep(action="tap", target="a", settle_ms=100)], 1, None)[1] == 20.1


@pytest.mark.asyncio
async def test_the_settle_default_is_stated_for_tap_too(tools):
    act = await tools.mcp.get_tool("page_act")
    step = act.parameters["properties"]["steps"]["items"]["properties"]
    assert step["settle_ms"]["description"] == "ms to settle after the step, default 600 for click and tap, else 0"


def test_the_mirrored_ceiling_stays_under_the_launchers_backstop():
    from launcher.stdio_relay import TOOL_CALL_DEADLINE_SECONDS
    assert MAX_MIRRORED_CALL_SECONDS < TOOL_CALL_DEADLINE_SECONDS


@pytest.mark.asyncio
async def test_a_mirrored_call_that_cannot_fit_is_refused_up_front(tools, rec):
    eight = [frame(i, "ABCDEFGH"[i], 375 + 100 * i, 812, frame_id=7 + i) for i in range(8)]
    rec.responses["viewports.prepare"] = prepared(eight)
    await run(tools, "page_screenshot", tab_id=12, viewports=[375] * 8)
    rec.sent.clear()
    steps = [{"action": "wait", "target": "#x", "timeout_ms": 120000}]
    out, outcome = await run(tools, "page_act", steps=steps, tab_id=31)
    assert out.startswith("Error: these steps would take up to 980 s, because they run in each of 8 "
                          "viewports in turn, and one call may last 840 s.")
    assert 'page_act(steps=[{"action": "wait", "target": "#x", "timeout_ms": 120000}], ' \
           "tab_id=31, frame_id=7) acts in one viewport." in out
    assert rec.sent == [] and outcome["code"] == "INVALID_ARGUMENT"
    # in one viewport, or with a wait that fits, it runs
    rec.responses["content.act"] = ok(batch(tap_result()))
    await run(tools, "page_act", steps=steps, tab_id=31, frame_id=7)
    await run(tools, "page_act", steps=[{"action": "wait", "target": "#x", "timeout_ms": 60000}], tab_id=31)
    assert rec.actions() == ["content.act", "content.act"]


# ---- the harness tab id is a tab id ---------------------------------------------------------

def test_a_harness_tab_id_counts_as_browser_local():
    from server.tools.browser_calls import carries_browser_local_ids
    assert carries_browser_local_ids({"harnessTabId": 31, "format": "png"})
    assert not carries_browser_local_ids({"format": "png"})


# ---- round 3 ---------------------------------------------------------------------------------

def mirror_refusal(n=8, touch_applied=None):
    rows = []
    for i in range(n):
        row = {"index": i, "label": "ABCDEFGH"[i], "w": 375, "h": 812, "frameId": 7 + i}
        if touch_applied is not None:
            row.update(touch=True, touchApplied=touch_applied)
        rows.append(row)
    return error("MIRROR_BUDGET", "too little time per frame", frames=n, frameRows=rows)


@pytest.mark.asyncio
async def test_a_refused_mirror_relearns_the_harness_and_retries_once_for_every_frame(tools, rec):
    steps = [{"action": "click", "target": "Menu"}]
    answers = [mirror_refusal(8), ok({"mirrored": [section(0, "A", 375, 812, 7, batch(tap_result()))]})]
    rec.responses["content.act"] = lambda request: answers.pop(0)
    assert len(tools.calls.harness_tabs) == 0                 # a restarted server: nothing remembered
    out, outcome = await run(tools, "page_act", steps=steps, tab_id=31)
    assert rec.actions() == ["content.act", "content.act"]
    # the first call was budgeted for one frame, the retry for the eight the extension named
    assert rec.timeouts == [23.6, 48.8]
    assert [r["data"]["budgetMs"] for r in rec.sent] == [19600, 44800]
    assert out.startswith("Viewport A 375x812 (frame_id 7):") and not (outcome or {}).get("failed")
    harness = tools.calls.harness_tabs.get("", 31)
    assert [f.frame_id for f in harness.frames] == list(range(7, 15))
    # and the next call is budgeted for eight at once, with no refusal to go through
    rec.sent.clear()
    rec.responses["content.act"] = ok(batch(tap_result()))
    await run(tools, "page_act", steps=steps, tab_id=31)
    assert rec.actions() == ["content.act"] and rec.timeouts[-1] == 48.8


@pytest.mark.asyncio
async def test_a_refused_mirror_is_retried_only_once_and_not_inside_a_frame(tools, rec):
    steps = [{"action": "click", "target": "Menu"}]
    rec.responses["content.act"] = mirror_refusal(8)
    out, outcome = await run(tools, "page_act", steps=steps, tab_id=31)
    assert rec.actions() == ["content.act", "content.act"]
    assert out.startswith("Error executing steps: too little time per frame") and outcome["failed"]
    rec.sent.clear()
    out, _ = await run(tools, "page_act", steps=steps, tab_id=31, frame_id=7)
    assert rec.actions() == ["content.act"]                    # a frame_id is not a mirror


@pytest.mark.asyncio
async def test_a_refused_mirror_that_cannot_fit_even_for_the_real_count_is_refused_up_front(tools, rec):
    steps = [{"action": "wait", "target": "#x", "timeout_ms": 120000}]
    rec.responses["content.act"] = mirror_refusal(8)
    out, outcome = await run(tools, "page_act", steps=steps, tab_id=31)
    assert rec.actions() == ["content.act"]                    # no retry: it would be refused
    assert out.startswith("Error: these steps would take up to 980 s, because they run in each of "
                          "8 viewports in turn")
    assert "frame_id=7) acts in one viewport" in out and outcome["code"] == "INVALID_ARGUMENT"


@pytest.mark.asyncio
async def test_a_refusal_without_a_usable_count_is_an_ordinary_error(tools, rec):
    rec.responses["content.act"] = error("MIRROR_BUDGET", "no")
    out, _ = await run(tools, "page_act", steps=[{"action": "click", "target": "Menu"}], tab_id=31)
    assert rec.actions() == ["content.act"] and out.startswith("Error executing steps: no")


@pytest.mark.asyncio
async def test_rows_of_a_refusal_claim_touch_only_when_they_say_it_was_applied(tools, rec):
    answers = [mirror_refusal(2, touch_applied=True), ok({"mirrored": []})]
    rec.responses["content.act"] = lambda request: answers.pop(0)
    await run(tools, "page_act", steps=[{"action": "click", "target": "Menu"}], tab_id=31)
    assert [f.touch for f in tools.calls.harness_tabs.get("", 31).frames] == [True, True]
    answers[:] = [mirror_refusal(2), ok({"mirrored": []})]
    await run(tools, "page_act", steps=[{"action": "click", "target": "Menu"}], tab_id=32)
    assert [f.touch for f in tools.calls.harness_tabs.get("", 32).frames] == [False, False]


@pytest.mark.asyncio
async def test_a_failed_capture_with_the_keep_setting_off_says_the_tab_was_closed(tools, rec):
    rec.responses["viewports.capture"] = error(
        "VIEWPORT_CAPTURE_FAILED", "no viewport could be captured: x", closed=True)
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert out == ("Error capturing viewports: no viewport could be captured: x. The viewport tab was "
                   "closed (Options > Advanced keeps it); call page_screenshot(tab_id=12, "
                   'viewports=["375x812@touch", "768x1024", "1280x800"]) again.')
    assert outcome["failed"] and len(tools.calls.harness_tabs) == 0
    # without `closed` the tab is still there
    rec.responses["viewports.capture"] = error("VIEWPORT_CAPTURE_FAILED", "x")
    out, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert "is still open" in out and len(tools.calls.harness_tabs) == 1


@pytest.mark.asyncio
async def test_a_mirrored_header_says_touch_only_where_the_fake_took_effect(tools, rec):
    frames = [frame(0, "A", 390, 844, touch=True, frame_id=7, touchApplied=False),
              frame(1, "B", 390, 844, touch=True, frame_id=9, touchApplied=True),
              frame(2, "C", 1280, 800, frame_id=11)]
    rec.responses["viewports.prepare"] = prepared(frames)
    await run(tools, "page_screenshot", tab_id=12, viewports=["390@touch", "390@touch", 1280])
    # the rows say touch: True for every touch-asked size, which is only what was asked for
    rec.responses["content.act"] = ok({
        "mirrored": [dict(section(0, "A", 390, 844, 7, batch(tap_result())), touch=True),
                     dict(section(1, "B", 390, 844, 9, batch(tap_result())), touch=True),
                     section(2, "C", 1280, 800, 11, batch(tap_result()))],
        "skipped": [{"index": 5, "label": "F", "w": 390, "h": 844, "touch": True, "error": "gone"}]})
    out, _ = await run(tools, "page_act", steps=[{"action": "tap", "target": "Menu"}], tab_id=31)
    heads = [ln for ln in out.split("\n") if ln.startswith("Viewport ")]
    assert heads == ["Viewport A 390x844 (frame_id 7):", "Viewport B 390x844 touch (frame_id 9):",
                     "Viewport C 1280x800 (frame_id 11):", "Viewport F 390x844: skipped: gone"]


# ---- expectHarness ---------------------------------------------------------------------------

GONE = ("Error: the viewport tab no longer holds the viewports (it was closed, or navigated away "
        "from the page that held them), so nothing ran. Build them again with ")


@pytest.mark.asyncio
async def test_a_mirrored_act_says_it_expects_a_harness(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.responses["content.act"] = ok(batch(tap_result()))
    steps = [{"action": "tap", "target": "Menu"}]
    await run(tools, "page_act", steps=steps, tab_id=31)
    assert rec.sent[-1]["data"]["expectHarness"] is True
    # inside a frame, on another tab and on no tab named, the tab is not expected to be one
    await run(tools, "page_act", steps=steps, tab_id=31, frame_id=7)
    assert "expectHarness" not in rec.sent[-1]["data"]
    await run(tools, "page_act", steps=steps, tab_id=12)
    assert "expectHarness" not in rec.sent[-1]["data"]
    await run(tools, "page_act", steps=steps)
    assert "expectHarness" not in rec.sent[-1]["data"]


@pytest.mark.asyncio
async def test_a_harness_the_user_navigated_away_is_forgotten_with_the_call_to_rebuild_it(tools, rec):
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    rec.responses["content.act"] = error("NOT_A_VIEWPORT_TAB", "Tab 31 is not a viewport tab.")
    out, outcome = await run(tools, "page_act", steps=[{"action": "tap", "target": "Menu"}], tab_id=31)
    assert out == GONE + ('page_screenshot(tab_id=12, viewports=["375x812@touch", "768x1024", '
                          '"1280x800"])')
    assert outcome["failed"] and len(tools.calls.harness_tabs) == 0
    assert rec.actions()[-1] == "content.act"
    # nothing is remembered any more: the next act is an ordinary one, and so is a read
    rec.responses["content.act"] = ok(batch(tap_result()))
    await run(tools, "page_act", steps=[{"action": "tap", "target": "Menu"}], tab_id=31)
    assert "expectHarness" not in rec.sent[-1]["data"]
    rec.responses["content.read"] = ok({"ok": True, "format": "markdown", "url": "u", "title": "t",
                                        "totalChars": 2, "content": "hi", "offset": 0})
    out, _ = await run(tools, "page_read", tab_id=31)
    assert "Viewport tab" not in out


@pytest.mark.asyncio
async def test_the_refusal_is_read_only_when_the_server_sent_the_expectation(tools, rec):
    # an ordinary tab: the extension would never answer this way, and if it does the text is the
    # ordinary failure, not a claim about viewports the server never held
    rec.responses["content.act"] = error("NOT_A_VIEWPORT_TAB", "no")
    out, _ = await run(tools, "page_act", steps=[{"action": "tap", "target": "Menu"}], tab_id=40)
    assert out.startswith("Error executing steps: no")
    # and a frame_id is never a mirror
    await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    out, _ = await run(tools, "page_act", steps=[{"action": "tap", "target": "Menu"}], tab_id=31,
                       frame_id=7)
    assert out.startswith("Error executing steps: no") and len(tools.calls.harness_tabs) == 1


@pytest.mark.asyncio
async def test_the_retry_after_a_refused_budget_expects_the_harness_too(tools, rec):
    answers = [mirror_refusal(2), error("NOT_A_VIEWPORT_TAB", "gone")]
    rec.responses["content.act"] = lambda request: answers.pop(0)
    out, outcome = await run(tools, "page_act", steps=[{"action": "click", "target": "Menu"}],
                             tab_id=31)
    assert "expectHarness" not in rec.sent[0]["data"]          # the server knew of no harness
    assert rec.sent[1]["data"]["expectHarness"] is True        # the extension has just said it is one
    # the rows named no source tab: the placeholder, and the sizes the rows gave
    assert out == GONE + 'page_screenshot(tab_id=<your tab\'s id>, viewports=["375x812", "375x812"])'
    assert outcome["failed"] and len(tools.calls.harness_tabs) == 0


@pytest.mark.asyncio
async def test_pages_cut_for_the_capture_limit_are_named_in_the_summary(tools, rec):
    sizes = [(375, 812, 20000), (414, 896, 15000), (768, 1024, 4000), (1280, 800, 20000),
             (1920, 1080, 3000)]
    rec.responses["viewports.prepare"] = prepared(
        [frame(i, "ABCDE"[i], w, h, frame_id=7 + i, content=c) for i, (w, h, c) in enumerate(sizes)])
    result, _ = await run(tools, "page_screenshot", tab_id=12, full_page=True,
                          viewports=[f"{w}x{h}" for w, h, _ in sizes])
    lines = text_of(result).split("\n")
    cuts = [ln for ln in lines if "(capture limit)" in ln]
    assert cuts == ["NOTE: page A cut at 12992 px of 20000 (capture limit)",
                    "NOTE: page B cut at 14336 px of 15000 (capture limit)",
                    "NOTE: page D cut at 12800 px of 20000 (capture limit)"]
    wire = {t["index"]: sum(seg["srcH"] for seg in t["segments"])
            for t in rec.sent[1]["data"]["layout"]["tiles"]}
    assert wire == {0: 12992, 1: 14336, 2: 4000, 3: 12800, 4: 3000}
    # the page line still says how tall the page really is
    assert "page 375x20000" in next(ln for ln in lines if ln.startswith("A "))


# ---- the real shape of an error frame ------------------------------------------------------------

def test_the_error_double_is_the_shape_the_extension_sends():
    # sendError(id, code, message, details) in extension-gecko/background.js
    frame_ = error("MIRROR_BUDGET", "m", frames=2)
    assert set(frame_) == {"id", "type", "action", "data", "timestamp"}
    assert frame_["type"] == "error" and frame_["action"] == ""
    assert frame_["data"] == {"code": "MIRROR_BUDGET", "message": "m", "details": {"frames": 2}}
    assert error("X", "m")["data"]["details"] == {}


def test_error_details_reads_data_details_with_data_as_the_fallback():
    details = viewport_shot.error_details
    assert details(error("X", "m", closed=True, frames=3)) == {"closed": True, "frames": 3}
    assert details(error("X", "m")) == {}
    # a build that puts the fields beside the code is read too; `details` wins over `data`
    assert details({"type": "error", "data": {"code": "X", "message": "m", "closed": True}}) == {"closed": True}
    assert details({"type": "error", "data": {"code": "X", "message": "m", "closed": False,
                                              "details": {"closed": True}}}) == {"closed": True}
    # code and message are not details, and nothing that is not an error frame has any
    assert "code" not in details({"type": "error", "data": {"code": "X", "message": "m"}})
    assert details(ok({"closed": True})) == {}
    assert details({"error": "boom"}) == {}
    assert details({"type": "error", "data": "junk"}) == {}
    assert details({"type": "error", "data": {"details": "junk", "closed": True}}) == {"closed": True}


@pytest.mark.asyncio
async def test_fields_beside_the_code_are_still_read(tools, rec):
    rows = [{"index": i, "label": "AB"[i], "w": 375, "h": 812, "frameId": 7 + i} for i in range(2)]
    answers = [{"type": "error", "data": {"code": "MIRROR_BUDGET", "message": "short",
                                          "frames": 2, "frameRows": rows}},
               ok({"mirrored": [section(0, "A", 375, 812, 7, batch(tap_result()))]})]
    rec.responses["content.act"] = lambda request: answers.pop(0)
    await run(tools, "page_act", steps=[{"action": "click", "target": "Menu"}], tab_id=31)
    assert rec.actions() == ["content.act", "content.act"] and len(tools.calls.harness_tabs) == 1
    rec.responses["viewports.capture"] = {"type": "error", "data": {
        "code": "VIEWPORT_CAPTURE_FAILED", "message": "x", "closed": True}}
    out, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert "The viewport tab was closed" in out


@pytest.mark.asyncio
async def test_a_failed_screenshot_of_a_harness_the_server_never_saw_goes_to_the_viewports(tools, rec):
    rec.responses["tabs.screenshot"] = error("CAPTURE_ERROR", "Failed to capture screenshot: x",
                                             harness=True)
    result, _ = await run(tools, "page_screenshot", tab_id=31)
    assert rec.actions() == ["tabs.screenshot", "viewports.prepare", "viewports.capture"]
    assert rec.sent[1]["data"] == {"viewports": [], "fullPage": False, "tabId": 31}
    assert text_of(result).startswith("Screenshot (viewports, png")
    assert len(tools.calls.harness_tabs) == 1
    # an element shot, or a failure that does not say it is a harness, is an ordinary failure
    rec.sent.clear()
    out, _ = await run(tools, "page_screenshot", tab_id=31, selector="#a")
    assert rec.actions()[0] == "tabs.screenshot" and "viewports.prepare" not in rec.actions()
    assert out.startswith("Error capturing screenshot:")
    rec.sent.clear()
    rec.responses["tabs.screenshot"] = error("CAPTURE_ERROR", "Failed to capture screenshot: x")
    await run(tools, "page_screenshot", tab_id=40)
    assert rec.actions()[0] == "tabs.screenshot" and "viewports.prepare" not in rec.actions()


# ---- round 5: live findings ---------------------------------------------------------------------

@pytest.mark.asyncio
async def test_the_window_reply_names_its_active_tab_for_the_clamp_hint(tools, rec):
    clamped = {"window": {"state": "normal", "width": 500, "height": 700},
               "viewport": {"w": 494, "h": 601, "dpr": 1}}
    want = ("Window 10 updated: state=normal, 500x700\n"
            "viewport 494x601 @1x (asked width 375; the browser's minimum window width). "
            "For an exact narrow viewport use page_screenshot(tab_id={who}, viewports=[\"375x700\"]).")
    rec.responses["windows.update"] = ok(dict(clamped, tabId=9))
    out, _ = await run(tools, "tabs", action="window", window_id=10, width=375, height=700)
    assert out == want.format(who="9")
    # the data-level id wins over the old place for it, which is still read
    rec.responses["windows.update"] = ok(dict(clamped, tabId=9, viewport=dict(clamped["viewport"], tabId=4)))
    out, _ = await run(tools, "tabs", action="window", window_id=10, width=375, height=700)
    assert out == want.format(who="9")
    rec.responses["windows.update"] = ok(dict(clamped, viewport=dict(clamped["viewport"], tabId=4)))
    out, _ = await run(tools, "tabs", action="window", window_id=10, width=375, height=700)
    assert out == want.format(who="4")
    # no usable id: the repo's placeholder
    for junk in (None, "9", True, 1.5):
        rec.responses["windows.update"] = ok(dict(clamped, tabId=junk))
        out, _ = await run(tools, "tabs", action="window", window_id=10, width=375, height=700)
        assert out == want.format(who="<your tab's id>"), junk


@pytest.mark.asyncio
async def test_a_harness_is_remembered_even_when_its_capture_failed(tools, rec):
    # prepare succeeded, so the tab is a harness whatever the picture did (a covered window on
    # Chromium): the reads still name its frames
    rec.responses["viewports.capture"] = error("VIEWPORT_CAPTURE_FAILED",
                                               "no viewport could be captured: the window is covered")
    out, outcome = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert outcome["failed"] and "is still open" in out
    assert len(tools.calls.harness_tabs) == 1
    rec.responses["content.snapshot"] = ok({"ok": True, "elements": [], "url": "u", "title": "t"})
    rec.responses["content.read"] = ok({"ok": True, "format": "markdown", "url": "u", "title": "t",
                                        "totalChars": 2, "content": "hi", "offset": 0})
    rec.responses["content.execute_script"] = ok({"result": 1, "url": "u"})
    for name, kwargs in (("page_snapshot", {}), ("page_read", {}), ("page_eval", {"code": "1"})):
        text, _ = await run(tools, name, tab_id=31, **kwargs)
        assert "Viewport tab 31 holds: A 375x812 touch frame_id=7, B 768x1024 frame_id=9" in text, name
    # and a reshoot is still possible
    rec.sent.clear()
    rec.responses["viewports.capture"] = captured()
    await run(tools, "page_screenshot", tab_id=31)
    assert rec.actions() == ["viewports.prepare", "viewports.capture"]


@pytest.mark.asyncio
async def test_frames_the_browser_could_not_name_say_so(tools, rec):
    nameless = [dict(f, frameId=None) for f in THREE]
    rec.responses["viewports.prepare"] = prepared(nameless)
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    lines = text_of(result).split("\n")
    assert "frame ids unavailable: page_act on this tab cannot target or mirror viewports" in lines
    # the per-frame lines and the act example stay out, as before
    assert "None" not in "\n".join(lines) and not any("frame_id" in ln for ln in lines)
    assert not any(ln.startswith("Viewport tab 31 holds the frames. page_act(") for ln in lines)
    assert any(ln.startswith("Viewport tab 31 holds the frames. page_screenshot(tab_id=31)") for ln in lines)
    # some named, some not: the line names the ones that cannot be targeted
    mixed = [dict(THREE[0]), dict(THREE[1], frameId=None), dict(THREE[2])]
    rec.responses["viewports.prepare"] = prepared(mixed)
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    lines = text_of(result).split("\n")
    assert "frame ids unavailable for B: page_act cannot target or mirror those viewports" in lines
    assert "frame ids unavailable: page_act on this tab cannot target or mirror viewports" not in lines
    # every frame named, or the tab already closed: no such line
    rec.responses["viewports.prepare"] = prepared(THREE)
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert "frame ids unavailable" not in text_of(result)
    rec.responses["viewports.prepare"] = prepared(nameless)
    rec.responses["viewports.capture"] = captured(closed=True)
    result, _ = await run(tools, "page_screenshot", tab_id=12, viewports=SIZES)
    assert "frame ids unavailable" not in text_of(result)

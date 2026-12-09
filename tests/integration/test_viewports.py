"""
Multi-size screenshots (page_screenshot(viewports=[...])) and their harness tab, end to end:
a real browser, the real extension, pages from the local fixture server.

One page_screenshot call opens a background "harness" tab whose document is replaced by one
iframe per size, shoots each frame and draws the sizes into one image. These tests drive that on
BOTH engines and check what an agent would see:

  * three sizes: every frame measures the exact width asked, the media query of that width
    applies, and the reply's image has the size the reply reports;
  * full_page on a tall page: every frame reports the whole page and nothing fails;
  * @touch: maxTouchPoints is 5 in a touch frame and 0 in a plain frame of the same size;
  * page_act on the harness tab without a frame_id runs in every frame, with one runs in one;
  * tap, swipe, pinch and drag on a page whose handlers only log: the page's own log shows what
    arrived;
  * a server that forbids framing (X-Frame-Options: DENY) fails with the cause named;
  * a second shot of the same page reuses the harness tab, tabs(action="close") makes the
    server forget it, and the "keep the viewport tab" switch (storage.sync, set through the
    test profile's `test.set_keep_viewport_tab` action) closes it after each shot.

page_eval is not used: it needs the "Allow user scripts" toggle on Chromium. The pages write
what they measured into the DOM, and page_read (text) reads it per frame_id on both engines.
Nothing here has a wall-clock bound, so no test is marked `timing`.
"""

import base64
import re
import struct

import pytest
import pytest_asyncio

import test_imports  # noqa: F401  (path setup)
from mcp_client_harness import DirectMCPTestClient
from ui_test_helpers import UiTestHelpers

PROBE = "viewport-probe.html"
TALL = "tall.html"
GESTURES = "gesture-log.html"
NO_FRAMES = "xfo-deny.html"

# `A 375x812: tile at ..., frame_id 12, viewport 375x812 @1.25x, page 375x900` and, for a
# touch frame, `A 375x812 touch: ...`.
_FRAME_LINE = re.compile(r'^(?P<label>[A-H]) (?P<w>\d+)x(?P<h>\d+)(?P<flags>[^:\n]*): (?P<rest>.*)$', re.MULTILINE)


def _blocks(res):
    tr = res["content"]
    return getattr(tr, "content", tr)


def _text_of(res):
    """The reply's text: the summary of a screenshot, or the string of any other result."""
    content = res["content"]
    if isinstance(content, str):
        return content
    return next(b.text for b in _blocks(res) if getattr(b, "type", None) == "text")


def _png_size(res):
    img = next(b for b in _blocks(res) if getattr(b, "type", None) == "image")
    data = base64.b64decode(img.data)
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "the image is not a PNG"
    return struct.unpack(">II", data[16:24])


def _frames(text):
    """label -> what the summary says of that frame."""
    out = {}
    for m in _FRAME_LINE.finditer(text):
        rest = m.group("rest")
        fid = re.search(r'frame_id (\d+)', rest)
        vp = re.search(r'viewport (\d+)x(\d+)', rest)
        page = re.search(r'page (\d+)x(\d+)', rest)
        out[m.group("label")] = {
            "w": int(m.group("w")), "h": int(m.group("h")), "flags": m.group("flags").strip(), "rest": rest,
            "frame_id": int(fid.group(1)) if fid else None,
            "viewport": (int(vp.group(1)), int(vp.group(2))) if vp else None,
            "page": (int(page.group(1)), int(page.group(2))) if page else None,
        }
    return out


def _harness_id(text):
    m = re.search(r'Viewport tab (\d+) holds the frames', text)
    return int(m.group(1)) if m else None


class TestViewportsEndToEnd:
    """Real browser + extension, both engines."""

    @pytest_asyncio.fixture
    async def mcp(self, server_with_extension):
        client = DirectMCPTestClient(server_with_extension['server'].mcp_tools)
        client.engine = server_with_extension['engine']
        await client.connect()
        yield client
        await client.disconnect()

    @pytest_asyncio.fixture(autouse=True)
    async def keep_tab(self, server_with_extension):
        """"Keep the viewport tab open" is ON at the start of every test (the default) and put
        back at the end, so a test that turns it off cannot leak that."""
        ui = UiTestHelpers(server_with_extension['server'])
        await ui.set_keep_viewport_tab(True)
        yield ui
        try:
            await ui.set_keep_viewport_tab(True)
        except Exception:   # the browser may already be going away
            pass

    # ---- helpers ------------------------------------------------------------

    async def _open(self, mcp, url):
        """Open `url` in a tab of our own and settle it; return the tab id."""
        res = await mcp.call_tool("tabs", {"action": "open", "url": url})
        assert not res.get('isError'), res
        m = re.search(r'Opened tab \[(\d+)\]', res['content'])
        assert m, f"could not parse tab id from: {res['content']!r}"
        tab_id = int(m.group(1))
        nav = await mcp.call_tool("navigate", {"tab_id": tab_id, "url": url, "wait": "settled"})
        assert not nav.get('isError'), nav
        return tab_id

    async def _shoot(self, mcp, tab_id, sizes, **extra):
        res = await mcp.call_tool("page_screenshot", {"tab_id": tab_id, "viewports": sizes, **extra})
        assert not res.get('isError'), res
        return res

    async def _read_frame(self, mcp, harness, frame_id, **extra):
        res = await mcp.call_tool("page_read", {"tab_id": harness, "frame_id": frame_id, "format": "text", **extra})
        assert not res.get('isError'), res
        return res['content']

    async def _tab_ids(self, mcp):
        res = await mcp.call_tool("tabs", {"recent": False})
        assert not res.get('isError'), res
        return {int(m) for m in re.findall(r'^id: (\d+)', res['content'], re.MULTILINE)}

    # ---- tests --------------------------------------------------------------

    @pytest.mark.asyncio
    async def test_three_sizes_exact_widths_media_query_and_one_image(self, mcp, fixtures_server):
        """Three sizes in one picture: each frame is exactly as wide as asked, the media query of
        that width is the one that applies, and the image is as large as the reply says."""
        tab = await self._open(mcp, fixtures_server + PROBE)
        res = await self._shoot(mcp, tab, ["375x812", "768x1024", "1280x800"])
        text = _text_of(res)
        frames = _frames(text)
        assert sorted(frames) == ["A", "B", "C"], text
        harness = _harness_id(text)
        assert harness is not None and harness != tab, text

        said = re.search(r'image (\d+)x(\d+)', text)
        assert said, text
        assert _png_size(res) == (int(said.group(1)), int(said.group(2))), \
            "the image has the size the reply reports"

        expected = {"A": (375, "narrow"), "B": (768, "wide"), "C": (1280, "wide")}
        for label, (width, branch) in expected.items():
            frame = frames[label]
            assert frame["frame_id"] is not None, f"{label} has no frame_id:\n{text}"
            assert frame["viewport"] is not None and frame["viewport"][0] == width, \
                f"{label} measured {frame['viewport']}, asked {width}:\n{text}"
            seen = await self._read_frame(mcp, harness, frame["frame_id"])
            assert f"w={width} " in seen, f"{label}: the page itself saw another width:\n{seen}"
            assert f"mq={branch}" in seen, f"{label}: the media query of {width}px did not apply:\n{seen}"
            assert ("NARROW LAYOUT" in seen) == (branch == "narrow"), f"{label}:\n{seen}"
            assert ("WIDE LAYOUT" in seen) == (branch == "wide"), f"{label}:\n{seen}"

    @pytest.mark.asyncio
    async def test_full_page_of_a_tall_fixture(self, mcp, fixtures_server):
        """full_page cuts a long page into slices; every frame reports the whole page, nothing
        fails, and the image has the size the reply reports."""
        tab = await self._open(mcp, fixtures_server + TALL)
        res = await self._shoot(mcp, tab, ["375x812", "1280x800"], full_page=True)
        text = _text_of(res)
        frames = _frames(text)
        assert sorted(frames) == ["A", "B"], text
        assert "not captured" not in text, text
        for label, frame in frames.items():
            assert frame["page"] is not None, f"{label} reports no page height:\n{text}"
            assert frame["page"][1] > 4 * frame["h"], \
                f"{label} saw a page of {frame['page']}, which is not the tall fixture:\n{text}"
        said = re.search(r'image (\d+)x(\d+)', text)
        assert said and _png_size(res) == (int(said.group(1)), int(said.group(2))), text

    @pytest.mark.asyncio
    async def test_touch_frame_has_five_touch_points_and_a_plain_one_none(self, mcp, fixtures_server):
        """The same size twice, once with @touch: navigator.maxTouchPoints is 5 in the first and
        0 in the second, as the page itself reports at load."""
        tab = await self._open(mcp, fixtures_server + PROBE)
        res = await self._shoot(mcp, tab, ["375x812@touch", "375x812"])
        text = _text_of(res)
        frames = _frames(text)
        assert "touch" in frames["A"]["flags"], text
        assert "touch" not in frames["B"]["flags"], text
        harness = _harness_id(text)
        touch = await self._read_frame(mcp, harness, frames["A"]["frame_id"])
        plain = await self._read_frame(mcp, harness, frames["B"]["frame_id"])
        assert "touch=5" in touch, touch
        assert "touch=0" in plain, plain

    @pytest.mark.asyncio
    async def test_mirrored_click_runs_in_every_frame_and_a_frame_id_in_one(self, mcp, fixtures_server):
        """page_act on the harness tab with no frame_id runs the step in every viewport; with a
        frame_id it runs in that one. The click handler writes into the DOM of its own frame."""
        tab = await self._open(mcp, fixtures_server + PROBE)
        text = _text_of(await self._shoot(mcp, tab, ["375x812", "768x1024"]))
        frames = _frames(text)
        harness = _harness_id(text)
        a, b = frames["A"]["frame_id"], frames["B"]["frame_id"]
        assert a is not None and b is not None, text

        act = await mcp.call_tool("page_act", {"tab_id": harness, "steps": [{"action": "click", "target": "#go"}]})
        assert not act.get('isError'), act
        assert "375x812" in act['content'] and "768x1024" in act['content'], \
            f"one section per viewport:\n{act['content']}"
        assert "clicks:1" in await self._read_frame(mcp, harness, a)
        assert "clicks:1" in await self._read_frame(mcp, harness, b)

        one = await mcp.call_tool("page_act", {"tab_id": harness, "frame_id": b,
                                               "steps": [{"action": "click", "target": "#go"}]})
        assert not one.get('isError'), one
        assert "clicks:1" in await self._read_frame(mcp, harness, a), "the other frame was left alone"
        assert "clicks:2" in await self._read_frame(mcp, harness, b)

    @pytest.mark.asyncio
    async def test_gestures_reach_the_page_handlers(self, mcp, fixtures_server):
        """tap, swipe, pinch and drag on a page with logging handlers: what the page wrote into
        its own log is the proof that the events arrived."""
        tab = await self._open(mcp, fixtures_server + GESTURES)

        async def log():
            res = await mcp.call_tool("page_read", {"tab_id": tab, "format": "text", "scope": "#log"})
            assert not res.get('isError'), res
            return [line.strip() for line in res['content'].splitlines() if line.strip()]

        async def act(step):
            res = await mcp.call_tool("page_act", {"tab_id": tab, "steps": [step]})
            assert not res.get('isError'), res
            return res['content']

        await act({"action": "tap", "target": "#pad"})
        lines = await log()
        for kind in ("touchstart", "touchend", "click"):
            assert any(l.startswith(kind) for l in lines), f"tap: no {kind} in the page's log: {lines}"

        before = len(await log())
        await act({"action": "swipe", "target": "#pad", "value": "-80,+0"})
        added = (await log())[before:]
        assert any(l.startswith("touchstart") for l in added), added
        assert any(l.startswith("touchmove") for l in added), f"swipe: no touchmove in {added}"
        assert any(l.startswith("touchend") for l in added), added

        before = len(await log())
        await act({"action": "pinch", "target": "#pad", "value": 2})
        added = (await log())[before:]
        assert any("touches=2" in l for l in added), f"pinch: two fingers never reached the page: {added}"

        before = len(await log())
        await act({"action": "drag", "target": "#card", "value": "#zone"})
        added = (await log())[before:]
        assert "dragstart" in added, f"drag: {added}"
        assert "drop" in added, f"drag: the drop never reached the zone: {added}"

    @pytest.mark.asyncio
    async def test_a_server_that_forbids_framing_fails_with_the_cause_named(self, mcp, fixtures_server):
        """A page sent with X-Frame-Options: DENY cannot be shown in the harness's frames. The
        call fails, and the reply says the server refused and which header did it."""
        tab = await self._open(mcp, fixtures_server + NO_FRAMES)
        res = await mcp.call_tool("page_screenshot", {"tab_id": tab, "viewports": ["375x812"]})
        assert res.get('isError'), "a page nothing may frame has nothing to capture"
        text = res['content']
        assert "refuses to be shown in a frame" in text, text
        assert "X-Frame-Options: DENY" in text, f"the header is not named:\n{text}"

    @pytest.mark.asyncio
    async def test_second_shot_reuses_the_harness_and_closing_it_makes_the_server_forget(self, mcp, fixtures_server):
        """The same source twice is the same harness tab, shot again. Closing that tab with
        tabs(action="close") makes the server forget it: the next shot builds a new one."""
        tab = await self._open(mcp, fixtures_server + PROBE)
        first = _harness_id(_text_of(await self._shoot(mcp, tab, ["375x812", "1280x800"])))
        second = _harness_id(_text_of(await self._shoot(mcp, tab, ["375x812", "1280x800"])))
        assert first is not None and first == second, "the second shot used a tab of its own"
        assert first in await self._tab_ids(mcp)

        # shooting the harness tab itself reshoots its frames, in the same tab
        again = await mcp.call_tool("page_screenshot", {"tab_id": first})
        assert not again.get('isError'), again
        assert _harness_id(_text_of(again)) == first

        closed = await mcp.call_tool("tabs", {"action": "close", "tab_id": first})
        assert not closed.get('isError'), closed
        assert first not in await self._tab_ids(mcp)
        third = _harness_id(_text_of(await self._shoot(mcp, tab, ["375x812", "1280x800"])))
        assert third is not None and third != first, "a closed harness tab was used again"
        assert third in await self._tab_ids(mcp)

    @pytest.mark.asyncio
    async def test_switching_keep_off_closes_the_viewport_tab_after_the_shot(self, mcp, fixtures_server, keep_tab):
        """With "Keep the viewport tab open" off the tab is closed once the picture is taken, and
        the reply says so."""
        tab = await self._open(mcp, fixtures_server + PROBE)
        await keep_tab.set_keep_viewport_tab(False)
        before = await self._tab_ids(mcp)
        res = await self._shoot(mcp, tab, ["375x812", "768x1024"])
        text = _text_of(res)
        assert "viewport tab closed" in text, text
        assert _harness_id(text) is None, "a closed tab is not offered as the place to act"
        assert await self._tab_ids(mcp) == before, "no tab is left behind"
        # and the picture itself is whole
        said = re.search(r'image (\d+)x(\d+)', text)
        assert said and _png_size(res) == (int(said.group(1)), int(said.group(2))), text

        await keep_tab.set_keep_viewport_tab(True)
        kept = _harness_id(_text_of(await self._shoot(mcp, tab, ["375x812", "768x1024"])))
        assert kept is not None and kept in await self._tab_ids(mcp), "back on: the tab stays"

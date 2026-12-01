"""
Shadow DOM, end to end: a page built from web components, in a real browser.

The toolkit's walks (page_snapshot in every mode, every page_act target, waits, counts)
stop at a shadow root's edge unless they cross it on purpose, and a page like
tests/fixtures/shadow-dom.html then reads as "a button and nothing else". These tests drive that
page on BOTH engines and check what an
agent would see: the elements inside the roots listed and marked, a snapshot ref clicked, a
CSS selector that only a root can answer filled, read-only and fieldset-disabled controls
refused, and a cached read dropped when the text changes inside a root.

Closed roots: Firefox gives an extension Element.openOrClosedShadowRoot and Chromium
chrome.dom.openOrClosedShadowRoot, but BrowserPlug reads a closed root only when the user has
switched that on (Options > Advanced, storage.local), because other extensions draw their overlays
in closed roots (a password manager's account suggestions). The tests flip the switch through the
test profile's `test.set_closed_roots` action and check both positions on both engines: off, which
is the default, nothing inside a closed root reaches an agent and the host is reported; on, the
root is read. The "closed root this browser cannot read" wording needs a browser without either
API and is pinned in tests/unit/test_shadow_limits.py and tests/js/shadow.test.mjs instead.

Each walk limit (depth 10, 1000 roots, 100000 scanned elements, 20000 records nodes) is hit
once on tests/fixtures/shadow-caps.html, and the sentence the agent gets for it is read back.
"""

import re

import pytest
import pytest_asyncio

import test_imports  # noqa: F401  (path setup)
from mcp_client_harness import DirectMCPTestClient
from ui_test_helpers import UiTestHelpers


class TestShadowDom:
    """Real browser + extension, both engines."""

    @pytest_asyncio.fixture
    async def mcp(self, server_with_extension):
        client = DirectMCPTestClient(server_with_extension['server'].mcp_tools)
        client.engine = server_with_extension['engine']
        await client.connect()
        yield client
        await client.disconnect()

    @pytest_asyncio.fixture(autouse=True)
    async def closed_roots(self, server_with_extension):
        """The switch for closed shadow roots, OFF at the start of every test (a test that turns
        it on cannot leak that into the next one) and off again at the end."""
        ui = UiTestHelpers(server_with_extension['server'])
        await ui.set_closed_roots(False)
        yield ui
        try:
            await ui.set_closed_roots(False)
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

    async def _snapshot(self, mcp, tab_id, **args):
        res = await mcp.call_tool("page_snapshot", {"tab_id": tab_id, **args})
        assert not res.get('isError'), res
        return res['content']

    async def _act(self, mcp, tab_id, *steps):
        res = await mcp.call_tool("page_act", {"tab_id": tab_id, "steps": list(steps)})
        return res['content']

    @staticmethod
    def _ref_of(snapshot, name):
        m = re.search(r'- (e\d+) \S+ "' + re.escape(name) + '"', snapshot)
        assert m, f"no element named {name!r} in:\n{snapshot}"
        return m.group(1)

    # ---- what the walk reaches ----------------------------------------------

    @pytest.mark.asyncio
    async def test_snapshot_lists_elements_inside_open_and_nested_roots_and_reports_a_closed_one(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        for name in ("Light button", "Add item", "Bump", "Deep link"):   # Bump: x-note
            assert f'"{name}"' in snap, f"{name} missing:\n{snap}"
        # the closed root is not read while the switch is off, and the host is reported
        assert '"Secret"' not in snap, f"the closed root was read with the switch off:\n{snap}"
        # a guess about every empty custom element, so it may name more than the one closed host
        assert re.search(r"Closed shadow roots skipped: \d+ custom elements? may hold closed shadow roots?, "
                         r"which (?:is|are) not read; so elements inside (?:it|them) may be missing from this "
                         r"snapshot\.", snap), snap
        line = next(ln for ln in snap.splitlines() if ln.startswith("Closed shadow roots skipped"))
        assert not any(w in line for w in ("Options", "Advanced", "setting", "turn")), line   # no pointer to the setting
        # an element in a root names its host and carries no selector: `button` or `#add`
        # would be tried in the document first and could reach the page's own element
        add = next(ln for ln in snap.splitlines() if '"Add item"' in ln)
        assert "in-shadow-of=#card1" in add, add
        assert "sel=" not in add, add
        deep = next(ln for ln in snap.splitlines() if '"Deep link"' in ln)
        assert "in-shadow-of=" in deep and "sel=" not in deep, deep
        light = next(ln for ln in snap.splitlines() if '"Light button"' in ln)
        assert "in-shadow-of" not in light and "sel=#light-btn" in light, light
        assert snap.count("NOTE: in-shadow-of=<host> marks an element") == 1, snap
        assert "target it by its ref" in snap, snap
        assert "Shadow DOM limit reached" not in snap, "no walk limit was hit"

    @pytest.mark.asyncio
    async def test_text_directly_in_a_root_names_a_host_and_is_found_by_text_and_by_a_wait(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        assert re.search(r'- e\d+ button "Submit order"', snap), snap
        out = await self._act(
            mcp, tab_id,
            {"action": "click", "target": "Submit order"},
            {"action": "wait", "text_contains": "Saved successfully", "timeout_ms": 5000})
        assert out.splitlines()[0].startswith("OK"), out
        assert "2/2 steps completed" in out.splitlines()[0], out

    @pytest.mark.asyncio
    async def test_a_root_the_page_attaches_later_is_not_counted_as_nodes_a_click_added(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        await self._snapshot(mcp, tab_id, max_elements=300)       # the first call on the document
        wait = await self._act(mcp, tab_id, {"action": "wait", "text_contains": "Late content ready",
                                             "timeout_ms": 8000})
        assert wait.splitlines()[0].startswith("OK"), wait
        out = await self._act(mcp, tab_id, {"action": "click", "target": "#light-btn"})
        assert out.splitlines()[0].startswith("OK"), out
        assert "element nodes (" not in out, "no node count moved, and 51 of them must not be claimed:\n" + out
        assert "0 element nodes added or removed" in out, out

    @pytest.mark.asyncio
    async def test_two_copies_of_a_component_keep_their_own_radio_groups(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        forms = await self._snapshot(mcp, tab_id, mode="forms")
        assert 'Radio group "size" in-shadow-of=#s1 (selected: m):' in forms, forms
        assert 'Radio group "size" in-shadow-of=#s2 (selected: m):' in forms, forms

    @pytest.mark.asyncio
    async def test_snapshot_forms_mode_reaches_inputs_and_flags_readonly(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        forms = await self._snapshot(mcp, tab_id, mode="forms")
        assert re.search(r'text "Name"', forms), forms
        ro = next(ln for ln in forms.splitlines() if 'Fixed id' in ln)
        assert "[readonly]" in ro, ro
        assert 'value="fixed"' in ro, ro

    @pytest.mark.asyncio
    async def test_a_snapshot_ref_clicks_a_button_inside_a_root_and_the_change_is_seen(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        ref = self._ref_of(snap, "Add item")
        out = await self._act(mcp, tab_id,
                              {"action": "click", "target": ref, "count": ["li"]})
        assert out.splitlines()[0].startswith("OK"), out
        assert "NO visible effect" not in out, "the click changed the root, and the report must see it"
        assert "count li: 0 -> 1 (+1)" in out, out
        assert "element nodes" in out and "+1 element nodes" in out, out

    @pytest.mark.asyncio
    async def test_a_selector_that_only_a_root_can_answer_fills_its_input(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        out = await self._act(mcp, tab_id, {"action": "fill", "target": "#name", "value": "Ada"})
        assert out.splitlines()[0].startswith("OK"), out
        assert "value now" in out and "Ada" in out, out
        forms = await self._snapshot(mcp, tab_id, mode="forms")
        assert 'value="Ada"' in forms, forms

    @pytest.mark.asyncio
    async def test_a_text_target_and_a_wait_reach_a_root(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        out = await self._act(
            mcp, tab_id,
            {"action": "click", "target": "Add item"},
            {"action": "wait", "target": "ul > li", "timeout_ms": 5000},
            {"action": "wait", "text_contains": "Version 1", "timeout_ms": 5000})
        assert out.splitlines()[0].startswith("OK"), out
        assert "3/3 steps completed" in out.splitlines()[0], out

    @pytest.mark.asyncio
    async def test_a_closed_root_is_read_when_the_user_turns_the_switch_on_and_not_when_off_again(
            self, mcp, fixtures_server, closed_roots):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        off = await self._act(mcp, tab_id, {"action": "click", "target": "#secret"})
        assert off.splitlines()[0].startswith("FAILED"), f"a closed root was clicked with the switch off:\n{off}"
        assert "Closed shadow roots skipped" in off, "and the failed step says the target may be inside one"

        await closed_roots.set_closed_roots(True)
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        assert '"Secret"' in snap, f"the closed root is read with the switch on:\n{snap}"
        assert "Closed shadow roots skipped" not in snap, "nothing is left out now"
        ref = self._ref_of(snap, "Secret")
        on = await self._act(mcp, tab_id, {"action": "click", "target": ref})
        assert on.splitlines()[0].startswith("OK"), on
        assert 'Secret' in on, on

        # off again, with no reload: the ref it handed out no longer reaches into the root
        await closed_roots.set_closed_roots(False)
        again = await self._act(mcp, tab_id, {"action": "click", "target": ref})
        assert again.splitlines()[0].startswith("FAILED"), f"a ref into a closed root still worked:\n{again}"
        assert '"Secret"' not in await self._snapshot(mcp, tab_id, max_elements=300)

    @pytest.mark.asyncio
    async def test_what_another_extension_draws_in_a_closed_root_does_not_reach_the_agent_unless_the_user_allows_it(
            self, mcp, fixtures_server, closed_roots):
        """A password manager's overlay: a closed root with the account it offers. With the switch
        off, no tool carries one character of it; with it on, they do."""
        tab_id = await self._open(mcp, fixtures_server + "shadow-parts.html")
        every = []
        every.append(await self._snapshot(mcp, tab_id, max_elements=300))
        every.append(await self._snapshot(mcp, tab_id, mode="forms"))
        records = await mcp.call_tool("page_snapshot", {"tab_id": tab_id, "mode": "records"})
        every.append(records['content'])   # no cards on this page: an error text, still a result
        every.append(await self._act(mcp, tab_id, {"action": "click", "target": "Fill"}))
        every.append(await self._act(mcp, tab_id, {"action": "wait", "text_contains": "Account: jane",
                                                   "timeout_ms": 1500}))
        every.append((await mcp.call_tool("page_read", {"tab_id": tab_id}))['content'])
        every.append((await mcp.call_tool("page_read", {"tab_id": tab_id, "format": "text"}))['content'])
        for out in every:
            assert "example.com" not in out, f"leaked:\n{out}"   # the queries above never say the address
        assert "Closed shadow roots skipped" in every[0], every[0]

        await closed_roots.set_closed_roots(True)
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        assert '"Fill jane@example.com"' in snap, snap
        waited = await self._act(mcp, tab_id, {"action": "wait", "text_contains": "Account: jane",
                                               "timeout_ms": 3000})
        assert waited.splitlines()[0].startswith("OK"), waited

    @pytest.mark.asyncio
    async def test_readonly_and_fieldset_disabled_controls_are_refused_not_reported_as_done(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        ro = await self._act(mcp, tab_id, {"action": "fill", "target": "#ro", "value": "changed"})
        assert ro.splitlines()[0].startswith("FAILED"), ro
        assert "read-only" in ro, ro
        locked = await self._act(mcp, tab_id, {"action": "click", "target": "#locked"})
        assert locked.splitlines()[0].startswith("FAILED"), locked
        assert "Element is disabled" in locked, locked
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        line = next(ln for ln in snap.splitlines() if '"Locked button"' in ln)
        assert "[disabled]" in line, line

    # ---- the read cache ------------------------------------------------------

    @pytest.mark.asyncio
    async def test_a_change_inside_a_root_drops_the_cached_read(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-dom.html")
        # markdown carries open shadow roots (Defuddle flattens them); body.innerText, which
        # the text format reads, leaves them out on both engines
        first = (await mcp.call_tool("page_read", {"tab_id": tab_id}))['content']
        assert "Version 1" in first, first
        again = (await mcp.call_tool("page_read", {"tab_id": tab_id}))['content']
        assert "Version 1" in again, "an untouched page reads the same"
        bump = await self._act(mcp, tab_id, {"action": "click", "target": "#bump"})
        assert bump.splitlines()[0].startswith("OK"), bump
        after = (await mcp.call_tool("page_read", {"tab_id": tab_id}))['content']
        assert "Version 2 after the bump" in after, (
            "the text changed inside a shadow root; a copy cached before it must not be served:\n"
            + after)

    # ---- every limit, by name -------------------------------------------------

    @pytest.mark.asyncio
    async def test_depth_limit_is_named_in_the_snapshot(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=depth")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        assert '"Level 10"' in snap and '"Level 11"' not in snap, snap
        assert ("Shadow DOM limit reached: shadow roots nested more than 10 levels deep were "
                "not read (cap 10)") in snap, snap
        assert "missing from this snapshot" in snap, snap

    @pytest.mark.asyncio
    async def test_the_first_call_on_a_page_reports_only_what_it_read(self, mcp, fixtures_server):
        # the depth case holds a chain of 12 roots; a snapshot of #front-box never walks it
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=depth")
        snap = await self._snapshot(mcp, tab_id, root="#front-box")
        assert '"Front button"' in snap, snap
        assert "Shadow DOM limit reached" not in snap, snap   # the page title says "limits"

    @pytest.mark.asyncio
    async def test_a_wait_for_an_absence_past_a_limit_says_the_element_may_still_be_there(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=depth")
        out = await self._act(mcp, tab_id, {"action": "wait", "target": ".deep-spinner", "gone": True,
                                            "timeout_ms": 3000})
        assert out.splitlines()[0].startswith("OK"), out
        assert "Shadow DOM limit reached: shadow roots nested more than 10 levels deep" in out, out
        assert "so the element may still be there, inside it." in out, out

    @pytest.mark.asyncio
    async def test_roots_limit_is_named_in_the_snapshot_and_in_a_failed_step_and_in_a_read(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=roots")
        snap = await self._snapshot(mcp, tab_id, max_elements=2000)
        assert "Shadow DOM limit reached: 1000 shadow roots walked (cap 1000)" in snap, snap[-600:]
        assert "at least 5 further roots were not read" in snap, snap[-600:]
        assert '"Root 999"' in snap and '"Root 1004"' not in snap, "the cap is the line the walk stopped at"
        # a target in a root past the cap is not found, and the failure says why
        out = await self._act(mcp, tab_id, {"action": "click", "target": "#b1004"})
        assert out.splitlines()[0].startswith("FAILED"), out
        assert "Shadow DOM limit reached: 1000 shadow roots walked (cap 1000)" in out, out
        assert "so the target may be inside them." in out, out
        # and the read cache says it cannot watch the roots past the cap
        read = (await mcp.call_tool("page_read", {"tab_id": tab_id, "format": "text"}))['content']
        assert "Shadow DOM limit reached: 1000 shadow roots walked (cap 1000)" in read, read[:800]
        assert "can return text up to 120 s old" in read, read[:800]

    @pytest.mark.asyncio
    async def test_scan_limit_is_named_in_the_snapshot_and_in_a_failed_step(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=scan")
        snap = await self._snapshot(mcp, tab_id)
        assert '"Beyond the scan"' not in snap, "the root after the budget was never looked for"
        assert ("Shadow DOM limit reached: 100000 elements scanned for shadow roots (cap 100000); "
                "the rest of the page was not scanned") in snap, snap
        out = await self._act(mcp, tab_id, {"action": "click", "target": "#beyond"})
        assert out.splitlines()[0].startswith("FAILED"), out
        assert "Shadow DOM limit reached: 100000 elements scanned for shadow roots" in out, out

    @pytest.mark.asyncio
    async def test_records_limit_for_roots_is_named_in_a_records_snapshot(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=records")
        snap = await self._snapshot(mcp, tab_id, mode="records")
        assert "Records (" in snap, snap
        assert ("Shadow DOM limit reached: 20000 elements examined for repeated cards (cap 20000); "
                "shadow roots the budget had no room for were not read, so card lists inside "
                "them were not considered.") in snap, snap
        assert len(re.findall(r"^  \d+ \"Phone", snap, re.M)) == 8, "the group it found is whole" 
        assert "Records limit reached" not in snap, "the document itself fit the budget"

    @pytest.mark.asyncio
    async def test_records_limit_of_a_document_with_no_root_does_not_blame_shadow_dom(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=records-light")
        snap = await self._snapshot(mcp, tab_id, mode="records")
        assert "Records (" in snap, snap
        assert ("Records limit reached: 20000 elements examined for repeated cards (cap 20000); "
                "card lists that start past element 20000 were not considered.") in snap, snap
        assert len(re.findall(r"^  \d+ \"Phone", snap, re.M)) == 8, "the group it found is whole" 
        assert "Shadow DOM limit reached" not in snap, snap   # the page title says "limits"

    # ---- names the page chooses --------------------------------------------------

    @pytest.mark.asyncio
    async def test_a_page_that_names_form_controls_after_dom_properties_still_snapshots_and_acts(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-clobber.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        for name in ("Pay now", "In the form", "Inside the root"):
            assert f'"{name}"' in snap, f"{name} missing:\n{snap}"
        out = await self._act(mcp, tab_id, {"action": "click", "target": "Pay now"})
        assert out.splitlines()[0].startswith("OK"), out
        out = await self._act(mcp, tab_id, {"action": "click", "target": "In the form"})
        assert out.splitlines()[0].startswith("OK"), out

    @pytest.mark.asyncio
    async def test_a_decoy_named_host_does_not_widen_a_scope(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-clobber.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        ref_b = self._ref_of(snap, "Delete B")
        out = await self._act(mcp, tab_id, {"action": "click", "target": ref_b, "within": "#rowA"})
        assert out.splitlines()[0].startswith("FAILED"), out
        assert "NOT inside within" in out, out

    # ---- records hand back the root with the selector ---------------------------------

    @pytest.mark.asyncio
    async def test_records_in_a_root_hand_back_root_and_selector_together(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=records-root")
        snap = await self._snapshot(mcp, tab_id, mode="records")
        assert "6 records" in snap, snap
        assert 'in the shadow root of #grid-host: pass root="#grid-host" with item_selector="div"' in snap, snap
        again = await self._snapshot(mcp, tab_id, mode="records", root="#grid-host", item_selector="div")
        assert "6 records" in again, again
        assert "Product number 0 long title" in again, again

    @pytest.mark.asyncio
    async def test_a_root_id_with_a_quote_and_a_space_can_be_passed_back_as_printed(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-caps.html?case=records-quoted")
        snap = await self._snapshot(mcp, tab_id, mode="records")
        m = re.search(r'pass root="(.+?)" with item_selector="([^"]*)"', snap)
        assert m, snap
        root, item = m.group(1), m.group(2)
        assert root == '#a\\"b\\ c', root   # the characters  #a\"b\ c
        again = await self._snapshot(mcp, tab_id, mode="records", root=root, item_selector=item)
        assert "4 records" in again, again

    # ---- host labels, hidden text, aria-readonly, slot order -----------------------------------

    @pytest.mark.asyncio
    async def test_two_copies_under_look_alike_parents_are_told_apart_by_the_host_ref(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-parts.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        line_a = next(ln for ln in snap.splitlines() if '"Pick A"' in ln)
        line_b = next(ln for ln in snap.splitlines() if '"Pick B"' in ln)
        label_a = re.search(r"in-shadow-of=(.+?)(?: \[|$)", line_a).group(1)
        label_b = re.search(r"in-shadow-of=(.+?)(?: \[|$)", line_b).group(1)
        assert label_a == "div > div > div > x-plan", line_a
        assert re.fullmatch(r"e\d+", label_b), f"the second copy cannot be named by a selector: {line_b}"
        only_b = await self._snapshot(mcp, tab_id, root=label_b)
        assert '"Pick B"' in only_b and '"Pick A"' not in only_b, only_b
        only_a = await self._snapshot(mcp, tab_id, root=label_a)
        assert '"Pick A"' in only_a and '"Pick B"' not in only_a, only_a
        out = await self._act(mcp, tab_id,
                              {"action": "click", "target": "Pick B", "within": label_b})
        assert out.splitlines()[0].startswith("OK"), out

    @pytest.mark.asyncio
    async def test_text_that_visibility_hides_in_a_root_is_not_on_screen(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-parts.html")
        shown = await self._act(mcp, tab_id,
                                {"action": "wait", "text_contains": "Open menu", "timeout_ms": 3000})
        assert shown.splitlines()[0].startswith("OK"), shown
        hidden = await self._act(mcp, tab_id,
                                 {"action": "wait", "text_contains": "Delete account", "timeout_ms": 1500})
        assert hidden.splitlines()[0].startswith("FAILED"), f"hidden text matched a wait:\n{hidden}"
        gone = await self._act(mcp, tab_id, {"action": "wait", "text_contains": "Loading results",
                                              "gone": True, "timeout_ms": 3000})
        assert gone.splitlines()[0].startswith("OK"), f"a hidden spinner is gone:\n{gone}"

    @pytest.mark.asyncio
    async def test_aria_readonly_on_a_control_that_is_not_a_native_field_refuses_fill(
            self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-parts.html")
        out = await self._act(mcp, tab_id, {"action": "fill", "target": "#ce", "value": "changed"})
        assert out.splitlines()[0].startswith("FAILED"), out
        assert 'aria-readonly="true"' in out, out
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        for name in ("fixed text", "in a root"):
            line = next(ln for ln in snap.splitlines() if f'"{name}"' in ln)
            assert "[readonly]" in line, line

    @pytest.mark.asyncio
    async def test_slotted_light_children_are_listed_where_their_slot_is(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-parts.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        order = [n for n in re.findall(r'- e\d+ button "([^"]*)"', snap)
                 if n.startswith(("Root", "Slotted"))]
        assert order == ["Root close", "Slotted header", "Slotted body", "Root cancel",
                         "Slotted default", "Root ok"], order

    @pytest.mark.asyncio
    async def test_a_slot_with_something_assigned_does_not_show_its_fallback_to_a_wait(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-parts.html")
        gone = await self._act(mcp, tab_id, {"action": "wait", "text_contains": "Loading placeholder",
                                              "gone": True, "timeout_ms": 3000})
        assert gone.splitlines()[0].startswith("OK"), f"the placeholder is not drawn, so it is gone:\n{gone}"
        real = await self._act(mcp, tab_id, {"action": "wait", "text_contains": "Real content", "timeout_ms": 3000})
        assert real.splitlines()[0].startswith("OK"), real

    @pytest.mark.asyncio
    async def test_aria_readonly_counts_on_a_contenteditable_the_snapshot_calls_a_textbox(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-parts.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        line = next(ln for ln in snap.splitlines() if '"fixed too"' in ln)
        assert "textbox" in line and "[readonly]" in line, line
        out = await self._act(mcp, tab_id, {"action": "fill", "target": "#ce2", "value": "changed"})
        assert out.splitlines()[0].startswith("FAILED") and 'aria-readonly="true"' in out, out

    @pytest.mark.asyncio
    async def test_a_light_child_forwarded_through_two_slots_is_listed_where_it_is_drawn(self, mcp, fixtures_server):
        tab_id = await self._open(mcp, fixtures_server + "shadow-parts.html")
        snap = await self._snapshot(mcp, tab_id, max_elements=300)
        order = [n for n in re.findall(r'- e\d+ button "([^"]*)"', snap) if n.startswith(("Inner", "Outer", "Nested"))]
        assert order == ["Inner before", "Nested L", "Inner after", "Outer own"], order

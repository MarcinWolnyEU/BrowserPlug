"""`page_screenshot(viewports=...)`: reading the list of sizes (server/tools/viewport_spec.py).

Pure functions, no browser. The refusals are a contract: each ends with a complete call to
copy, and a refused call never reaches the wire.
"""

import pytest

import test_imports  # noqa: F401  (path setup)

from server.tools.viewport_spec import (MAX_VIEWPORTS, TAB_PLACEHOLDER, Viewport, default_height,
                                        example_call, parse_viewports, selector_conflict)

EXAMPLE_CALL = example_call()


@pytest.mark.parametrize("width, height", [
    (200, 812), (375, 812), (480, 812),       # a phone
    (481, 1024), (768, 1024), (1024, 1024),   # a tablet
    (1025, 800), (1280, 800), (3840, 800),    # a desktop window
])
def test_a_bare_width_gets_its_default_height(width, height):
    assert default_height(width) == height
    parsed, err = parse_viewports([width])
    assert err is None
    assert parsed == [Viewport(width, height, False)]


@pytest.mark.parametrize("entry, want", [
    ("375x812", Viewport(375, 812)),
    ("375X812", Viewport(375, 812)),
    (" 375 x 812 ", Viewport(375, 812)),
    ("375×812", Viewport(375, 812)),
    ("1280", Viewport(1280, 800)),
    (1280, Viewport(1280, 800)),
    (1280.0, Viewport(1280, 800)),
    ("375x812@touch", Viewport(375, 812, True)),
    ("375x812@TOUCH", Viewport(375, 812, True)),
    ("390@touch", Viewport(390, 812, True)),
    ("390 @ touch", Viewport(390, 812, True)),
    ("200x200", Viewport(200, 200)),
    ("3840x2400", Viewport(3840, 2400)),
])
def test_entries_the_spec_names(entry, want):
    parsed, err = parse_viewports([entry])
    assert err is None
    assert parsed == [want]


def test_order_and_duplicates_are_kept():
    parsed, err = parse_viewports(["375x812", "375x812@touch", "375x812", 1280])
    assert err is None
    assert parsed == [Viewport(375, 812), Viewport(375, 812, True), Viewport(375, 812),
                      Viewport(1280, 800)]


def test_the_wire_form_and_the_name():
    assert Viewport(375, 812, True).wire() == {"w": 375, "h": 812, "touch": True}
    assert Viewport(375, 812).wire() == {"w": 375, "h": 812, "touch": False}
    assert Viewport(375, 812, True).text() == "375x812 touch"
    assert Viewport(375, 812).text() == "375x812"


@pytest.mark.parametrize("bad", [
    "abc", "", "375x", "x812", "375x812x3", "375@mobile", "375x812@touchy", "-375", "375.5",
    "375,812", "0x0", "1e3", True, None, 12.5, [375], {"w": 375},
])
def test_unparseable_entries_are_refused_with_a_call_to_copy(bad):
    parsed, err = parse_viewports([bad])
    assert parsed is None
    assert err.startswith("Error: viewports entry")
    assert err.endswith(EXAMPLE_CALL)


@pytest.mark.parametrize("bad", ["199x812", "375x199", "3841x812", "375x2401", 100, 5000, "0", "99999"])
def test_out_of_range_entries_are_refused_with_the_limits(bad):
    parsed, err = parse_viewports([bad])
    assert parsed is None
    assert "out of range (width 200 to 3840, height 200 to 2400)" in err
    assert err.endswith(EXAMPLE_CALL)


def test_the_count_is_one_to_eight():
    assert parse_viewports([375] * MAX_VIEWPORTS)[1] is None
    parsed, err = parse_viewports([375] * (MAX_VIEWPORTS + 1))
    assert parsed is None
    assert "1 to 8 sizes, got 9" in err and err.endswith(EXAMPLE_CALL)
    parsed, err = parse_viewports([])
    assert parsed is None
    assert "1 to 8 sizes, got 0" in err


@pytest.mark.parametrize("bad", ["375x812", 375, None, {"w": 375}])
def test_a_list_is_required(bad):
    parsed, err = parse_viewports(bad)
    assert parsed is None
    assert err == f"Error: viewports must be a list of sizes. A correct call: {EXAMPLE_CALL}"


def test_the_example_call_is_itself_valid_and_in_schema_order():
    # The refusals teach by example, so the example has to pass its own check.
    assert EXAMPLE_CALL == ("page_screenshot(tab_id=<your tab's id>, "
                            'viewports=["375x812", "768x1024", "1280"])')
    parsed, err = parse_viewports(["375x812", "768x1024", "1280"])
    assert err is None and len(parsed) == 3


def test_no_refusal_hard_codes_a_tab_id():
    # the repo's convention: the caller's own id when known, else a placeholder
    assert TAB_PLACEHOLDER == "<your tab's id>"
    for bad in (["abc"], [100], [], "x"):
        _parsed, err = parse_viewports(bad)
        assert "tab_id=<your tab's id>" in err and "tab_id=12" not in err
        _parsed, err = parse_viewports(bad, 41)
        assert "tab_id=41," in err and TAB_PLACEHOLDER not in err
    assert example_call(9, '["390x844@touch"]') == 'page_screenshot(tab_id=9, viewports=["390x844@touch"])'


def test_the_selector_refusal_shows_both_ways_out():
    text = selector_conflict()
    assert text.startswith("Error: selector and viewports cannot be combined")
    assert 'page_screenshot(tab_id=<your tab\'s id>, selector="#card")' in text
    assert EXAMPLE_CALL in text
    assert 'page_screenshot(tab_id=3, selector="#card")' in selector_conflict(3)

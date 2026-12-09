"""server/tools/server_icons.py: the icons announced in serverInfo."""

import base64

import test_imports  # noqa: F401  (path setup)
from server.tools import server_icons as icons_mod
from server.tools.server_icons import ICON_DIR, ICON_FILES, server_icons

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def test_the_checkout_announces_both_icons_as_png_data_uris():
    icons = server_icons()
    assert icons is not None and [i.sizes for i in icons] == [["32x32"], ["48x48"]]
    for icon, (rel, _) in zip(icons, ICON_FILES):
        prefix = "data:image/png;base64,"
        assert icon.src.startswith(prefix) and icon.mime_type == "image/png"
        data = base64.b64decode(icon.src[len(prefix):])
        assert data.startswith(PNG_MAGIC)
        assert data == (ICON_DIR / rel).read_bytes()


def test_the_wire_form_uses_mimetype_and_stays_small():
    dumped = [i.model_dump(by_alias=True, mode="json", exclude_none=True) for i in server_icons()]
    assert all(set(d) == {"src", "mimeType", "sizes"} for d in dumped)
    assert sum(len(d["src"]) for d in dumped) < 8000, "the initialize reply carries these"


def test_a_missing_file_is_left_out_and_none_at_all_gives_none(tmp_path):
    icons_mod._icon_dicts.cache_clear()
    try:
        assert server_icons(tmp_path) is None
        (tmp_path / "app").mkdir()
        (tmp_path / "app" / "icon-48.png").write_bytes(PNG_MAGIC + b"x")
        icons_mod._icon_dicts.cache_clear()  # read once per process; this folder changed
        only = server_icons(tmp_path)
        assert only is not None and [i.sizes for i in only] == [["48x48"]]
    finally:
        icons_mod._icon_dicts.cache_clear()


def test_each_call_returns_a_fresh_list():
    assert server_icons() is not server_icons()

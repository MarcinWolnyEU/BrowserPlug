"""The icons BrowserPlug announces in `serverInfo.icons` (MCP 2025-11-25 `Implementation`).

A client that shows its MCP servers in a list (Claude Desktop's connector rail, for one)
draws the server's icon from here; a server with none gets a blank or generic slot.

The icons travel as `data:` URIs. An `https:` URL would make every client fetch from the
network to draw a local server, and a URL served by BrowserPlug itself would only answer
while the server runs and would need the HTTP gate to let it through.

Two sizes from `assets/icons/`, and the client picks by `sizes`: the bold 32 px tile for
small slots, where the app icon's window detail turns to mud, and the 48 px app icon for
everything larger. Together they add about 5.5 KB to the initialize reply, which a
connection receives once and the model never sees.

Stdlib only, no side effects at import. A checkout without the files (a trimmed install)
announces no icons rather than failing the handshake.
"""

import base64
import logging
from functools import lru_cache
from pathlib import Path
from typing import List, Optional, Tuple

import mcp_types

logger = logging.getLogger(__name__)

ICON_DIR = Path(__file__).resolve().parents[2] / "assets" / "icons"

# (path under ICON_DIR, the `sizes` entry). Smallest first.
ICON_FILES: Tuple[Tuple[str, str], ...] = (
    ("tile/icon-32.png", "32x32"),
    ("app/icon-48.png", "48x48"),
)


@lru_cache(maxsize=None)
def _icon_dicts(icon_dir: Path) -> Tuple[Tuple[str, str], ...]:
    out = []
    for rel, size in ICON_FILES:
        try:
            data = (icon_dir / rel).read_bytes()
        except OSError as exc:
            logger.warning("server icon %s not announced: %s", rel, exc)
            continue
        out.append(("data:image/png;base64," + base64.b64encode(data).decode("ascii"), size))
    return tuple(out)


def server_icons(icon_dir: Optional[Path] = None) -> Optional[List[mcp_types.Icon]]:
    """The `serverInfo.icons` list, or None when no icon file could be read (the SDK then
    leaves the key out). A fresh list each call: the SDK keeps what it is given."""
    found = _icon_dicts(icon_dir or ICON_DIR)
    if not found:
        return None
    return [mcp_types.Icon(src=src, mime_type="image/png", sizes=[size]) for src, size in found]

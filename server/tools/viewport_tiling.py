"""Where each viewport goes in the one image of a multi-size screenshot, and at what scale.

Pure and stdlib-only: no browser, no I/O. The server measures nothing itself; the extension
reports each frame's size and content height (`viewports.prepare`), this module answers with
a layout (`viewports.capture`), and the extension draws it.

The objective: one common scale `s` for every tile, as large as the budget allows, never
above 1. The budget is a long edge of at most `MAX_EDGE` px and an area of at most
`MAX_AREA` px (the output, so CSS px times `s`). A caption strip of `CAPTION_H` px sits above
every tile, tiles are `GUTTER` px apart, and none of those is scaled. Ties go to the smaller
area, then to fewer segments, then to whichever candidate came first in a fixed order, so the
same input always gives the same layout.

A candidate is a packing and, for full-page tiles, a split. A packing groups the tiles into
rows (a shelf: tiles side by side, rows stacked) or into columns (tiles stacked, columns side
by side). Only the grouping decides the size, never the order inside a group, so the search
runs over set partitions: every ordering and row break the obvious "all permutations, all
compositions" search could reach is among them, at a fraction of the cost. For seven or
eight tiles the partitions come from one height-sorted order instead (all compositions of
it), which keeps the search small.

A full-page tile may be cut into `k` side-by-side columns of equal source height (they differ
by at most one px), each at least a viewport tall, under one caption with a `SEAM` px gap
between columns. That turns a long narrow strip into a block closer to the canvas shape, so
`s` rises. `k` is chosen with the packing: tried exhaustively while that is cheap, and by
coordinate descent from three starting points otherwise (`EXACT_EVALUATIONS`). The descent
scores each split vector on a small family of groupings (the sorted order cut into a few
groups of equal load) and the winner is then settled on the larger one, so the worst input
(eight full-page tiles) takes about 15 ms and the search never holds a thread for long;
`viewport_shot` still runs it off the event loop.

Size model. Widths and heights are affine in `s`, so the largest `s` for one candidate is
closed form: the edge limits are linear and the area limit is one quadratic per row (or per
column). A column's width is bounded by its widest tile plus the largest seam among its
tiles; that overstates a mixed column by at most `MAX_SPLIT - 1` seams (10 px) and is never
too small. The layout itself uses integer pixels, rounded down, so it always fits the
budget the model promised.
"""

from dataclasses import dataclass, replace
from functools import lru_cache
from itertools import product
from math import floor, sqrt
from typing import Any, Dict, Iterator, List, Optional, Sequence, Tuple

CAPTION_H = 18
GUTTER = 6
SEAM = 2
MAX_EDGE = 1600
MAX_AREA = 1_600_000
MAX_SPLIT = 6
MAX_CONTENT_H = 20_000
# Pictures one `viewports.capture` may take (a frame height of a segment each). The extension
# stops at a soft limit of 32 s and draws the rest blank, so the server cuts the pages first.
MAX_CAPTURES = 60
# What one character of a caption costs in output pixels: a guess for the 11 px label font the
# extension draws with, plus a little air. The server shortens a caption to the width of its
# tile (`fit_caption`) because the extension only draws the text it is given.
CAPTION_CHAR_PX = 7
CAPTION_PAD_PX = 4

# Candidate evaluations (about 12 microseconds each) the search may spend. The exact search
# over split counts runs while the number of candidates stays under EXACT_EVALUATIONS; past that
# the split counts come from coordinate descent, which stops after DESCENT_EVALUATIONS, and the
# winner is then settled on the larger family. Worst case about 40 ms on the development box.
EXACT_EVALUATIONS = 2_500
DESCENT_EVALUATIONS = 2_000
_DESCENT_ROUNDS = 6
# Groups the cheap family tries: more rows or columns than this never helped the 1600 px edge.
_GREEDY_GROUPS = 4
_ROWS, _COLUMNS = 0, 1
_SCALE_UNIT = 10 ** 9


@dataclass(frozen=True)
class Tile:
    """One viewport frame to place. Sizes are CSS px as the extension measured them."""
    index: int
    label: str
    w: int
    h_view: int
    h_content: int = 0
    full_page: bool = False
    caption: str = ""


@dataclass(frozen=True)
class Segment:
    """A band of the source frame, `src_y`..`src_y + src_h`, drawn at `dst_x`, `dst_y`."""
    src_y: int
    src_h: int
    dst_x: int
    dst_y: int
    dst_w: int
    dst_h: int


@dataclass(frozen=True)
class Caption:
    x: int
    y: int
    w: int
    h: int
    text: str


@dataclass(frozen=True)
class PlacedTile:
    index: int
    label: str
    caption: Caption
    segments: Tuple[Segment, ...]
    x: int                 # top-left of the picture, just under the caption
    y: int
    width: int             # the picture's size, seams included
    height: int
    source_height: int     # CSS px of the frame the segments cover
    truncated: bool        # the page was taller than MAX_CONTENT_H

    @property
    def columns(self) -> int:
        return len(self.segments)


@dataclass(frozen=True)
class Layout:
    scale: float
    width: int
    height: int
    tiles: Tuple[PlacedTile, ...]      # in input order
    orientation: str                   # "rows" or "columns"
    groups: Tuple[Tuple[int, ...], ...]  # tile positions per row or column

    def to_wire(self) -> Dict[str, Any]:
        """The `layout` of a `viewports.capture` request."""
        return {
            "scale": self.scale, "width": self.width, "height": self.height,
            "tiles": [{
                "index": t.index,
                "caption": {"x": t.caption.x, "y": t.caption.y, "w": t.caption.w,
                            "h": t.caption.h, "text": t.caption.text},
                "segments": [{"srcY": s.src_y, "srcH": s.src_h, "dstX": s.dst_x,
                              "dstY": s.dst_y, "dstW": s.dst_w, "dstH": s.dst_h}
                             for s in t.segments],
            } for t in self.tiles],
        }


def fit_caption(text: str, label: str, width: int) -> str:
    """`text` shortened to what a caption strip `width` px wide can show.

    A parenthetical goes first and as one unit (`B 390x844 (touch not applied)` becomes
    `B 390x844`, never `B 390x844 (touch`), then whole trailing words (`B 768x1024 touch`
    becomes `B 768x1024`), then the size is cut with an ellipsis, and at the end only the label
    stays, because the label is what the summary lines refer to. A strip too narrow for even
    the label keeps its first character."""
    room = max(1, (width - CAPTION_PAD_PX) // CAPTION_CHAR_PX)
    if len(text) <= room:
        return text
    cut = text.find(" (")
    if cut > 0:
        text = text[:cut]
        if len(text) <= room:
            return text
    words = text.split()
    while len(words) > 2 and len(" ".join(words)) > room:
        words.pop()
    short = " ".join(words)
    if len(short) <= room:
        return short
    if room >= len(label) + 3:
        return short[:room - 1] + "\u2026"
    return label[:room]


def source_height(tile: Tile) -> Tuple[int, bool]:
    """(CSS px of the frame to capture, whether the page was cut at MAX_CONTENT_H).

    A full-page tile is as tall as its page, never shorter than its frame: the frame is
    what the viewport looks like, and a short page still fills it."""
    if not tile.full_page:
        return tile.h_view, False
    height = max(tile.h_view, tile.h_content)
    if height > MAX_CONTENT_H:
        return MAX_CONTENT_H, True
    return height, False


def max_split(tile: Tile, height: int) -> int:
    """The most columns a tile may be cut into: each stays at least one viewport tall."""
    if not tile.full_page:
        return 1
    return max(1, min(MAX_SPLIT, height // tile.h_view))


def column_heights(height: int, k: int) -> List[int]:
    """`height` split into `k` parts that differ by at most one, longest first."""
    base, extra = divmod(height, k)
    return [base + 1] * extra + [base] * (k - extra)


# --------------------------------------------------------------------------------------
# Candidate generation
# --------------------------------------------------------------------------------------

@lru_cache(maxsize=None)
def _set_partitions(n: int) -> Tuple[Tuple[Tuple[int, ...], ...], ...]:
    """Every way to group positions 0..n-1, blocks ordered by their first position."""
    found: List[Tuple[Tuple[int, ...], ...]] = []

    def grow(i: int, blocks: List[List[int]]) -> None:
        if i == n:
            found.append(tuple(tuple(b) for b in blocks))
            return
        for block in blocks:
            block.append(i)
            grow(i + 1, blocks)
            block.pop()
        blocks.append([i])
        grow(i + 1, blocks)
        blocks.pop()

    grow(0, [])
    return tuple(found)


def _compositions(order: Sequence[int]) -> Iterator[Tuple[Tuple[int, ...], ...]]:
    """Every way to cut `order` into consecutive groups, normalised like _set_partitions."""
    n = len(order)
    for mask in range(1 << (n - 1)):
        groups: List[List[int]] = [[order[0]]]
        for j in range(1, n):
            if mask >> (j - 1) & 1:
                groups.append([order[j]])
            else:
                groups[-1].append(order[j])
        yield tuple(sorted((tuple(sorted(g)) for g in groups), key=lambda g: g[0]))


_FULL, _SORTED, _GREEDY = "full", "sorted", "greedy"


def _normal(groups: Sequence[Sequence[int]]) -> Tuple[Tuple[int, ...], ...]:
    """Groups with positions ascending inside each and blocks ordered by their first position."""
    return tuple(sorted((tuple(sorted(g)) for g in groups), key=lambda g: g[0]))


def _greedy_cuts(order: Sequence[int], load: Sequence[int], g: int
                 ) -> Tuple[Tuple[int, ...], ...]:
    """`order` cut into `g` consecutive groups of about equal total `load`."""
    total = sum(load[i] for i in order)
    n = len(order)
    groups: List[List[int]] = []
    cur: List[int] = []
    seen = 0
    for pos, i in enumerate(order):
        cur.append(i)
        seen += load[i]
        left_groups = g - len(groups) - 1
        if left_groups > 0 and (seen * g >= total * (len(groups) + 1)
                                or n - pos - 1 == left_groups):
            groups.append(cur)
            cur = []
    if cur:
        groups.append(cur)
    return _normal(groups)


def _arrangements(n: int, family: str, aw: Sequence[int], ah: Sequence[int]
                  ) -> Iterator[Tuple[int, Tuple[Tuple[int, ...], ...]]]:
    """(orientation, groups) candidates of one family.

    full: every set partition. sorted: every composition of one order. greedy: the sorted order
    cut into 1 to _GREEDY_GROUPS groups of about equal load, a few per orientation. Rows want
    tiles of one height together and balanced widths; columns the other way round."""
    if family == _FULL:
        for orient in (_ROWS, _COLUMNS):
            for groups in _set_partitions(n):
                yield orient, groups
        return
    for orient, key, load in ((_ROWS, ah, aw), (_COLUMNS, aw, ah)):
        order = sorted(range(n), key=lambda i: (-key[i], i))
        if family == _SORTED:
            for groups in _compositions(order):
                yield orient, groups
        else:
            for g in range(1, min(n, _GREEDY_GROUPS) + 1):
                yield orient, _greedy_cuts(order, load, g)


def _arrangement_count(n: int, family: str) -> int:
    if family == _FULL:
        return 2 * len(_set_partitions(n))
    if family == _SORTED:
        return 2 * (1 << (n - 1))
    return 2 * min(n, _GREEDY_GROUPS)


# --------------------------------------------------------------------------------------
# Size model: the largest scale for one candidate
# --------------------------------------------------------------------------------------

def _positive_root(alpha: float, beta: float, gamma: float) -> float:
    """The positive root of alpha s^2 + beta s + gamma, for gamma < 0; 0 when there is none."""
    if gamma >= 0:
        return 0.0
    return -2.0 * gamma / (beta + sqrt(beta * beta - 4.0 * alpha * gamma))


def _fit(orient: int, groups: Tuple[Tuple[int, ...], ...], aw: Sequence[int],
         bw: Sequence[int], ah: Sequence[int], edge: int, max_area: int
         ) -> Optional[Tuple[float, float]]:
    """(largest scale, area at that scale) for one candidate, or None if it cannot fit.

    Width and height are max-of-affine in the scale: `a * s + b`. Rows give one affine
    height and one affine width per row; columns the other way round."""
    if orient == _ROWS:
        widths: List[Tuple[int, int]] = []
        tall = 0
        for group in groups:
            a, b, row_h = 0, GUTTER * (len(group) - 1), 0
            for i in group:
                a += aw[i]
                b += bw[i]
                if ah[i] > row_h:
                    row_h = ah[i]
            widths.append((a, b))
            tall += row_h
        n = len(groups)
        heights = [(tall, CAPTION_H * n + GUTTER * (n - 1))]
    else:
        heights = []
        a, b = 0, GUTTER * (len(groups) - 1)
        for group in groups:
            widest, seam, stack = 0, 0, 0
            for i in group:
                if aw[i] > widest:
                    widest = aw[i]
                if bw[i] > seam:
                    seam = bw[i]
                stack += ah[i]
            a += widest
            b += seam
            n = len(group)
            heights.append((stack, CAPTION_H * n + GUTTER * (n - 1)))
        widths = [(a, b)]
    s = 1.0
    for slope, const in widths + heights:
        s = min(s, (edge - const) / slope)
    for wa, wb in widths:
        for ha, hb in heights:
            s = min(s, _positive_root(wa * ha, wa * hb + wb * ha, wb * hb - max_area))
    if s <= 0:
        return None
    width = max(wa * s + wb for wa, wb in widths)
    height = max(ha * s + hb for ha, hb in heights)
    return s, width * height


def _safe_scale(s: float) -> float:
    """The scale a candidate is given: 1 when float noise left it just under, otherwise a hair
    under the computed one, so rounding in the arithmetic never lets a layout overshoot."""
    if s >= 1.0 - 1e-9:
        return 1.0
    return s * (1.0 - 1e-12)


# --------------------------------------------------------------------------------------
# The search
# --------------------------------------------------------------------------------------

@dataclass(frozen=True)
class _Found:
    key: Tuple[int, int, int]        # (-scale in 1e-9 units, area, segments): smaller is better
    ks: Tuple[int, ...]
    orient: int
    groups: Tuple[Tuple[int, ...], ...]
    scale: float


def _search(tiles: Sequence[Tile], heights: Sequence[int], edge: int, max_area: int
            ) -> _Found:
    n = len(tiles)
    limits = [max_split(t, h) for t, h in zip(tiles, heights)]
    cache: Dict[Tuple[Tuple[int, ...], str], Optional[_Found]] = {}
    spent = [0]

    def best_for(ks: Tuple[int, ...], family: str) -> Optional[_Found]:
        memo = (ks, family)
        if memo in cache:
            return cache[memo]
        aw = [k * t.w for k, t in zip(ks, tiles)]
        bw = [SEAM * (k - 1) for k in ks]
        ah = [-(-h // k) for k, h in zip(ks, heights)]
        found: Optional[_Found] = None
        for orient, groups in _arrangements(n, family, aw, ah):
            spent[0] += 1
            fit = _fit(orient, groups, aw, bw, ah, edge, max_area)
            if fit is None:
                continue
            scale = _safe_scale(fit[0])
            key = (-floor(scale * _SCALE_UNIT), round(fit[1]), sum(ks))
            if found is None or key < found.key:
                found = _Found(key, ks, orient, groups, scale)
        cache[memo] = found
        return found

    # Up to 6 tiles the final family is every partition; for 7 or 8 it is one sorted order.
    final = _FULL if n <= 6 else _SORTED
    count = 1
    for limit in limits:
        count *= limit
    if count * _arrangement_count(n, final) <= EXACT_EVALUATIONS:
        best: Optional[_Found] = None
        for ks in product(*(range(1, limit + 1) for limit in limits)):
            found = best_for(ks, final)
            if found is not None and (best is None or found.key < best.key):
                best = found
        if best is None:
            raise ValueError("the budget is too small for the tiles")
        return best

    cheap = _FULL if n <= 3 else _SORTED if n <= 5 else _GREEDY
    starts: List[Tuple[int, ...]] = []
    for start in (
            # about as wide as tall once cut: k * w ~ height / k
            tuple(max(1, min(limit, round(sqrt(h / t.w)))) for t, h, limit
                  in zip(tiles, heights, limits)),
            tuple(1 for _ in tiles),
            tuple(limits)):
        if start not in starts:
            starts.append(start)
    best = None
    for start in starts:
        ks = start
        here = best_for(ks, cheap)
        for _ in range(_DESCENT_ROUNDS):
            improved = False
            for i, limit in enumerate(limits):
                for k in range(1, limit + 1):
                    if k == ks[i] or spent[0] >= DESCENT_EVALUATIONS:
                        continue
                    candidate = ks[:i] + (k,) + ks[i + 1:]
                    found = best_for(candidate, cheap)
                    if found is not None and (here is None or found.key < here.key):
                        ks, here, improved = candidate, found, True
            if not improved or spent[0] >= DESCENT_EVALUATIONS:
                break
        if here is not None and (best is None or here.key < best.key):
            best = here
    if best is None:
        raise ValueError("the budget is too small for the tiles")
    # The descent ran on the cheap family; settle the winner on the larger one.
    polished = best_for(best.ks, final)
    if polished is not None and polished.key < best.key:
        best = polished
    return best


# --------------------------------------------------------------------------------------
# From the winning candidate to pixels
# --------------------------------------------------------------------------------------

def scaled(px: int, scale: float) -> int:
    """`px` CSS pixels at `scale`, rounded down, at least 1.

    The scale is a hair under the exact answer (`_safe_scale`), so the product is nudged up by
    1e-6 px: a tile that should fill the edge exactly (3840 px at 1600/3840) is not left one
    pixel short. The nudge is far below anything that could push a layout over the budget
    (under 1e-4 px over all of a layout's 48 segments, and sizes are whole pixels)."""
    return max(1, floor(px * scale + 1e-6))


def _picture(tile: Tile, height: int, k: int, scale: float
             ) -> Tuple[List[Tuple[int, int, int, int, int]], int, int]:
    """([(src_y, src_h, rel_x, dst_w, dst_h)], width, height) of one tile's picture."""
    dst_w = scaled(tile.w, scale)
    parts: List[Tuple[int, int, int, int, int]] = []
    x = src_y = tallest = 0
    for part_h in column_heights(height, k):
        dst_h = scaled(part_h, scale)
        parts.append((src_y, part_h, x, dst_w, dst_h))
        x += dst_w + SEAM
        src_y += part_h
        tallest = max(tallest, dst_h)
    return parts, x - SEAM, tallest


def _build(tiles: Sequence[Tile], heights: Sequence[int], cut: Sequence[bool],
           found: _Found) -> Layout:
    scale = found.scale
    pictures = [_picture(t, h, k, scale) for t, h, k in zip(tiles, heights, found.ks)]
    place: Dict[int, Tuple[int, int]] = {}      # tile position -> caption's top-left
    if found.orient == _ROWS:
        y = canvas_w = 0
        for group in found.groups:
            x = 0
            for i in group:
                place[i] = (x, y)
                x += pictures[i][1] + GUTTER
            canvas_w = max(canvas_w, x - GUTTER)
            y += max(CAPTION_H + pictures[i][2] for i in group) + GUTTER
        canvas_h = y - GUTTER
    else:
        x = canvas_h = 0
        for group in found.groups:
            y = 0
            for i in group:
                place[i] = (x, y)
                y += CAPTION_H + pictures[i][2] + GUTTER
            canvas_h = max(canvas_h, y - GUTTER)
            x += max(pictures[i][1] for i in group) + GUTTER
        canvas_w = x - GUTTER
    placed = []
    for i, tile in enumerate(tiles):
        parts, width, height = pictures[i]
        x, y = place[i]
        text = fit_caption(tile.caption or f"{tile.label} {tile.w}x{tile.h_view}", tile.label,
                           width)
        placed.append(PlacedTile(
            index=tile.index, label=tile.label,
            caption=Caption(x, y, width, CAPTION_H, text),
            segments=tuple(Segment(sy, sh, x + rx, y + CAPTION_H, dw, dh)
                           for sy, sh, rx, dw, dh in parts),
            x=x, y=y + CAPTION_H, width=width, height=height,
            source_height=heights[i], truncated=cut[i]))
    return Layout(scale=scale, width=canvas_w, height=canvas_h, tiles=tuple(placed),
                  orientation="rows" if found.orient == _ROWS else "columns",
                  groups=found.groups)


@dataclass(frozen=True)
class Cut:
    """A full-page tile whose page was cut short to keep the number of pictures bounded."""
    index: int
    label: str
    kept: int         # CSS px of the page that stay
    original: int     # CSS px the frame reported


def capture_count(tiles: Sequence[Tile], layout: Layout) -> int:
    """How many pictures the extension takes for `layout`: one per frame height of each
    segment. Each costs a scroll, a settle and a `captureTab`, which is what the time limit of
    `viewports.capture` pays for."""
    view = {t.index: t.h_view for t in tiles}
    return sum(-(-seg.src_h // view[placed.index])
               for placed in layout.tiles for seg in placed.segments)


def plan_capped(tiles: Sequence[Tile], max_captures: int = MAX_CAPTURES
                ) -> Tuple[Layout, Tuple[Cut, ...]]:
    """`plan_tiling`, with the pages cut short when the layout would need more than
    `max_captures` pictures. The tallest pages give way first: a page keeps at most the
    same number of frame heights as every other long page, the largest number that fits.
    A cut tile keeps at least one frame height. Returns the layout and what was cut."""
    layout = plan_tiling(tiles)
    if capture_count(tiles, layout) <= max_captures:
        return layout, ()
    need = {t.index: (-(-source_height(t)[0] // t.h_view) if t.full_page else 1) for t in tiles}

    def capped(m: int) -> List[Tile]:
        return [replace(t, h_content=m * t.h_view) if need[t.index] > m else t for t in tiles]

    # Most m the pictures could allow if every tile were exactly its need (splitting only adds
    # rounding), then the largest m whose real layout fits.
    hi = max(need.values())
    while hi > 1 and sum(min(n, hi) for n in need.values()) > max_captures:
        hi -= 1
    lo = 1
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if capture_count(tiles, plan_tiling(capped(mid))) <= max_captures:
            lo = mid
        else:
            hi = mid - 1
    result = capped(lo)
    cuts = tuple(Cut(t.index, t.label, lo * t.h_view, t.h_content)
                 for t in tiles if need[t.index] > lo)
    return plan_tiling(result), cuts


def plan_tiling(tiles: Sequence[Tile], *, max_edge: int = MAX_EDGE,
                max_area: int = MAX_AREA) -> Layout:
    """The layout of `tiles` in one image. Raises ValueError for no tiles or a size under 1.

    `max_edge` and `max_area` are the budget; they are arguments so a test can shrink it."""
    if not tiles:
        raise ValueError("no tiles to place")
    heights: List[int] = []
    cut: List[bool] = []
    for tile in tiles:
        if tile.w < 1 or tile.h_view < 1:
            raise ValueError(f"tile {tile.label!r} has no size")
        height, truncated = source_height(tile)
        heights.append(height)
        cut.append(truncated)
    found = _search(tiles, heights, max_edge, max_area)
    return _build(tiles, heights, cut, found)


def tile_from_dict(data: Dict[str, Any]) -> Tile:
    """A `Tile` from the dict form the spec names: {label, w, h_view, h_content, full_page}."""
    return Tile(index=int(data.get("index", 0)), label=str(data["label"]), w=int(data["w"]),
                h_view=int(data["h_view"]), h_content=int(data.get("h_content") or 0),
                full_page=bool(data.get("full_page")), caption=str(data.get("caption") or ""))

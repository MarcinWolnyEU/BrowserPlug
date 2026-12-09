"""The layout of a multi-viewport screenshot (server/tools/viewport_tiling.py).

No browser and no I/O. The module is judged on four things: the layout fits the budget in
real pixels, the scale is the largest one the budget allows (checked against an independent
brute-force search), the same input gives the same layout, and the segments of every tile
cover its source height exactly. `check_layout` holds the structural rules once; the
property tests run it over seeded random inputs.
"""

import itertools
import random
import time
from dataclasses import replace

import pytest

import test_imports  # noqa: F401  (path setup)

from server.tools import viewport_tiling
from server.tools.viewport_tiling import (CAPTION_CHAR_PX, CAPTION_H, CAPTION_PAD_PX, GUTTER,
                                          MAX_AREA, MAX_CONTENT_H, MAX_EDGE, MAX_SPLIT, SEAM, Tile,
                                          MAX_CAPTURES, capture_count, column_heights, fit_caption,
                                          max_split, plan_capped, plan_tiling, scaled,
                                          source_height, tile_from_dict)


# --------------------------------------------------------------------------------------
# Rules every layout must satisfy
# --------------------------------------------------------------------------------------

def _rects(layout):
    out = []
    for t in layout.tiles:
        out.append(("caption " + t.label, t.index, t.caption.x, t.caption.y, t.caption.w, t.caption.h))
        for s in t.segments:
            out.append(("segment " + t.label, t.index, s.dst_x, s.dst_y, s.dst_w, s.dst_h))
    return out


def _apart(a, b, gap):
    """Whether two (x, y, w, h) rects are at least `gap` px apart on some axis."""
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    return (ax + aw + gap <= bx or bx + bw + gap <= ax
            or ay + ah + gap <= by or by + bh + gap <= ay)


def check_layout(layout, tiles, edge=MAX_EDGE, area=MAX_AREA):
    assert 0 < layout.scale <= 1
    assert layout.width <= edge and layout.height <= edge
    assert layout.width * layout.height <= area
    assert [t.index for t in layout.tiles] == [t.index for t in tiles]

    rects = _rects(layout)
    for name, _i, x, y, w, h in rects:
        assert w >= 1 and h >= 1, name
        assert x >= 0 and y >= 0 and x + w <= layout.width and y + h <= layout.height, name
    # Different tiles are a gutter apart; the pieces of one tile never overlap.
    for (na, ia, *ra), (nb, ib, *rb) in itertools.combinations(rects, 2):
        if ia != ib:
            assert _apart(ra, rb, GUTTER), (na, nb)
        else:
            assert _apart(ra, rb, 0), (na, nb)

    for placed, tile in zip(layout.tiles, tiles):
        height, truncated = source_height(tile)
        assert placed.source_height == height and placed.truncated == truncated
        segs = placed.segments
        k = len(segs)
        assert 1 <= k <= max_split(tile, height)
        # the segments tile the source height exactly: contiguous from 0, no overlap, no gap
        pos = 0
        for s in segs:
            assert s.src_y == pos
            pos += s.src_h
        assert pos == height
        assert max(s.src_h for s in segs) - min(s.src_h for s in segs) <= 1
        if k > 1:
            assert tile.full_page
            assert all(s.src_h >= tile.h_view for s in segs)
        # never upscaled; one scale for everything
        for s in segs:
            assert s.dst_w == scaled(tile.w, layout.scale) and s.dst_w <= tile.w
            assert s.dst_h == scaled(s.src_h, layout.scale) and s.dst_h <= s.src_h
            assert s.dst_y == placed.caption.y + CAPTION_H == placed.y
        # columns of one tile sit side by side with the seam between them
        for a, b in zip(segs, segs[1:]):
            assert b.dst_x == a.dst_x + a.dst_w + SEAM
        assert placed.caption.h == CAPTION_H
        # the server shortens the text to the strip: the extension draws what it is given
        room = max(1, (placed.caption.w - CAPTION_PAD_PX) // CAPTION_CHAR_PX)
        assert 1 <= len(placed.caption.text) <= room, placed.caption
        assert placed.caption.text[0] == tile.label[0]
        assert placed.caption.x == segs[0].dst_x == placed.x
        assert placed.width == segs[-1].dst_x + segs[-1].dst_w - segs[0].dst_x
        assert placed.height == max(s.dst_h for s in segs)
        assert placed.columns == k


# --------------------------------------------------------------------------------------
# An independent search, written the way the spec describes it
# --------------------------------------------------------------------------------------

def _largest_scale(width_of, height_of, edge, area):
    """Bisection on the one monotone fact: a layout that fits at s fits at any smaller s."""
    def fits(s):
        w, h = width_of(s), height_of(s)
        return w <= edge + 1e-9 and h <= edge + 1e-9 and w * h <= area + 1e-6

    if fits(1.0):
        return 1.0
    lo, hi = 0.0, 1.0
    for _ in range(80):
        mid = (lo + hi) / 2
        if fits(mid):
            lo = mid
        else:
            hi = mid
    return lo


def _compositions(seq):
    n = len(seq)
    for mask in range(1 << (n - 1)):
        out, cur = [], [seq[0]]
        for j in range(1, n):
            if mask >> (j - 1) & 1:
                out.append(cur)
                cur = [seq[j]]
            else:
                cur.append(seq[j])
        out.append(cur)
        yield out


def brute_force(sizes, edge=MAX_EDGE, area=MAX_AREA):
    """(best scale, smallest area at that scale) over every ordering and every row or column
    break, for tiles given as (width, height) pairs with no splitting."""
    best_scale, best_area = 0.0, None
    for perm in itertools.permutations(sizes):
        for groups in _compositions(list(perm)):
            for kind in ("rows", "columns"):
                if kind == "rows":
                    def width_of(s, g=groups):
                        return max(sum(w * s for w, _ in row) + GUTTER * (len(row) - 1) for row in g)

                    def height_of(s, g=groups):
                        return (sum(CAPTION_H + max(h for _, h in row) * s for row in g)
                                + GUTTER * (len(g) - 1))
                else:
                    def width_of(s, g=groups):
                        return sum(max(w * s for w, _ in col) for col in g) + GUTTER * (len(g) - 1)

                    def height_of(s, g=groups):
                        return max(sum(CAPTION_H + h * s for _, h in col) + GUTTER * (len(col) - 1)
                                   for col in g)
                s = _largest_scale(width_of, height_of, edge, area)
                size = width_of(s) * height_of(s)
                if s > best_scale + 1e-9 or (abs(s - best_scale) <= 1e-9 and size < best_area):
                    best_scale, best_area = s, size
    return best_scale, best_area


def brute_force_split(sizes, edge=MAX_EDGE, area=MAX_AREA):
    """The same with every column count, for full-page tiles given as (width, source height,
    viewport height). Exact seams: a column is as wide as its widest tile."""
    best = 0.0
    ranges = [range(1, max(1, min(MAX_SPLIT, h // hv)) + 1) for _, h, hv in sizes]
    for ks in itertools.product(*ranges):
        tiles = [(k * w, SEAM * (k - 1), -(-h // k)) for k, (w, h, _) in zip(ks, sizes)]
        for perm in itertools.permutations(tiles):
            for groups in _compositions(list(perm)):
                for kind in ("rows", "columns"):
                    if kind == "rows":
                        def width_of(s, g=groups):
                            return max(sum(a * s + b for a, b, _ in row) + GUTTER * (len(row) - 1)
                                       for row in g)

                        def height_of(s, g=groups):
                            return (sum(CAPTION_H + max(h for _, _, h in row) * s for row in g)
                                    + GUTTER * (len(g) - 1))
                    else:
                        def width_of(s, g=groups):
                            return (sum(max(a * s + b for a, b, _ in col) for col in g)
                                    + GUTTER * (len(g) - 1))

                        def height_of(s, g=groups):
                            return max(sum(CAPTION_H + h * s for _, _, h in col)
                                       + GUTTER * (len(col) - 1) for col in g)
                    best = max(best, _largest_scale(width_of, height_of, edge, area))
    return best


def _tiles(specs, full_page=False):
    """Tiles from (w, h_view) or (w, h_view, h_content) tuples."""
    out = []
    for i, spec in enumerate(specs):
        w, h = spec[0], spec[1]
        content = spec[2] if len(spec) > 2 else 0
        out.append(Tile(index=i * 10 + 3, label="ABCDEFGH"[i], w=w, h_view=h, h_content=content,
                        full_page=full_page))
    return out


# --------------------------------------------------------------------------------------
# Small facts
# --------------------------------------------------------------------------------------

def test_column_heights_cover_the_height_and_differ_by_at_most_one():
    for height in (1, 5, 812, 2500, 19999, 20000):
        for k in range(1, 7):
            if k > height:
                continue
            parts = column_heights(height, k)
            assert len(parts) == k and sum(parts) == height
            assert max(parts) - min(parts) <= 1
            assert parts == sorted(parts, reverse=True)


def test_source_height_rules():
    assert source_height(Tile(0, "A", 375, 812, 5000, False)) == (812, False)     # content ignored
    assert source_height(Tile(0, "A", 375, 812, 5000, True)) == (5000, False)
    assert source_height(Tile(0, "A", 375, 812, 300, True)) == (812, False)       # a short page fills the frame
    assert source_height(Tile(0, "A", 375, 812, 0, True)) == (812, False)         # unmeasured
    assert source_height(Tile(0, "A", 375, 812, MAX_CONTENT_H, True)) == (MAX_CONTENT_H, False)
    assert source_height(Tile(0, "A", 375, 812, MAX_CONTENT_H + 1, True)) == (MAX_CONTENT_H, True)


def test_max_split_keeps_every_column_a_viewport_tall():
    assert max_split(Tile(0, "A", 375, 812, 5000, False), 812) == 1
    assert max_split(Tile(0, "A", 375, 812, 1000, True), 1000) == 1     # 1000 // 812
    assert max_split(Tile(0, "A", 375, 812, 1700, True), 1700) == 2
    assert max_split(Tile(0, "A", 375, 812, 20000, True), 20000) == MAX_SPLIT


def test_a_dict_tile_reads_the_spec_names():
    tile = tile_from_dict({"label": "B", "w": 768, "h_view": 1024, "h_content": 3000,
                           "full_page": True, "index": 4})
    assert tile == Tile(4, "B", 768, 1024, 3000, True, "")


# --------------------------------------------------------------------------------------
# The objective
# --------------------------------------------------------------------------------------

def test_one_small_tile_is_not_scaled_and_has_no_padding_but_its_caption():
    tiles = _tiles([(375, 812)])
    layout = plan_tiling(tiles)
    assert layout.scale == 1.0
    assert (layout.width, layout.height) == (375, 812 + CAPTION_H)
    check_layout(layout, tiles)


def test_three_phones_share_one_row_at_full_size():
    tiles = _tiles([(375, 812), (375, 812), (375, 812)])
    layout = plan_tiling(tiles)
    assert layout.scale == 1.0
    assert layout.orientation == "rows" and layout.groups == ((0, 1, 2),)
    assert layout.width == 3 * 375 + 2 * GUTTER
    assert layout.height == 812 + CAPTION_H
    check_layout(layout, tiles)


def test_the_long_edge_binds_a_wide_tile():
    tiles = _tiles([(3840, 800)])
    layout = plan_tiling(tiles)
    assert layout.scale == pytest.approx(MAX_EDGE / 3840, abs=1e-6)
    assert layout.width == MAX_EDGE
    check_layout(layout, tiles)


def test_the_area_binds_a_square_tile():
    tiles = _tiles([(1500, 1500)])
    layout = plan_tiling(tiles)
    # 1500 x 1518 css px is 2.28 MP; the budget is 1.6 MP, the edges are fine
    assert layout.scale < 1
    assert layout.width * layout.height <= MAX_AREA
    assert layout.width * layout.height >= 0.98 * MAX_AREA
    check_layout(layout, tiles)


def test_a_smaller_budget_is_honoured():
    tiles = _tiles([(375, 812), (768, 1024), (1280, 800)])
    layout = plan_tiling(tiles, max_edge=800, max_area=400_000)
    check_layout(layout, tiles, edge=800, area=400_000)
    assert layout.scale < 0.5


def test_the_scale_is_one_for_every_tile_and_the_list_keeps_its_order():
    tiles = _tiles([(375, 812), (768, 1024), (1280, 800), (1920, 1080)])
    layout = plan_tiling(tiles)
    assert [t.label for t in layout.tiles] == ["A", "B", "C", "D"]
    for placed, tile in zip(layout.tiles, tiles):
        assert placed.segments[0].dst_w == scaled(tile.w, layout.scale)
    check_layout(layout, tiles)


def test_captions_default_to_the_label_and_size_and_can_be_given():
    tiles = _tiles([(375, 812)])
    assert plan_tiling(tiles).tiles[0].caption.text == "A 375x812"
    named = [Tile(0, "B", 768, 1024, caption="B 768x1024 touch")]
    assert plan_tiling(named).tiles[0].caption.text == "B 768x1024 touch"


@pytest.mark.parametrize("seed", range(30))
def test_the_scale_is_the_largest_the_budget_allows(seed):
    rng = random.Random(seed)
    n = rng.randint(1, 4)
    sizes = [(rng.choice([320, 375, 414, 768, 1024, 1280, 1920, 2560]),
              rng.choice([568, 812, 896, 1024, 800, 1080, 1440])) for _ in range(n)]
    layout = plan_tiling(_tiles(sizes))
    want_scale, want_area = brute_force(sizes)
    assert layout.scale == pytest.approx(want_scale, abs=1e-7), sizes
    if want_scale == 1.0:
        # ties on the scale go to the smaller area
        assert layout.width * layout.height == round(want_area), sizes


@pytest.mark.parametrize("seed", range(3))
def test_the_scale_is_the_largest_for_five_tiles(seed):
    rng = random.Random(1000 + seed)
    sizes = [(rng.choice([375, 768, 1280, 1920]), rng.choice([812, 1024, 800, 1080]))
             for _ in range(5)]
    layout = plan_tiling(_tiles(sizes))
    assert layout.scale == pytest.approx(brute_force(sizes)[0], abs=1e-7), sizes


@pytest.mark.parametrize("seed", range(12))
def test_a_split_never_beats_the_exact_search_and_comes_close(seed):
    rng = random.Random(2000 + seed)
    n = rng.randint(1, 2)
    specs = [(rng.choice([375, 414, 768, 1280]), rng.choice([812, 896, 1024]),
              rng.choice([1500, 3000, 6000, 12000])) for _ in range(n)]
    layout = plan_tiling(_tiles(specs, full_page=True))
    exact = brute_force_split([(w, hc, hv) for w, hv, hc in specs])
    # A column's seam is counted at its largest in the column: never too big, at most 10 px short.
    assert layout.scale <= exact + 1e-7, specs
    assert layout.scale >= exact - 0.01, specs
    check_layout(layout, _tiles(specs, full_page=True))


def test_tall_pages_are_cut_into_columns_to_raise_the_scale():
    tiles = _tiles([(375, 812, 6000), (375, 812, 6000)], full_page=True)
    layout = plan_tiling(tiles)
    # uncut, 6000 px of page in 1600 px of image allows a scale of 0.27 at most
    assert layout.scale > 0.5
    assert all(t.columns > 1 for t in layout.tiles)
    check_layout(layout, tiles)


def test_a_page_that_fits_is_not_cut():
    tiles = _tiles([(375, 812, 1500)], full_page=True)
    layout = plan_tiling(tiles)
    assert layout.scale == 1.0
    assert layout.tiles[0].columns == 1
    check_layout(layout, tiles)


def test_without_full_page_the_content_height_is_ignored():
    tiles = _tiles([(375, 812, 9000), (768, 1024, 9000)])
    layout = plan_tiling(tiles)
    assert [t.columns for t in layout.tiles] == [1, 1]
    assert [t.source_height for t in layout.tiles] == [812, 1024]
    check_layout(layout, tiles)


def test_a_short_page_takes_the_frame_height_and_a_long_one_is_capped():
    short = _tiles([(375, 812, 300)], full_page=True)
    assert plan_tiling(short).tiles[0].source_height == 812
    long = _tiles([(375, 812, 30000)], full_page=True)
    layout = plan_tiling(long)
    placed = layout.tiles[0]
    assert placed.source_height == MAX_CONTENT_H and placed.truncated
    assert sum(s.src_h for s in placed.segments) == MAX_CONTENT_H
    check_layout(layout, long)


# --------------------------------------------------------------------------------------
# Determinism, budget, structure over random input
# --------------------------------------------------------------------------------------

def test_the_same_input_gives_the_same_layout():
    for specs, full in [([(375, 812), (768, 1024), (1280, 800)], False),
                        ([(375, 812, 5000), (414, 896, 4000), (768, 1024, 7000)], True),
                        ([(320, 568, 9000)] * 5, True)]:
        tiles = _tiles(specs, full_page=full)
        first = plan_tiling(tiles)
        assert plan_tiling(tiles) == first
        assert plan_tiling(list(tiles)).to_wire() == first.to_wire()


def test_equal_tiles_get_a_stable_layout():
    tiles = _tiles([(375, 812)] * 6)
    assert plan_tiling(tiles) == plan_tiling(tiles)
    check_layout(plan_tiling(tiles), tiles)


@pytest.mark.parametrize("seed", range(40))
def test_random_inputs_give_valid_layouts(seed):
    rng = random.Random(5000 + seed)
    n = rng.randint(1, 6)
    specs = [(rng.randint(200, 3840), rng.randint(200, 2400), rng.randint(0, 30000))
             for _ in range(n)]
    tiles = [Tile(index=i, label="ABCDEFGH"[i], w=w, h_view=h, h_content=c,
                  full_page=rng.random() < 0.6) for i, (w, h, c) in enumerate(specs)]
    check_layout(plan_tiling(tiles), tiles)


@pytest.mark.parametrize("seed", range(6))
def test_seven_and_eight_tiles_are_valid_and_quick(seed):
    rng = random.Random(7000 + seed)
    n = 7 + seed % 2
    tiles = [Tile(index=i, label="ABCDEFGH"[i], w=rng.choice([320, 375, 768, 1280, 1920]),
                  h_view=rng.choice([568, 812, 1024, 800]), h_content=rng.randint(800, 12000),
                  full_page=seed >= 2) for i in range(n)]
    started = time.monotonic()
    layout = plan_tiling(tiles)
    # 5 to 15 ms on a quiet machine. The bound is generous on purpose (a loaded box, a slow
    # CI runner) and still two orders under what an unbounded search would take.
    assert time.monotonic() - started < 1.0
    check_layout(layout, tiles)


@pytest.mark.parametrize("specs", [
    [(375 + 100 * i, 812, 20000) for i in range(8)],
    [(3840, 800, 20000)] * 8,
    [(3840, 2400, 100000)] * 8,
    [(200, 200, 100000)] * 8,
    [(375, 812, 20000), (414, 896, 8000), (768, 1024, 6000), (1024, 768, 5000),
     (1280, 800, 9000), (1920, 1080, 9000), (320, 568, 7000), (2560, 1440, 3000)],
])
def test_the_worst_inputs_stay_valid_and_fast(specs):
    tiles = [Tile(index=i, label="ABCDEFGH"[i], w=w, h_view=h, h_content=c, full_page=True)
             for i, (w, h, c) in enumerate(specs)]
    best = 1e9
    for _ in range(3):
        started = time.perf_counter()
        layout = plan_tiling(tiles)
        best = min(best, time.perf_counter() - started)
    check_layout(layout, tiles)
    assert layout.scale > 0
    # 10 to 15 ms measured; the search spends a fixed number of evaluations, so a regression
    # to an exhaustive search is a 10x step, far past this bound
    assert best < 0.5


@pytest.mark.parametrize("seed", range(8))
def test_the_cheap_search_stays_close_to_the_exact_one(seed, monkeypatch):
    # force the descent on inputs small enough to brute-force
    rng = random.Random(9000 + seed)
    specs = [(rng.choice([375, 768, 1280]), rng.choice([812, 1024]),
              rng.choice([1700, 2400, 2900])) for _ in range(3)]
    monkeypatch.setattr(viewport_tiling, "EXACT_EVALUATIONS", 0)
    cheap = plan_tiling(_tiles(specs, full_page=True))
    exact = brute_force_split([(w, hc, hv) for w, hv, hc in specs])
    assert cheap.scale <= exact + 1e-7, specs
    assert cheap.scale >= exact * 0.92, specs
    check_layout(cheap, _tiles(specs, full_page=True))


@pytest.mark.parametrize("width, text, label, want", [
    (1000, "A 375x812 touch", "A", "A 375x812 touch"),
    (112, "A 375x812 touch", "A", "A 375x812 touch"),            # 15 chars * 7 + 4 = 109
    (100, "A 375x812 touch", "A", "A 375x812"),                  # whole trailing words go first
    (100, "B 768x1024 (touch not applied)", "B", "B 768x1024"),
    (60, "A 375x812 touch", "A", "A 375x8\u2026"),                # then the size, with an ellipsis
    (32, "A 375x812 touch", "A", "A 3\u2026"),
    (25, "A 375x812 touch", "A", "A"),                           # then the label alone
    (4, "A 375x812 touch", "A", "A"),                            # never empty
    (60, "AB 375x812", "AB", "AB 375x\u2026"),
    (11, "ABC 375x812", "ABC", "A"),                             # a label that cannot fit is cut too
])
def test_a_caption_is_cut_to_its_strip(width, text, label, want):
    assert fit_caption(text, label, width) == want


def test_narrow_tiles_get_short_captions():
    # a phone-width tile beside desktop-width ones shrinks to a few dozen px: its caption is cut
    # to the strip, the wide ones keep their whole text
    widths = [200, 3840, 200, 3840, 320, 3840, 200, 3840]
    tiles = [Tile(index=i, label="ABCDEFGH"[i], w=w, h_view=2400,
                  caption=f"{'ABCDEFGH'[i]} {w}x2400 touch") for i, w in enumerate(widths)]
    layout = plan_tiling(tiles)
    check_layout(layout, tiles)
    narrow = [t for t in layout.tiles if t.caption.w < 100]
    wide = [t for t in layout.tiles if t.caption.w >= 400]
    assert narrow and wide
    for t in narrow:
        assert len(t.caption.text) * CAPTION_CHAR_PX <= t.caption.w
        assert t.caption.text.startswith(t.label) and t.caption.text.endswith("\u2026")
    assert [t.caption.text for t in wide] == [f"{t.label} 3840x2400 touch" for t in wide]


# ---- a parenthetical in a caption goes as one unit -------------------------------------------

def test_a_parenthetical_is_dropped_whole_never_left_half_open():
    full = "B 390x844 (touch not applied)"
    for width in range(1, 300):
        out = fit_caption(full, "B", width)
        assert out == full or "(" not in out, (width, out)
        assert out and out[0] == "B"
    # the cases the review found: no `(touch` or `(touch not` stub at any width
    for text in ("B 390x844 (touch not applied)", "A 375x812 (touch not applied)"):
        for width in range(1, 300):
            assert not fit_caption(text, text[0], width).rstrip("\u2026").endswith(
                ("(touch", "(touch not", "(touch not applied", "(", "(t"))
    assert fit_caption(full, "B", 130) == "B 390x844"
    assert fit_caption(full, "B", 220) == full
    # a caption with no parenthetical behaves as before
    assert fit_caption("A 375x812 touch", "A", 100) == "A 375x812"


# ---- the number of pictures is bounded -------------------------------------------------------

def _long(*specs):
    return [Tile(index=i, label="ABCDEFGH"[i], w=w, h_view=h, h_content=c, full_page=True)
            for i, (w, h, c) in enumerate(specs)]


def _cut_tiles(tiles, cuts):
    kept = {c.index: c.kept for c in cuts}
    return [replace(t, h_content=kept[t.index]) if t.index in kept else t for t in tiles]


def test_pages_that_need_few_pictures_are_not_cut():
    tiles = _long((375, 812, 6000), (768, 1024, 6000), (1280, 800, 4000))
    layout, cuts = plan_capped(tiles)
    assert cuts == () and layout == plan_tiling(tiles)
    assert capture_count(tiles, layout) <= MAX_CAPTURES


def test_the_count_is_one_picture_per_frame_height_of_each_segment():
    tiles = _long((375, 812, 2000))                       # one column: ceil(2000 / 812) = 3
    layout = plan_tiling(tiles)
    want = sum(-(-seg.src_h // 812) for seg in layout.tiles[0].segments)
    assert capture_count(tiles, layout) == want
    short = [Tile(index=0, label="A", w=375, h_view=812)]            # not full page: one picture
    assert capture_count(short, plan_tiling(short)) == 1


def test_over_the_limit_the_tallest_pages_give_way_first():
    tiles = _long((375, 812, 20000), (414, 896, 15000), (768, 1024, 4000), (1280, 800, 20000),
                  (1920, 1080, 3000))
    assert capture_count(tiles, plan_tiling(tiles)) > MAX_CAPTURES
    layout, cuts = plan_capped(tiles)
    cut_tiles = _cut_tiles(tiles, cuts)
    assert capture_count(cut_tiles, layout) <= MAX_CAPTURES
    check_layout(layout, cut_tiles)
    names = [c.label for c in cuts]
    assert names == ["A", "B", "D"]                        # the short ones keep their whole page
    for cut in cuts:
        tile = tiles[cut.index]
        assert cut.original == tile.h_content and tile.h_view <= cut.kept < cut.original
        assert cut.kept % tile.h_view == 0                  # whole frame heights
    # one limit for every long page: they are all cut to the same number of frame heights
    assert len({c.kept // tiles[c.index].h_view for c in cuts}) == 1
    # and it is the largest that fits: one more frame height each breaks the limit
    more = [replace(t, h_content=t.h_content if c is None else c.kept + t.h_view)
            for t, c in ((t, next((c for c in cuts if c.index == t.index), None)) for t in tiles)]
    assert capture_count(more, plan_tiling(more)) > MAX_CAPTURES


def test_a_tile_that_is_not_full_page_is_never_cut():
    tiles = _long((375, 812, 20000), (414, 896, 20000), (768, 1024, 20000), (1280, 800, 20000),
                  (1920, 1080, 20000), (320, 568, 20000), (360, 640, 20000))
    tiles.append(Tile(index=7, label="H", w=390, h_view=844, h_content=20000, full_page=False))
    layout, cuts = plan_capped(tiles)
    assert 7 not in [c.index for c in cuts] and cuts
    check_layout(layout, _cut_tiles(tiles, cuts))


def test_even_eight_tiny_frames_of_a_huge_page_fit_with_one_frame_height_at_worst():
    tiles = _long(*[(200, 200, 100000)] * 8)              # 20000 px of 200 px frames: 100 pictures each
    layout, cuts = plan_capped(tiles)
    cut_tiles = _cut_tiles(tiles, cuts)
    assert capture_count(cut_tiles, layout) <= MAX_CAPTURES
    assert len(cuts) == 8 and all(c.kept >= 200 for c in cuts)
    check_layout(layout, cut_tiles)


def test_the_capture_limit_is_deterministic_and_quick():
    tiles = _long((375, 812, 20000), (414, 896, 20000), (768, 1024, 20000), (1280, 800, 20000),
                  (1920, 1080, 20000), (320, 568, 20000), (360, 640, 20000), (390, 844, 20000))
    first = plan_capped(tiles)
    assert plan_capped(tiles) == first
    started = time.perf_counter()
    plan_capped(tiles)
    assert time.perf_counter() - started < 1.0             # about 0.1 s: a bisection of plans
    assert capture_count(_cut_tiles(tiles, first[1]), first[0]) <= MAX_CAPTURES


def test_a_smaller_limit_cuts_more():
    tiles = _long((375, 812, 9000), (768, 1024, 9000))
    layout, cuts = plan_capped(tiles, max_captures=10)
    assert cuts and capture_count(_cut_tiles(tiles, cuts), layout) <= 10

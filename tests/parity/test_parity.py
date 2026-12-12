"""
ArchUnit-style parity validator for extension-gecko/ <-> extension-chromium/ <-> extension-safari/
(design.md D14).

Plain pytest, stdlib only, NO browser. Mechanically enforces that the Chrome MV3 port and the
Safari MV2 port stay in 1:1 correspondence with the Firefox MV2 extension (the source of truth)
and that the test suites cover every engine, so future development cannot silently drift. The
declarative registry is tests/parity/parity.toml; every allowed divergence is recorded there
with a reason.

Invariants (each its own test; each failure message tells a future agent exactly what to do):
  A  action-string set equality between the three background.js
  B  __browserplugAuto method-set equality (automation.js)
  C  shared files byte-identical in all trees + exhaustive tree file classification
  D  JS-test twin coverage, exhaustive in all directions
  E  slice-anchor existence for every anchor-slicing JS test
  F  manifest capability correspondence
  G  integration-module engine coverage (and the plain statement that none covers safari)
  H  manifest version lockstep
  I  verbatim-ported blocks stay code-identical between the trees
  J  every literal wire action the server sends is handled by ALL background.js

Every extractor floor-guards against a vacuous parse: an empty match FAILS loudly rather
than passing by matching nothing.
"""
from __future__ import annotations

import pytest

import parity_lib as P

# The two trees compared with gecko, the source of truth.
FOLLOWERS = ("chromium", "safari")


@pytest.fixture(scope="module")
def reg():
    return P.load_registry()


@pytest.fixture(scope="module")
def gecko_root(reg):
    return P.tree_dir(reg, "gecko")


@pytest.fixture(scope="module")
def chromium_root(reg):
    return P.tree_dir(reg, "chromium")


@pytest.fixture(scope="module")
def safari_root(reg):
    return P.tree_dir(reg, "safari")


@pytest.fixture(scope="module")
def roots(gecko_root, chromium_root, safari_root):
    return {"gecko": gecko_root, "chromium": chromium_root, "safari": safari_root}


# =====================================================================================
# A. Action-string set parity between the three background.js
# =====================================================================================
def test_A_action_string_parity(reg, roots):
    sets = {t: P.parse_action_strings(P.read_text(r / "background.js")) for t, r in roots.items()}
    floor = reg["action_strings"]["floor"]

    for tree, found in sets.items():
        assert len(found) >= floor, (
            f"Only {len(found)} action strings parsed from extension-{tree}/background.js (floor "
            f"{floor}). The `case 'area.verb':` regex in parity_lib.parse_action_strings likely "
            f"rotted, or actions were removed. Do NOT lower the floor to paper over it."
        )

    exempt = set(reg["action_strings"].get("exempt", []))
    problems = []
    for tree in FOLLOWERS:
        missing = (sets["gecko"] - sets[tree]) - exempt
        extra = (sets[tree] - sets["gecko"]) - exempt
        if missing:
            problems.append(f"  only in gecko, missing in {tree}: {sorted(missing)}")
        if extra:
            problems.append(f"  only in {tree}, missing in gecko: {sorted(extra)}")
    assert not problems, (
        "Action-string drift between the background.js files.\n" + "\n".join(problems) + "\n"
        "Either implement the missing action in the other tree's handleMessage switch (an engine "
        "that cannot do it still needs the `case`, answering a structured error), or, if it is "
        "legitimately engine-specific, add it to [action_strings].exempt in parity.toml WITH a "
        "reason in [action_strings.reasons]."
    )


# =====================================================================================
# B. __browserplugAuto method-set parity (automation.js is shared; this guards a future fork)
# =====================================================================================
def test_B_automation_method_parity(reg, roots):
    sets = {t: P.parse_automation_methods(P.read_text(r / "automation.js")) for t, r in roots.items()}
    floor = reg["automation_methods"]["floor"]

    for tree, found in sets.items():
        assert len(found) >= floor, (
            f"Only {len(found)} __browserplugAuto methods parsed from extension-{tree}/automation.js "
            f"(floor {floor}). The self.invoke switch anchors ({P._INVOKE_START!r} .. "
            f"{P._INVOKE_END!r}) or the `case 'name':` shape changed — fix the extractor, not "
            f"the floor."
        )
    for tree in FOLLOWERS:
        assert sets["gecko"] == sets[tree], (
            f"The __browserplugAuto method set differs between gecko and {tree}:\n"
            f"  only in gecko:  {sorted(sets['gecko'] - sets[tree])}\n"
            f"  only in {tree}: {sorted(sets[tree] - sets['gecko'])}\n"
            "automation.js is a shared byte-identical file (invariant C) — if these differ, the "
            "trees have forked. Re-sync automation.js so every tree carries the same invoke registry."
        )


# =====================================================================================
# C. Shared files byte-identical + exhaustive file classification
# =====================================================================================
def test_C_shared_files_and_classification(reg, roots):
    gecko_root = roots["gecko"]
    shared = {t: P.expand_shared(reg, r) for t, r in roots.items()}

    for tree in FOLLOWERS:
        assert shared["gecko"] == shared[tree], (
            f"The shared-file set differs between gecko and {tree} (a [shared] file/glob resolves "
            f"in one tree but not the other):\n"
            f"  only in gecko:  {sorted(shared['gecko'] - shared[tree])}\n"
            f"  only in {tree}: {sorted(shared[tree] - shared['gecko'])}\n"
            "Add the missing file to the other tree, or reclassify it in parity.toml."
        )
    shared_g = shared["gecko"]
    assert len(shared_g) >= 30, (
        f"Only {len(shared_g)} shared files resolved (expected >= 30: 10 explicit + the "
        f"_locales/**/*.json set). The [shared].globs expansion in parity_lib.expand_shared "
        f"probably matched nothing — do not lower this floor."
    )

    mismatches = []
    for rel in sorted(shared_g):
        gp = gecko_root / rel
        for tree in FOLLOWERS:
            tp = roots[tree] / rel
            if not gp.is_file() or not tp.is_file():
                mismatches.append(f"{rel}: missing in gecko or {tree}")
            elif P.sha256_file(gp) != P.sha256_file(tp):
                mismatches.append(f"{rel}: sha256 differs (gecko vs {tree})")
    assert not mismatches, (
        "Shared files are NOT byte-identical between the trees:\n  " + "\n  ".join(mismatches) +
        "\nA [shared] file must be identical in every tree. Edits go in extension-gecko/ (the "
        "source of truth); to re-sync, run:  uv run --script tests/parity/sync_common.py"
        "  (copies gecko -> chromium and safari; then re-run this suite). If it must instead "
        "diverge by engine, move it to [platform_twins] (present in all trees, allowed to differ) "
        "with a reason."
    )

    # [chromium_safari]: files only those two trees carry. "identical" rows are a shared pair
    # with chromium as the source; "twin" rows may differ.
    cs_rows = reg.get("chromium_safari", {})
    assert cs_rows, "parity.toml has no [chromium_safari] rows (content-main.js, config.js)."
    for rel, row in cs_rows.items():
        assert row.get("reason"), f"[chromium_safari] {rel!r} needs a reason string."
        assert row.get("mode") in ("identical", "twin"), (
            f"[chromium_safari] {rel!r} has mode {row.get('mode')!r}; expected 'identical' or 'twin'."
        )
        assert (roots["chromium"] / rel).is_file() and (roots["safari"] / rel).is_file(), (
            f"[chromium_safari] lists {rel!r} but it is missing from extension-chromium/ or "
            f"extension-safari/. A file in that section must exist in BOTH."
        )
        assert not (gecko_root / rel).is_file(), (
            f"[chromium_safari] {rel!r} also exists in extension-gecko/ — it is not a "
            f"chromium+safari file. Reclassify it (shared or platform twin)."
        )
        if row["mode"] == "identical":
            assert P.sha256_file(roots["chromium"] / rel) == P.sha256_file(roots["safari"] / rel), (
                f"{rel} differs between extension-chromium/ and extension-safari/. It is declared "
                f"identical in [chromium_safari] and chromium is its source: edit "
                f"extension-chromium/{rel}, then run  uv run --script tests/parity/sync_common.py "
                f"(copies it to safari). If safari genuinely needs its own copy, change the row to "
                f"mode = \"twin\" WITH a reason."
            )

    twins = set(reg["platform_twins"].keys())
    only = {
        "gecko": set(reg["gecko_only"].keys()) if "gecko_only" in reg else set(),
        "chromium": set(reg["chromium_only"].keys()),
        "safari": set(reg["safari_only"].keys()) if "safari_only" in reg else set(),
    }

    # [<tree>_only_globs]: whole generated asset trees, classified by pattern rather than by
    # relpath. Same contract as the named platform-only files, and the same two things have to
    # hold — the pattern matches something, and nothing it matches exists in another tree.
    glob_only = {}
    for side, own_root in roots.items():
        section = f"{side}_only_globs"
        matched: set[str] = set()
        for pattern, hits in P.expand_globs(reg, section, own_root).items():
            assert reg[section][pattern], f"[{section}] {pattern!r} needs a reason string."
            assert hits, (
                f"[{section}] {pattern!r} matched no file in the {side} tree. A pattern that "
                f"matches nothing classifies nothing — the files it was written for were "
                f"renamed or removed. Fix the pattern, or drop the row."
            )
            for rel in sorted(hits):
                for other, other_root in roots.items():
                    if other == side:
                        continue
                    assert not (other_root / rel).is_file(), (
                        f"[{section}] {pattern!r} matches {rel!r}, which ALSO exists in "
                        f"extension-{other}/ — it is not {side}-only. Reclassify it (icons/app/*.png "
                        f"is the shared-art precedent)."
                    )
            matched |= hits
        glob_only[side] = matched

    for rel in twins:
        for tree, root in roots.items():
            assert (root / rel).is_file(), (
                f"[platform_twins] lists {rel!r} but it is missing from extension-{tree}/. A "
                f"platform twin must exist in EVERY tree (it just may differ)."
            )
    for side, rels in only.items():
        for rel in rels:
            assert (roots[side] / rel).is_file(), f"[{side}_only] {rel!r} missing from extension-{side}/."
            for other, other_root in roots.items():
                if other != side:
                    assert not (other_root / rel).is_file(), (
                        f"[{side}_only] {rel!r} also exists in extension-{other}/ — it is not "
                        f"{side}-only. Reclassify it in parity.toml."
                    )
            assert reg[f"{side}_only"][rel], f"[{side}_only] {rel!r} needs a reason string."

    classified = {
        side: shared[side] | twins | only[side] | glob_only[side] | set(cs_rows)
        for side in roots
    }
    # A [chromium_safari] row is no classification for gecko.
    classified["gecko"] -= set(cs_rows)
    for side, root in roots.items():
        unclassified = P.list_tree_files(root) - classified[side]
        assert not unclassified, (
            f"Unclassified files in extension-{side}/: {sorted(unclassified)}\n"
            f"Every file must be in parity.toml as [shared], a [platform_twins] entry, "
            f"{'a [chromium_safari] row, ' if side != 'gecko' else ''}or "
            f"[{side}_only] / [{side}_only_globs] with a reason. Classify these before the port "
            f"can be trusted."
        )


# =====================================================================================
# D. JS-test twin coverage — exhaustive in all directions
# =====================================================================================
def test_D_js_test_coverage(reg, gecko_root, chromium_root, safari_root):
    gecko_tests = P.list_js_tests(P.JS_GECKO_DIR)
    chromium_tests = P.list_js_tests(P.JS_CHROMIUM_DIR)
    safari_tests = P.list_js_tests(P.JS_SAFARI_DIR)
    assert gecko_tests and chromium_tests and safari_tests, "no *.test.mjs discovered — glob rotted?"

    reg_gecko = reg["js_tests"]["gecko"]
    reg_chromium = reg["js_tests"]["chromium"]
    reg_safari = reg["js_tests"]["safari"]

    assert set(reg_gecko.keys()) == gecko_tests, (
        "tests/js/ and [js_tests.gecko] are out of sync:\n"
        f"  on disk but unclassified: {sorted(gecko_tests - set(reg_gecko))}\n"
        f"  classified but missing:   {sorted(set(reg_gecko) - gecko_tests)}\n"
        "Every tests/js/*.test.mjs needs a scope (shared/twin/gecko_only) in parity.toml."
    )
    assert set(reg_chromium.keys()) == chromium_tests, (
        "tests/js-chromium/ and [js_tests.chromium] are out of sync:\n"
        f"  on disk but unclassified: {sorted(chromium_tests - set(reg_chromium))}\n"
        f"  classified but missing:   {sorted(set(reg_chromium) - chromium_tests)}\n"
        "Every tests/js-chromium/*.test.mjs needs a scope (twin/chromium_only) in parity.toml."
    )
    assert set(reg_safari.keys()) == safari_tests, (
        "tests/js-safari/ and [js_tests.safari] are out of sync:\n"
        f"  on disk but unclassified: {sorted(safari_tests - set(reg_safari))}\n"
        f"  classified but missing:   {sorted(set(reg_safari) - safari_tests)}\n"
        "Every tests/js-safari/*.test.mjs needs a scope (twin/safari_only) in parity.toml."
    )

    shared_g = P.expand_shared(reg, gecko_root)
    platform_twins = set(reg["platform_twins"].keys())

    # shared-scope gecko tests must only read shared or platform-twin extension files.
    for name, info in reg_gecko.items():
        scope = info.get("scope")
        if scope == "shared":
            reads = P.parse_ext_reads(P.read_text(P.JS_GECKO_DIR / name))
            for _var, _tree, rel in reads:
                assert rel in shared_g or rel in platform_twins, (
                    f"{name} is scope=shared but reads {rel!r}, which is neither a [shared] "
                    f"file nor a [platform_twins] file. A shared test must cover every engine "
                    f"by construction — reclassify the test as twin/gecko_only, or make {rel} "
                    f"shared."
                )
        elif scope == "gecko_only":
            assert info.get("reason"), f"{name} is scope=gecko_only but has no reason= in parity.toml."
        elif scope != "twin":
            pytest.fail(f"{name}: unknown scope {scope!r} in [js_tests.gecko].")

    for name, info in reg_chromium.items():
        scope = info.get("scope")
        if scope == "chromium_only":
            assert info.get("reason"), f"{name} is scope=chromium_only but has no reason= in parity.toml."
        elif scope != "twin":
            pytest.fail(f"{name}: unknown scope {scope!r} in [js_tests.chromium].")

    for name, info in reg_safari.items():
        scope = info.get("scope")
        if scope == "safari_only":
            assert info.get("reason"), f"{name} is scope=safari_only but has no reason= in parity.toml."
        elif scope == "twin":
            assert info.get("of") in reg_gecko and reg_gecko[info["of"]].get("scope") == "twin", (
                f"{name} is a safari twin of {info.get('of')!r}, which is not a twin-scoped test in "
                f"[js_tests.gecko]. Point `of` at the gecko test it twins, or make it safari_only "
                f"with a reason."
            )
        else:
            pytest.fail(f"{name}: unknown scope {scope!r} in [js_tests.safari].")

    # Twin map: keys == gecko twin-scoped tests; values == chromium twin-scoped tests.
    twins = reg["twins"]
    gecko_twin_scoped = {n for n, i in reg_gecko.items() if i.get("scope") == "twin"}
    chromium_twin_scoped = {n for n, i in reg_chromium.items() if i.get("scope") == "twin"}
    assert set(twins.keys()) == gecko_twin_scoped, (
        "[twins] keys must match the twin-scoped gecko tests:\n"
        f"  in map, not twin-scoped: {sorted(set(twins) - gecko_twin_scoped)}\n"
        f"  twin-scoped, not mapped: {sorted(gecko_twin_scoped - set(twins))}"
    )
    assert set(twins.values()) == chromium_twin_scoped, (
        "[twins] values must match the twin-scoped chromium tests:\n"
        f"  in map, not twin-scoped: {sorted(set(twins.values()) - chromium_twin_scoped)}\n"
        f"  twin-scoped, not mapped: {sorted(chromium_twin_scoped - set(twins.values()))}"
    )

    for g_name, c_name in twins.items():
        gpath = P.JS_GECKO_DIR / g_name
        cpath = P.JS_CHROMIUM_DIR / c_name
        assert gpath.is_file(), f"[twins] gecko test {g_name} missing from tests/js/."
        assert cpath.is_file(), f"[twins] chromium twin {c_name} missing from tests/js-chromium/."
        g_trees = {t for _v, t, _r in P.parse_ext_reads(P.read_text(gpath))}
        c_trees = {t for _v, t, _r in P.parse_ext_reads(P.read_text(cpath))}
        assert "extension-gecko" in g_trees, f"{g_name} does not read extension-gecko/."
        assert "extension-chromium" in c_trees, f"{c_name} does not read extension-chromium/."

    # Safari: every gecko twin-scoped test is either twinned in tests/js-safari/ (a row with
    # `of`) or named in [safari_twin_gaps] with the reason it is not. A gap that gets a twin
    # must leave the list, so the list only ever shrinks.
    gaps = reg.get("safari_twin_gaps", {})
    safari_twinned = {i["of"] for i in reg_safari.values() if i.get("scope") == "twin"}
    for name, reason in gaps.items():
        assert reason, f"[safari_twin_gaps] {name!r} needs a reason string."
    assert gecko_twin_scoped == safari_twinned | set(gaps), (
        "gecko twin-scoped tests, safari twins and [safari_twin_gaps] disagree:\n"
        f"  twin-scoped in gecko with neither a safari twin nor a gap: "
        f"{sorted(gecko_twin_scoped - safari_twinned - set(gaps))}\n"
        f"  safari twin or gap naming no gecko twin-scoped test: "
        f"{sorted((safari_twinned | set(gaps)) - gecko_twin_scoped)}\n"
        "Port the gecko test to tests/js-safari/ (classify it `scope = \"twin\", of = ...`), or "
        "list it in [safari_twin_gaps] in parity.toml with the reason it does not apply yet."
    )
    assert not (safari_twinned & set(gaps)), (
        f"[safari_twin_gaps] lists tests that already have a safari twin: "
        f"{sorted(safari_twinned & set(gaps))}. Remove those rows."
    )
    for name in reg_safari:
        reads = {t for _v, t, _r in P.parse_ext_reads(P.read_text(P.JS_SAFARI_DIR / name))}
        assert "extension-safari" in reads, (
            f"{name} (tests/js-safari/) does not read extension-safari/. A safari test that "
            f"loads another tree tests nothing about Safari."
        )


# =====================================================================================
# E. Slice-anchor existence — every anchor a slicing test depends on exists in the source
# =====================================================================================
def test_E_slice_anchor_existence(reg):
    src_cache: dict[str, str] = {}

    def source(tree: str, rel: str) -> str:
        key = f"{tree}/{rel}"
        if key not in src_cache:
            src_cache[key] = P.read_text(P.tree_root() / tree / rel)
        return src_cache[key]

    reg_gecko = reg["js_tests"]["gecko"]
    total_anchors = 0
    checked_tests = 0
    checked_by_side = {"gecko": 0, "chromium": 0, "safari": 0}

    for directory, side in ((P.JS_GECKO_DIR, "gecko"), (P.JS_CHROMIUM_DIR, "chromium"),
                            (P.JS_SAFARI_DIR, "safari")):
        for path in sorted(directory.glob("*.test.mjs")):
            text = P.read_text(path)
            reads = P.parse_ext_reads(text)
            # Only tests that slice a background.js are anchor-bearing.
            if not any(rel == "background.js" for _v, _t, rel in reads):
                continue
            checked_tests += 1
            checked_by_side[side] += 1
            source_vars = {var for var, _t, _r in reads}
            anchors = P.parse_anchors(text, source_vars)
            assert anchors, (
                f"{path.name} ({side}) reads a background.js but no slice anchors were "
                f"extracted. The slicing shape changed (indexOf / the local slice() helper), "
                f"or parity_lib.parse_anchors rotted — fix the extractor, not this assert."
            )
            total_anchors += len(anchors)

            read_contents = [source(t, rel) for _v, t, rel in reads]
            for anchor in anchors:
                assert any(anchor in c for c in read_contents), (
                    f"Slice anchor {anchor!r} used by {path.name} ({side}) is NOT present in "
                    f"the source it reads ({[t + '/' + r for _v, t, r in reads]}). The anchor "
                    f"drifted — restore the exact comment/function text in the source, or update "
                    f"the anchor in the test. This is the brittle-slicer guard."
                )

            # Cross-tree guard: a SHARED gecko test that slices background.js (a diverging
            # file) — today popup.test.mjs (updateActionIndicator..setConnectionPhase) — must
            # have its anchors in the other trees' background too, since no twin covers it.
            if side == "gecko" and reg_gecko.get(path.name, {}).get("scope") == "shared":
                for other in ("chromium", "safari"):
                    other_bg = source(f"extension-{other}", "background.js")
                    for anchor in anchors:
                        assert anchor in other_bg, (
                            f"{path.name} is a shared test that slices extension-gecko/background.js "
                            f"by {anchor!r}, but extension-{other}/background.js lacks that anchor. "
                            f"The shared test only runs against gecko, so the {other} badge/handler "
                            f"logic would drift uncaught. Restore the anchor in the {other} port."
                        )

    assert checked_tests >= 10, (
        f"Only {checked_tests} background-slicing tests were found (expected >= 10). The "
        f"tests/js + tests/js-chromium + tests/js-safari glob or the readFileSync parse rotted."
    )
    assert total_anchors >= 20, (
        f"Only {total_anchors} total slice anchors extracted across all slicing tests "
        f"(expected >= 20). parity_lib.parse_anchors is under-matching — fix it."
    )
    safari_floor = reg["js_floors"]["safari_background_slicers"]
    assert checked_by_side["safari"] >= safari_floor, (
        f"Only {checked_by_side['safari']} tests in tests/js-safari/ slice extension-safari/"
        f"background.js (floor {safari_floor}). A twin test was deleted or stopped reading the "
        f"Safari background; do not lower the floor to paper over it."
    )


# =====================================================================================
# F. Manifest capability correspondence
# =====================================================================================
def test_F_manifest_capabilities(reg, gecko_root, chromium_root):
    gm = P.parse_manifest(gecko_root)
    cm = P.parse_manifest(chromium_root)
    g_perms = P.manifest_permissions(gm)
    c_perms = set(cm.get("permissions", []))
    c_hosts = set(cm.get("host_permissions", []))

    m = reg["manifest"]
    gmap = m["gecko_permissions"]
    additions = m["chromium_additions"]
    host_additions = m["chromium_host_additions"]

    assert len(g_perms) >= 10, (
        f"Only {len(g_perms)} gecko permissions parsed (floor 10). manifest.json parse broke."
    )
    assert set(gmap.keys()) == g_perms, (
        "[manifest.gecko_permissions] and extension-gecko/manifest.json are out of sync:\n"
        f"  in manifest, not mapped: {sorted(g_perms - set(gmap))}\n"
        f"  mapped, not in manifest: {sorted(set(gmap) - g_perms)}\n"
        "Every gecko permission (permissions + optional_permissions) needs a row mapping it to "
        "its chromium and safari disposition."
    )

    mapped_targets: set[str] = set()
    for perm, info in gmap.items():
        target = info["chromium"]
        if target == "absent":
            assert info.get("reason"), f"gecko permission {perm} maps to absent but has no reason=."
            assert perm not in c_perms, (
                f"{perm} is declared absent-by-design but IS present in the chromium manifest. "
                f"Remove it from extension-chromium/manifest.json or reclassify it in parity.toml."
            )
        elif target == "host_permissions":
            assert info.get("reason"), f"gecko permission {perm} maps to host_permissions but has no reason=."
            assert "<all_urls>" in c_hosts, (
                f"{perm} should move to chromium host_permissions:<all_urls>, but <all_urls> is "
                f"not in the chromium manifest host_permissions."
            )
        else:
            assert target in c_perms, (
                f"gecko permission {perm} maps to chromium {target!r}, but extension-chromium/"
                f"manifest.json does not declare it. Add {target} or fix the mapping."
            )
            mapped_targets.add(target)

    for cp in c_perms:
        assert cp in mapped_targets or cp in additions, (
            f"chromium permission {cp!r} is unaccounted for: it is neither the target of a "
            f"gecko-permission mapping nor listed in [manifest.chromium_additions]. Add it as a "
            f"chromium addition WITH a reason, or map a gecko permission to it."
        )
    for ap, reason in additions.items():
        assert ap in c_perms, f"[manifest.chromium_additions] {ap!r} is not in the chromium manifest."
        assert ap not in mapped_targets, f"[manifest.chromium_additions] {ap!r} is also a gecko map target."
        assert reason, f"[manifest.chromium_additions] {ap!r} needs a reason string."

    non_allurls_hosts = c_hosts - {"<all_urls>"}
    assert non_allurls_hosts == set(host_additions.keys()), (
        "chromium host_permissions beyond <all_urls> are out of sync with "
        "[manifest.chromium_host_additions]:\n"
        f"  in manifest, not registered: {sorted(non_allurls_hosts - set(host_additions))}\n"
        f"  registered, not in manifest: {sorted(set(host_additions) - non_allurls_hosts)}"
    )
    assert "<all_urls>" in c_hosts, "chromium manifest host_permissions is missing <all_urls>."
    for h, reason in host_additions.items():
        assert reason, f"[manifest.chromium_host_additions] {h!r} needs a reason string."

    for key, info in m["key_mapping"].items():
        assert info.get("reason"), f"[manifest.key_mapping] {key!r} needs a reason string."
    assert "scripts" in gm["background"] and "service_worker" in cm["background"], (
        "background key mismatch: gecko must use background.scripts (MV2), chromium must use "
        "background.service_worker (MV3)."
    )
    assert "browser_action" in gm and "action" in cm, "browser_action (gecko) / action (chromium) key missing."
    assert "sidebar_action" in gm and "side_panel" in cm, "sidebar_action (gecko) / side_panel (chromium) key missing."

    assert gm["manifest_version"] == m["gecko_manifest_version"] == 2
    assert cm["manifest_version"] == m["chromium_manifest_version"] == 3


def _dotted(manifest: dict, dotted: str):
    """manifest["a"]["b"] for "a.b"; None when any step is absent."""
    node = manifest
    for part in dotted.split("."):
        if not isinstance(node, dict) or part not in node:
            return None
        node = node[part]
    return node


def test_F_safari_manifest_capabilities(reg, gecko_root, safari_root):
    """Safari's manifest against gecko's (its source) and against [manifest.safari].

    Every gecko permission needs a safari disposition and every safari permission must be
    the target of one (or a recorded addition), so a permission added to either manifest
    without its mapping fails. The structural rows pin the shape Safari needs: a persistent
    MV2 page, browser_action, no sidebar and no proxy, a MAIN-world content script.
    """
    gm = P.parse_manifest(gecko_root)
    sm = P.parse_manifest(safari_root)
    spec = reg["manifest"]["safari"]
    gmap = reg["manifest"]["gecko_permissions"]
    additions = reg["manifest"].get("safari_additions", {})
    s_perms = P.manifest_permissions(sm)

    assert spec["reason"], "[manifest.safari] needs a reason string."
    assert sm["manifest_version"] == spec["manifest_version"] == 2

    mapped_targets: set[str] = set()
    for perm, info in gmap.items():
        target = info.get("safari")
        assert target, (
            f"[manifest.gecko_permissions] {perm!r} has no `safari = ...` disposition. Say what "
            f"Safari does with it: the permission it maps to, or \"absent\" with a safari_reason."
        )
        if target == "absent":
            assert info.get("safari_reason"), f"gecko permission {perm} is absent in safari but has no safari_reason=."
            assert perm not in s_perms, (
                f"{perm} is declared absent-by-design in safari but IS in extension-safari/manifest.json. "
                f"Remove it from the manifest or reclassify it in parity.toml."
            )
        else:
            assert target in s_perms, (
                f"gecko permission {perm} maps to safari {target!r}, but extension-safari/manifest.json "
                f"does not declare it. Add {target} or fix the mapping."
            )
            mapped_targets.add(target)
    for sp in s_perms:
        assert sp in mapped_targets or sp in additions, (
            f"safari permission {sp!r} is unaccounted for: it is neither the target of a "
            f"gecko-permission mapping (`safari = ...`) nor listed in [manifest.safari_additions]. "
            f"Add it as a safari addition WITH a reason, or map a gecko permission to it."
        )
    for ap, reason in additions.items():
        assert ap in s_perms, f"[manifest.safari_additions] {ap!r} is not in the safari manifest."
        assert reason, f"[manifest.safari_additions] {ap!r} needs a reason string."

    # Shape.
    bg = sm.get("background", {})
    assert bg.get("persistent") is spec["persistent"] and "scripts" in bg and "service_worker" not in bg, (
        "extension-safari/manifest.json background must be background.scripts with persistent=true: "
        "that is the only form that held the WebSocket (safari-port.md, section 1)."
    )
    assert spec["action_key"] in sm, f"extension-safari/manifest.json lacks {spec['action_key']!r}."
    for key in spec["forbidden_keys"]:
        assert _dotted(sm, key) is None, (
            f"extension-safari/manifest.json has {key!r}, which Safari does not take "
            f"(see [manifest.safari].forbidden_keys in parity.toml): {spec['reason']}"
        )
    for key in spec["required_keys"]:
        assert _dotted(sm, key) is not None, f"extension-safari/manifest.json lacks {key!r}."

    scripts = bg["scripts"]
    # Every listed script must exist: a missing one kills the whole page in Safari.
    for rel in scripts:
        assert (safari_root / rel).is_file(), f"extension-safari/manifest.json lists {rel!r}; it is not in the tree."
    for entry in sm.get("content_scripts", []):
        for rel in entry.get("js", []):
            assert (safari_root / rel).is_file(), f"extension-safari/manifest.json content script {rel!r} is not in the tree."
    first, last = spec["first_script"], spec["last_script"]
    assert scripts[0] == first and scripts[-1] == last, (
        f"background.scripts must start with {first!r} (BUILD_CONFIG, fail closed) and end with "
        f"{last!r}; got {scripts[0]!r} .. {scripts[-1]!r}."
    )
    for rel in spec["required_scripts"]:
        assert rel in scripts, (
            f"background.scripts lacks {rel!r}. Without site-access.js background.js falls back to "
            f"an unguarded stub and every tab call can hang on Safari's permission prompt."
        )
    extras = set(spec["required_scripts"]) | {first}
    assert [s for s in scripts if s not in extras or s == last] == gm["background"]["scripts"], (
        "extension-safari/manifest.json background.scripts must be gecko's list in gecko's order, "
        f"plus {sorted(extras - {last})}. A vendor or shared script added to gecko's page has to be "
        "added to safari's too.\n"
        f"  gecko:  {gm['background']['scripts']}\n"
        f"  safari: {scripts}"
    )
    main_world = [e for e in sm.get("content_scripts", []) if e.get("world") == "MAIN"]
    assert [e.get("js") for e in main_world] == [[spec["main_world_script"]]], (
        f"exactly one content script must run in world MAIN and it must be "
        f"[{spec['main_world_script']!r}] (the console hook and body wrapper); got {main_world}."
    )
    assert all(e.get("run_at") == "document_start" for e in sm.get("content_scripts", [])), (
        "every safari content script runs at document_start (the console hook must beat the page)."
    )


# =====================================================================================
# G. Integration-module engine coverage
# =====================================================================================
def test_G_integration_coverage(reg):
    modules = P.list_integration_modules()
    assert modules, "no tests/integration/test_*.py discovered — glob rotted?"

    integ = reg["integration"]
    safari_cfg = reg["integration_safari"]
    safari_modules = set(safari_cfg["covered_modules"])
    for mod in integ:
        assert mod in modules, (
            f"parity.toml [integration] lists {mod!r} but it is not a real integration module "
            f"(stale entry). Remove or fix it."
        )
        assert integ[mod].get("reason"), f"[integration] {mod!r} needs a reason=."
        assert integ[mod].get("engine") in ("firefox", "chromium", "safari", "none"), (
            f"[integration] {mod!r} has engine={integ[mod].get('engine')!r}; expected firefox, "
            f"chromium, safari or none."
        )

    # Safari has no integration harness yet. State it, with the reason, and fail the day a
    # module starts to claim coverage without being named here.
    assert safari_cfg.get("reason"), "[integration_safari] needs a reason= saying why no module covers safari."
    for mod in safari_modules:
        assert mod in modules, f"[integration_safari] covered_modules lists {mod!r}, not a real module."
    conftest_src = P.read_text(P.TESTS_DIR / "conftest.py")
    fixture_src = conftest_src[conftest_src.index("def _integration_browsers"):]
    fixture_src = fixture_src[:fixture_src.index("_INTEGRATION_BROWSERS =")]
    assert ('"safari"' in fixture_src or "'safari'" in fixture_src) == bool(safari_cfg["fixture_runs_safari"]), (
        "tests/conftest.py _integration_browsers() and [integration_safari].fixture_runs_safari "
        "disagree. If the parametrized fixture now runs safari, every module that takes it "
        "claims safari coverage: record that (and name the modules in covered_modules); if the "
        "flag is set but the fixture does not run safari, clear it."
    )

    used_fixture = 0
    for mod in sorted(modules):
        text = P.read_text(P.INTEGRATION_DIR / mod)
        uses = P.module_uses_swe(text)
        if uses:
            used_fixture += 1
        mlvl = P.module_level_engine_marker(text)
        exempt = mod in integ

        if mlvl is not None:
            assert exempt and integ[mod].get("scope") == "module", (
                f"{mod} carries a MODULE-LEVEL {mlvl}_only marker (it does NOT run under the "
                f"other engine) but is not registered as a module exemption in parity.toml "
                f"[integration] (scope=\"module\"). Add it with a reason."
            )

        assert uses or exempt, (
            f"{mod} neither consumes the parametrized server_with_extension fixture nor is "
            f"registered in parity.toml [integration]. Parametrize it over the browser engine "
            f"(use server_with_extension / mcp / full_mcp_system-that-chains-to-it), or add an "
            f"[integration] exemption with a reason (e.g. server-only, or inline-Firefox)."
        )

        marker_calls = P.engine_marker_calls(text)
        for name, has_reason in marker_calls:
            assert has_reason, (
                f"a @pytest.mark.{name} in {mod} carries no reason string. The convention "
                f"(pytest.ini) is a REASON as the first positional arg, e.g. "
                f"@pytest.mark.{name}(\"why this engine only\")."
            )

        # Engine-bound BY CONSTRUCTION: a test that builds its own <Engine>TestManager runs
        # on one engine with no marker to deselect on, so neither the module-level check
        # above nor pytest's deselect count can see it. Declare each one explicitly.
        detected = P.inline_engine_bound_tests(text)
        declared = set(integ.get(mod, {}).get("inline_engine_tests", []))
        assert set(detected) == declared, (
            f"{mod}: inline_engine_tests in parity.toml [integration] does not match reality.\n"
            f"  builds its own browser (detected): {sorted(detected) or '(none)'}\n"
            f"  declared in parity.toml:           {sorted(declared) or '(none)'}\n"
            f"  undeclared (runs on ONE engine, invisibly): {sorted(set(detected) - declared) or '(none)'}\n"
            f"  stale declarations (no longer build a browser): {sorted(declared - set(detected)) or '(none)'}\n"
            f"Either parametrize the test over the engine (take server_with_extension), or "
            f"list it in [integration].\"{mod}\".inline_engine_tests with an engine= and a reason=."
        )
        if detected:
            engines = set(detected.values())
            assert len(engines) == 1 and integ[mod].get("engine") in engines, (
                f"{mod}: its inline_engine_tests build {sorted(engines)} browsers but the "
                f"[integration] entry says engine={integ[mod].get('engine')!r}. They must agree "
                f"(split the entry if a module ever pins tests to both engines)."
            )

        claims_safari = (
            mlvl == "safari"
            or any(name == "safari_only" for name, _r in marker_calls)
            or "safari" in set(detected.values())
            or integ.get(mod, {}).get("engine") == "safari"
        )
        assert claims_safari == (mod in safari_modules), (
            f"{mod} {'claims' if claims_safari else 'does not claim'} Safari coverage (a "
            f"safari_only marker, a SafariTestManager, or engine = \"safari\") but "
            f"[integration_safari].covered_modules {'lacks' if claims_safari else 'lists'} it. "
            f"No integration module covers Safari until its harness exists; keep that list true."
        )

    assert used_fixture >= 1, (
        "No integration module was detected as using server_with_extension — the "
        "module_uses_swe grep rotted (it should match many modules)."
    )


# =====================================================================================
# H. Component version lockstep (the three manifests + the Python side + package.json)
# =====================================================================================
def test_H_version_lockstep(roots):
    gv = P.parse_manifest(roots["gecko"])["version"]
    cv = P.parse_manifest(roots["chromium"])["version"]
    sv_ext = P.parse_manifest(roots["safari"])["version"]
    assert gv == cv == sv_ext, (
        f"Manifest version mismatch: gecko {gv!r}, chromium {cv!r}, safari {sv_ext!r}. All "
        f"extensions must move in lockstep (design.md D15/AGENTS.md bump rule). Set every "
        f"manifest.json \"version\" field to the same value."
    )

    # The server and the launcher share ONE number (shared-py/browserplug_shared/version.py), and it moves with
    # the extensions: they speak a single wire contract, so a build where they disagree is
    # exactly the skew /health warns about — it must never be the state of the repo itself.
    sv = P.parse_python_version()
    assert sv == gv, (
        f"Python/extension version mismatch: shared-py/browserplug_shared/version.py {sv!r} vs manifests {gv!r}. "
        f"All FIVE carriers move together — set __version__ in shared-py/browserplug_shared/version.py and the "
        f"\"version\" field in all three manifest.json files and package.json to the same value."
    )

    # package.json is a further carrier. Nothing consumes it, so it can only drift silently.
    pv = P.parse_package_json_version()
    assert pv == gv, (
        f"package.json version {pv!r} differs from the shared version {gv!r}. Set \"version\" "
        f"in package.json to the same value as the other carriers."
    )


# =====================================================================================
# I. Verbatim-ported blocks stay code-identical between the trees
# =====================================================================================
def test_I_identical_blocks_have_not_drifted(reg, roots):
    """Blocks that were ported to be identical must still BE identical.

    Invariant E proves a slice anchor still exists; it says nothing about what sits
    between the anchors. A block that drifts there gives one engine different semantics
    while ALL trees' twin suites stay green — each twin only ever reads its own copy.

    Safari's copy differs from gecko's by exactly the substitutions the entry lists
    (`safari_substitutions`, [old, new] plain-text pairs applied to GECKO's lines): it reaches
    a tab through getTab(), which runs behind site-access.js, where gecko calls
    browser.tabs.get() directly. Chromium is compared with no substitution.
    """
    entries = reg.get("identical_blocks") or []
    assert entries, (
        "parity.toml declares no [[identical_blocks]]. At least the content.act deadline "
        "block is supposed to be listed — the registry was gutted, or the loader stopped "
        "reading array-of-tables."
    )
    for entry in entries:
        rel = entry["file"]
        blocks = {t: P.slice_block(P.read_text(roots[t] / rel), entry["start"], entry["end"]) for t in roots}
        for side, blk in blocks.items():
            assert blk.strip(), (
                f"identical_block {entry['name']!r}: the slice {entry['start']!r} .. "
                f"{entry['end']!r} came back EMPTY in the {side} {rel}. The anchors moved or "
                f"were renamed — restore them (invariant E depends on the same text), or "
                f"update parity.toml if the block genuinely went away."
            )
        lines = {t: P.code_lines(b) for t, b in blocks.items()}
        gl = lines["gecko"]
        # Floor-guard: a comparison of two near-empty blocks proves nothing.
        assert len(gl) >= 20, (
            f"identical_block {entry['name']!r} reduced to only {len(gl)} code lines in gecko — "
            f"the slice or parity_lib.code_lines is under-matching. Fix the extractor."
        )
        subs = entry.get("safari_substitutions", [])
        if subs:
            assert entry.get("safari_substitution_reason"), (
                f"identical_block {entry['name']!r} has safari_substitutions but no "
                f"safari_substitution_reason."
            )
        gecko_text = "\n".join(gl)
        for old, _new in subs:
            assert old in gecko_text, (
                f"identical_block {entry['name']!r}: safari substitution {old!r} no longer occurs in "
                f"gecko's block. Drop the stale pair from parity.toml."
            )
        expected = {"chromium": gl, "safari": P.apply_substitutions(gl, subs)}
        for tree in FOLLOWERS:
            if lines[tree] != expected[tree]:
                import difflib
                label = "gecko" + (" (+ safari substitutions)" if tree == "safari" and subs else "")
                diff = "\n".join(difflib.unified_diff(expected[tree], lines[tree], label, tree,
                                                      lineterm="", n=2))
                pytest.fail(
                    f"identical_block {entry['name']!r} has DRIFTED between gecko and {tree}:\n{diff}\n\n"
                    f"Reason it must not: {entry['reason']}\n"
                    f"Fix the code in whichever tree is wrong (this block is ported verbatim; only "
                    f"whole-line // comments may differ, so an engine-specific note needs its own "
                    f"comment line). If the divergence is genuinely required, move the block out of "
                    f"[[identical_blocks]] in parity.toml, or (safari only) add the substitution to "
                    f"its safari_substitutions WITH a reason."
                )


# =====================================================================================
# J. Every wire action the server sends is handled by every extension
# =====================================================================================
def test_J_server_sent_actions_are_handled_by_all_extensions(reg, roots):
    """Invariant A compares the trees with each other, never with the server.

    A misspelt action in `server/tools/` would ride through every unit test (the fakes
    used to answer anything) and fail only in a real browser, as an unknown-action error.
    """
    sent = P.parse_server_sent_actions()
    floor = reg["server_sent_actions"]["floor"]
    assert len(sent) >= floor, (
        f"Only {len(sent)} literal wire actions found in server/ (floor {floor}). The "
        f"extractor in parity_lib.parse_server_sent_actions stopped matching; fix it, do "
        f"not lower the floor."
    )
    handled = {t: P.parse_action_strings(P.read_text(r / "background.js")) for t, r in roots.items()}
    exempt = set(reg["action_strings"].get("exempt", []))  # fail closed, so still handled
    problems = []
    for action, where in sorted(sent.items()):
        for tree, actions in handled.items():
            if action not in actions and action not in exempt:
                problems.append(f"  {action!r} (sent at {', '.join(where)}) has no case in "
                                f"extension-{tree}/background.js")
    assert not problems, (
        "The server sends wire actions the extensions do not handle:\n" + "\n".join(problems)
        + "\nFix the spelling in server/, or add the `case` to every background.js "
        "(.tmp/dev-docs/parity-enforcement.md, 'Adding a wire action end to end')."
    )


def test_J_dynamic_request_sites_are_declared(reg):
    """A `.request(<variable>)` call is invisible to the extractor; each must be listed."""
    declared = set(reg["server_sent_actions"]["dynamic_sites"])
    found = {site.rsplit(":", 1)[0] for site in P.parse_dynamic_request_sites()}
    assert found == declared, (
        f"Call sites whose action is a variable changed.\n"
        f"  undeclared: {sorted(found - declared)}\n"
        f"  declared but gone: {sorted(declared - found)}\n"
        "Check every value the new site can send is a literal the extractor reads, then "
        "list the file in [server_sent_actions.dynamic_sites] in parity.toml with a reason."
    )

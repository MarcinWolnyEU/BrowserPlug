"""The parity validator bites: each invariant fails on a deliberately broken copy of the trees.

A validator that cannot fail proves nothing, and a registry edit can quietly turn one into
that (a glob that matches nothing, an extractor that finds an empty set). Each case here copies
the three extension trees to a scratch directory, breaks one thing, points the validator at the
copy through BROWSERPLUG_PARITY_TREE_ROOT (parity_lib.tree_root), and asserts the invariant
that owns that breakage fails and names it. The unbroken copy must pass first, so a failure
below is the mutation's doing and not the scratch copy's.

Nothing in the real trees is touched. Test directories (tests/js*, tests/integration) are the
real ones unless a case swaps them for a copy with monkeypatch.
"""
from __future__ import annotations

import inspect
import json
import shutil

import pytest

import parity_lib as P
import test_parity as T

TREES = ("extension-gecko", "extension-chromium", "extension-safari")
FAILURES = (AssertionError, pytest.fail.Exception)


@pytest.fixture(scope="module")
def pristine(tmp_path_factory):
    """One copy of the three trees for the whole module (copying them is the slow part)."""
    root = tmp_path_factory.mktemp("parity-bite")
    for tree in TREES:
        shutil.copytree(P.ROOT / tree, root / tree)
    return root


class Scratch:
    """The module's copy of the trees, with every change undone when a case ends."""

    def __init__(self, root):
        self.root = root
        self._undo = {}

    def path(self, rel):
        return self.root / rel

    def _remember(self, path):
        if path not in self._undo:
            self._undo[path] = path.read_bytes() if path.exists() else None

    def write(self, rel, text):
        path = self.path(rel)
        self._remember(path)
        path.write_text(text, encoding="utf-8", newline="")

    def read(self, rel):
        return self.path(rel).read_text(encoding="utf-8")

    def edit(self, rel, old, new, count=1):
        text = self.read(rel)
        assert text.count(old) == count, f"{rel}: {old!r} occurs {text.count(old)} times"
        self.write(rel, text.replace(old, new))

    def append(self, rel, text):
        self.write(rel, self.read(rel) + text)

    def delete(self, rel):
        path = self.path(rel)
        self._remember(path)
        path.unlink()

    def edit_manifest(self, mutate):
        manifest = json.loads(self.read("extension-safari/manifest.json"))
        mutate(manifest)
        self.write("extension-safari/manifest.json", json.dumps(manifest))

    def restore(self):
        for path, data in self._undo.items():
            if data is None:
                path.unlink(missing_ok=True)
            else:
                path.write_bytes(data)
        self._undo.clear()


@pytest.fixture
def scratch(pristine, monkeypatch):
    """The copy, with the validator pointed at it; undone afterwards."""
    monkeypatch.setenv("BROWSERPLUG_PARITY_TREE_ROOT", str(pristine))
    scratch = Scratch(pristine)
    yield scratch
    scratch.restore()


def call(test_fn):
    """Run one invariant the way pytest would, building the fixtures it names."""
    reg = P.load_registry()
    roots = {tree: P.tree_dir(reg, tree) for tree in P.TREES}
    available = {"reg": reg, "roots": roots, "gecko_root": roots["gecko"],
                 "chromium_root": roots["chromium"], "safari_root": roots["safari"]}
    wanted = inspect.signature(test_fn).parameters
    return test_fn(**{name: available[name] for name in wanted})


def expect_failure(test_fn, *fragments):
    with pytest.raises(FAILURES) as caught:
        call(test_fn)
    message = str(caught.value)
    for fragment in fragments:
        assert fragment in message, f"{test_fn.__name__} failed, but not with {fragment!r}:\n{message[:1500]}"


# ---- the control ---------------------------------------------------------------

def test_the_unbroken_copy_passes_every_tree_invariant(scratch):
    for fn in (T.test_A_action_string_parity, T.test_B_automation_method_parity,
               T.test_C_shared_files_and_classification, T.test_E_slice_anchor_existence,
               T.test_F_manifest_capabilities, T.test_F_safari_manifest_capabilities,
               T.test_H_version_lockstep, T.test_I_identical_blocks_have_not_drifted,
               T.test_J_server_sent_actions_are_handled_by_all_extensions):
        call(fn)


# ---- C: shared files and classification ---------------------------------------

def test_C_a_drifted_shared_file_in_safari(scratch):
    scratch.append("extension-safari/options.js", "\n// drift\n")
    expect_failure(T.test_C_shared_files_and_classification,
                   "options.js: sha256 differs (gecko vs safari)", "sync_common.py")


def test_C_a_shared_file_missing_from_safari(scratch):
    scratch.delete("extension-safari/wan-diagnosis.js")
    expect_failure(T.test_C_shared_files_and_classification, "wan-diagnosis.js")


def test_C_a_file_nobody_classified_in_safari(scratch):
    scratch.write("extension-safari/stray.js", "// stray\n")
    expect_failure(T.test_C_shared_files_and_classification,
                   "Unclassified files in extension-safari/", "stray.js")


def test_C_content_main_drifting_between_chromium_and_safari(scratch):
    scratch.append("extension-safari/content-main.js", "\n// safari-only edit\n")
    expect_failure(T.test_C_shared_files_and_classification,
                   "content-main.js differs between extension-chromium/ and extension-safari/",
                   "chromium is its source")


def test_C_safari_only_file_that_also_exists_elsewhere(scratch):
    scratch.write("extension-gecko/site-access.js", "// copy\n")
    expect_failure(T.test_C_shared_files_and_classification, "site-access.js")


# ---- A, B, J: actions ----------------------------------------------------------

def test_A_and_J_an_action_case_missing_from_safari(scratch):
    scratch.edit("extension-safari/background.js", "case 'tabs.list':", "case 'tabs.lst':")
    expect_failure(T.test_A_action_string_parity, "missing in safari", "tabs.list")
    expect_failure(T.test_J_server_sent_actions_are_handled_by_all_extensions,
                   "has no case in extension-safari/background.js")


def test_A_an_extra_action_only_safari_has(scratch):
    scratch.edit("extension-safari/background.js", "case 'tabs.list':",
         "case 'tabs.list':\n      case 'tabs.extra':")
    expect_failure(T.test_A_action_string_parity, "only in safari", "tabs.extra")


def test_B_a_forked_automation_method_set_in_safari(scratch):
    scratch.edit("extension-safari/automation.js", "case 'hover':", "case 'hoverx':")
    expect_failure(T.test_B_automation_method_parity, "differs between gecko and safari", "hover")


# ---- E: slice anchors ----------------------------------------------------------

def test_E_a_renamed_anchor_in_safari_background(scratch):
    scratch.edit("extension-safari/background.js", "// ---- end automation invoke path",
         "// ---- end of the invoke path")
    expect_failure(T.test_E_slice_anchor_existence, "is NOT present", "(safari)")


# ---- F: manifests ---------------------------------------------------------------

def test_F_a_permission_added_to_the_safari_manifest_without_a_mapping(scratch):
    scratch.edit_manifest(lambda m: m["permissions"].append("history"))
    expect_failure(T.test_F_safari_manifest_capabilities, "safari permission 'history' is unaccounted for")


def test_F_a_permission_declared_absent_comes_back_in_safari(scratch):
    scratch.edit_manifest(lambda m: m["permissions"].append("webRequestBlocking"))
    expect_failure(T.test_F_safari_manifest_capabilities, "webRequestBlocking", "absent-by-design in safari")


def test_F_a_mapped_permission_dropped_from_the_safari_manifest(scratch):
    scratch.edit_manifest(lambda m: m["permissions"].remove("webNavigation"))
    expect_failure(T.test_F_safari_manifest_capabilities, "maps to safari 'webNavigation'")


def test_F_site_access_dropped_from_the_background_scripts(scratch):
    scratch.edit_manifest(lambda m: m["background"]["scripts"].remove("site-access.js"))
    expect_failure(T.test_F_safari_manifest_capabilities, "background.scripts lacks 'site-access.js'")


def test_F_a_gecko_script_missing_from_the_safari_page(scratch):
    scratch.edit_manifest(lambda m: m["background"]["scripts"].remove("token-trust.js"))
    expect_failure(T.test_F_safari_manifest_capabilities, "gecko's list in gecko's order")


def test_F_a_sidebar_or_a_service_worker_in_the_safari_manifest(scratch):
    for key, value, fragment in (("sidebar_action", {"default_panel": "popup/popup.html"}, "sidebar_action"),
                                 ("action", {}, "'action'")):
        scratch.edit_manifest(lambda m, key=key, value=value: m.__setitem__(key, value))
        expect_failure(T.test_F_safari_manifest_capabilities, fragment, "forbidden_keys")
        scratch.restore()


def test_F_the_main_world_script_must_stay_main_world(scratch):
    scratch.edit_manifest(lambda m: [e.pop("world", None) for e in m["content_scripts"]])
    expect_failure(T.test_F_safari_manifest_capabilities, "world MAIN")


# ---- H: versions ----------------------------------------------------------------

def test_H_a_version_mismatch_in_the_safari_manifest(scratch):
    scratch.edit_manifest(lambda m: m.__setitem__("version", "9.9.9"))
    expect_failure(T.test_H_version_lockstep, "safari '9.9.9'")


# ---- I: identical blocks ---------------------------------------------------------

def test_I_safari_calling_browser_tabs_get_directly_inside_an_identical_block(scratch):
    scratch.edit("extension-safari/background.js", "(await getTab(actTabId)).url",
         "(await browser.tabs.get(actTabId)).url")
    expect_failure(T.test_I_identical_blocks_have_not_drifted, "has DRIFTED between gecko and safari",
                   "content.act step deadline")


def test_I_any_other_drift_in_safari_is_not_covered_by_the_substitution(scratch):
    scratch.edit("extension-safari/background.js", "async function navUrlBefore(tabId) {",
         "async function navUrlBefore(tabId) {\n  tabId = tabId || 0;")
    expect_failure(T.test_I_identical_blocks_have_not_drifted, "navigation landing diagnostics")


# ---- D and G: tests and integration modules -----------------------------------------

def test_D_an_unclassified_safari_test(tmp_path, monkeypatch):
    copy = tmp_path / "js-safari"
    shutil.copytree(P.JS_SAFARI_DIR, copy)
    (copy / "stray.test.mjs").write_text("// stray\n", encoding="utf-8")
    monkeypatch.setattr(P, "JS_SAFARI_DIR", copy)
    expect_failure(T.test_D_js_test_coverage, "on disk but unclassified: ['stray.test.mjs']")


def test_D_a_gecko_twin_that_lost_its_safari_twin_and_its_gap_row(tmp_path, monkeypatch):
    copy = tmp_path / "js-safari"
    shutil.copytree(P.JS_SAFARI_DIR, copy)
    (copy / "neterror.test.mjs").unlink()
    monkeypatch.setattr(P, "JS_SAFARI_DIR", copy)
    expect_failure(T.test_D_js_test_coverage, "neterror.test.mjs")


def test_G_a_module_claiming_safari_coverage_without_being_registered(tmp_path, monkeypatch):
    copy = tmp_path / "integration"
    shutil.copytree(P.INTEGRATION_DIR, copy, ignore=shutil.ignore_patterns("__pycache__"))
    (copy / "test_zz_safari.py").write_text(
        "import pytest\n\npytestmark = pytest.mark.safari_only(\"a reason\")\n\n\n"
        "def test_it(server_with_extension):\n    pass\n", encoding="utf-8")
    monkeypatch.setattr(P, "INTEGRATION_DIR", copy)
    expect_failure(T.test_G_integration_coverage, "test_zz_safari.py", "safari")


def test_G_the_registry_says_plainly_that_no_module_covers_safari():
    reg = P.load_registry()["integration_safari"]
    assert reg["fixture_runs_safari"] is False
    assert reg["covered_modules"] == []
    assert reg["reason"]

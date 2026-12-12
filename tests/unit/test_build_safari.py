"""scripts/build_safari.py without Xcode: the commands, the project-file patch, the developer
directory choice and the driver on a fake runner.

The script itself runs only on macOS; everything it decides is a pure function here, so the
Windows and Linux runs of this file prove the parts that can be wrong without a Mac:
  - the converter and xcodebuild command lines (ad-hoc signing unless an identity is named);
  - the bundle-identifier fix (the one step that made the first build fail);
  - when DEVELOPER_DIR is set;
  - that main() refuses on any other platform and, on a fake darwin, runs the steps in order
    and stops at the first failure.
"""
import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "build_safari.py"
_spec = importlib.util.spec_from_file_location("build_safari", SCRIPT)
bs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bs)

ID = "net.marcinwolny.browserplug"

# The shape of what the converter wrote (trimmed): the app target with <prefix>.<AppName>, the
# extension target with <id>.Extension, in Debug and Release each.
PBXPROJ = """\
/* Begin XCBuildConfiguration section */
\t\tAAA /* Debug */ = {
\t\t\tbuildSettings = {
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "com.example.BrowserPlug";
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t};
\t\t};
\t\tBBB /* Release */ = {
\t\t\tbuildSettings = {
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "com.example.BrowserPlug";
\t\t\t};
\t\t};
\t\tCCC /* Debug */ = {
\t\t\tbuildSettings = {
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "net.marcinwolny.browserplug.Extension";
\t\t\t};
\t\t};
\t\tDDD /* Release */ = {
\t\t\tbuildSettings = {
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = net.marcinwolny.browserplug.Extension;
\t\t\t};
\t\t};
/* End XCBuildConfiguration section */
"""


# The JSON-style project.xcproj Xcode 27.2's converter writes, trimmed from a real run
# (`safari-web-extension-converter extension-safari --app-name BrowserPlug --bundle-identifier
# net.marcinwolny.browserplug --macos-only`). The setting sits once per target, not per
# configuration, and the app target's value is <prefix>.<AppName>: net.marcinwolny.BrowserPlug.
XCPROJ = """\
{
  "default-configuration": "Release",
  "configurations": [
    "Debug",
    "Release",
  ],
  "targets": [
    {
      "name": "BrowserPlug",
      "id": "52B7264C30CCBDFE00DD3422",
      "product": "Products/BrowserPlug.app",
      "product-type": "application",
      "dependencies": [
        "BrowserPlug Extension",
      ],
      "build-settings": {
        "INFOPLIST_KEY_CFBundleDisplayName": "BrowserPlug",
        "MARKETING_VERSION": "1.0",
        "OTHER_LDFLAGS": [
          "-framework",
          "SafariServices",
          "-framework",
          "WebKit",
        ],
        "PRODUCT_BUNDLE_IDENTIFIER": "net.marcinwolny.BrowserPlug",
        "PRODUCT_NAME": "$(TARGET_NAME)",
        "REGISTER_APP_GROUPS": "YES",
        "SWIFT_VERSION": "5.0",
      },
    }, {
      "name": "BrowserPlug Extension",
      "id": "52B7266730CCBE0000DD3422",
      "product": "Products/BrowserPlug Extension.appex",
      "product-type": "app-extension",
      "build-settings": {
        "INFOPLIST_KEY_CFBundleDisplayName": "BrowserPlug Extension",
        "MACOSX_DEPLOYMENT_TARGET": "12.0",
        "PRODUCT_BUNDLE_IDENTIFIER": "net.marcinwolny.browserplug.Extension",
        "PRODUCT_NAME": "$(TARGET_NAME)",
        "SKIP_INSTALL": "YES",
      },
    },
  ],
  "build-settings": {
    "ALWAYS_SEARCH_USER_PATHS": "NO",
    "SWIFT_OPTIMIZATION_LEVEL[config=Debug]": "-Onone",
  },
  "last-upgrade": "27.2",
  "last-swift-update": "27.2",
}
"""

TESTS_TARGETS = ('        "PRODUCT_BUNDLE_IDENTIFIER": "net.marcinwolny.browserplug.BrowserPlugTests",\n'
                 '        "PRODUCT_BUNDLE_IDENTIFIER": "com.other.BrowserPlugUITests",\n')


# ---- commands ---------------------------------------------------------------

def test_the_converter_command_names_the_tree_the_id_and_the_no_prompt_flags():
    cmd = bs.converter_command("/t/extension-safari", "/o", "BrowserPlug", ID)
    assert cmd[:3] == ["xcrun", "safari-web-extension-converter", "/t/extension-safari"]
    assert cmd[cmd.index("--project-location") + 1] == "/o"
    assert cmd[cmd.index("--app-name") + 1] == "BrowserPlug"
    assert cmd[cmd.index("--bundle-identifier") + 1] == ID
    for flag in ("--macos-only", "--copy-resources", "--no-open", "--no-prompt", "--force"):
        assert flag in cmd


def test_xcodebuild_signs_ad_hoc_with_no_team_by_default():
    cmd = bs.xcodebuild_command("/o/BrowserPlug/BrowserPlug.xcodeproj", "BrowserPlug", "Debug", "/o/dd")
    assert cmd[0] == "xcodebuild" and cmd[-1] == "build"
    assert "CODE_SIGN_IDENTITY=-" in cmd
    assert "CODE_SIGN_STYLE=Manual" in cmd
    assert "DEVELOPMENT_TEAM=" in cmd
    assert cmd[cmd.index("-scheme") + 1] == "BrowserPlug"
    assert cmd[cmd.index("-configuration") + 1] == "Debug"
    assert cmd[cmd.index("-derivedDataPath") + 1] == "/o/dd"


def test_a_named_identity_is_the_only_way_off_ad_hoc():
    cmd = bs.xcodebuild_command("p", "BrowserPlug", "Release", "dd", identity="Apple Development: Me (TEAM)")
    assert "CODE_SIGN_IDENTITY=Apple Development: Me (TEAM)" in cmd
    assert "CODE_SIGN_IDENTITY=-" not in cmd
    # Whatever the arguments, no other identity can appear.
    for identity in (None, ""):
        assert "CODE_SIGN_IDENTITY=-" in bs.xcodebuild_command("p", "A", "Debug", "d", identity)


def test_the_built_app_and_the_pluginkit_listing_have_fixed_places():
    assert bs.app_path("/o/dd", "Release", "BrowserPlug") == Path("/o/dd/Build/Products/Release/BrowserPlug.app")
    assert bs.pluginkit_command() == ["pluginkit", "-mAvvv", "-p", "com.apple.Safari.web-extension"]


# ---- the bundle identifier fix ----------------------------------------------

def test_pbxproj_the_app_target_id_becomes_the_bundle_id_and_the_extension_keeps_its_own():
    text, changed = bs.patch_bundle_identifier(PBXPROJ, ID, "BrowserPlug")
    assert changed == 2
    assert text.count(f'PRODUCT_BUNDLE_IDENTIFIER = "{ID}";') == 2
    assert "com.example" not in text
    assert text.count(f"{ID}.Extension") == 2, "both extension configurations untouched"
    assert 'PRODUCT_NAME = "$(TARGET_NAME)";' in text, "nothing else is rewritten"


def test_xcproj_the_app_target_id_becomes_the_bundle_id_and_the_extension_keeps_its_own():
    text, changed = bs.patch_bundle_identifier(XCPROJ, ID, "BrowserPlug")
    assert changed == 1, "the converter writes the setting once per target"
    assert text.count(f'"PRODUCT_BUNDLE_IDENTIFIER": "{ID}",') == 1, "the comma after the value survives"
    assert '"PRODUCT_BUNDLE_IDENTIFIER": "net.marcinwolny.BrowserPlug"' not in text
    assert text.count(f'"PRODUCT_BUNDLE_IDENTIFIER": "{ID}.Extension"') == 1
    # The file is not JSON (Xcode writes trailing commas), so the check is that exactly one
    # line changed and every other byte is where it was.
    before, after = XCPROJ.splitlines(), text.splitlines()
    assert len(before) == len(after)
    assert [i for i, (a, b) in enumerate(zip(before, after)) if a != b] == [
        before.index('        "PRODUCT_BUNDLE_IDENTIFIER": "net.marcinwolny.BrowserPlug",')]


def test_xcproj_already_right_is_unchanged_byte_for_byte():
    once, _ = bs.patch_bundle_identifier(XCPROJ, ID, "BrowserPlug")
    twice, changed = bs.patch_bundle_identifier(once, ID, "BrowserPlug")
    assert changed == 0 and twice == once
    same, none = bs.patch_bundle_identifier(PBXPROJ.replace("com.example.BrowserPlug", ID), ID, "BrowserPlug")
    assert none == 0 and same == PBXPROJ.replace("com.example.BrowserPlug", ID)


@pytest.mark.parametrize("sample, line_start", [
    (XCPROJ, '        "PRODUCT_BUNDLE_IDENTIFIER": '),
    (PBXPROJ, '\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = '),
])
def test_tests_and_ui_tests_targets_are_left_alone_in_both_syntaxes(sample, line_start):
    if sample is XCPROJ:
        extra = TESTS_TARGETS
    else:
        extra = (f'{line_start}"{ID}.BrowserPlugTests";\n{line_start}"com.other.BrowserPlugUITests";\n')
    with_tests = sample.replace(sample.splitlines(keepends=True)[-2], extra + sample.splitlines(keepends=True)[-2], 1)
    assert "BrowserPlugUITests" in with_tests
    text, changed = bs.patch_bundle_identifier(with_tests, ID, "BrowserPlug")
    assert changed == (1 if sample is XCPROJ else 2)
    assert "BrowserPlugTests" in text and "com.other.BrowserPlugUITests" in text
    assert text.count("BrowserPlugTests") == with_tests.count("BrowserPlugTests")


def test_only_a_value_ending_in_the_app_name_is_the_app_target():
    text = PBXPROJ.replace("com.example.BrowserPlug", "com.example.Other")
    with pytest.raises(bs.BuildError, match="no PRODUCT_BUNDLE_IDENTIFIER ending in .BrowserPlug"):
        bs.patch_bundle_identifier(text, ID, "BrowserPlug")


@pytest.mark.parametrize("sample, extension", [(PBXPROJ, "net.marcinwolny.browserplug.Extension"),
                                                (XCPROJ, "net.marcinwolny.browserplug.Extension")])
def test_an_extension_id_not_prefixed_by_the_app_id_fails_clearly_after_the_patch(sample, extension):
    text = sample.replace(extension, "org.elsewhere.Extension", 1)
    with pytest.raises(bs.BuildError, match="not prefixed by the app's"):
        bs.patch_bundle_identifier(text, ID, "BrowserPlug")


def test_a_project_with_no_extension_id_is_an_error_not_a_silent_pass():
    only_app = "\n".join(line for line in XCPROJ.splitlines() if ".Extension" not in line)
    with pytest.raises(bs.BuildError, match="no extension target id"):
        bs.patch_bundle_identifier(only_app, ID, "BrowserPlug")


def test_an_unrelated_project_file_is_an_error_not_a_silent_pass():
    with pytest.raises(bs.BuildError):
        bs.patch_bundle_identifier("// nothing here\n", ID, "BrowserPlug")


def test_the_project_file_is_found_by_name_preferring_xcproj(tmp_path):
    project = tmp_path / "BrowserPlug.xcodeproj"
    project.mkdir()
    with pytest.raises(bs.BuildError, match="project.xcproj or project.pbxproj"):
        bs.find_project_file(project)
    (project / "project.pbxproj").write_text("x", encoding="utf-8")
    assert bs.find_project_file(project).name == "project.pbxproj"
    (project / "project.xcproj").write_text("x", encoding="utf-8")
    assert bs.find_project_file(project).name == "project.xcproj"


def test_bundle_ids_are_validated():
    assert bs.validate_bundle_id(ID) == ID
    for bad in ("", "nodots", "has space.x", "a..b", "x.y/z", ".a.b", "a.b."):
        with pytest.raises(bs.BuildError):
            bs.validate_bundle_id(bad)


# ---- DEVELOPER_DIR -----------------------------------------------------------

@pytest.mark.parametrize("env_value, selected, installed, expected", [
    (None, "/Library/Developer/CommandLineTools\n", True, bs.XCODE_DEVELOPER_DIR),
    (None, "", True, bs.XCODE_DEVELOPER_DIR),
    (None, None, True, bs.XCODE_DEVELOPER_DIR),
    (None, "/Library/Developer/CommandLineTools", False, None),     # no Xcode to point at
    (None, "/Applications/Xcode.app/Contents/Developer\n", True, None),   # already right
    (None, "/Applications/Xcode-beta.app/Contents/Developer", True, None),  # the user's choice
    ("/my/xcode", "/Library/Developer/CommandLineTools", True, None),     # explicit wins
])
def test_developer_dir_is_set_only_when_the_command_line_tools_are_selected(env_value, selected, installed, expected):
    assert bs.choose_developer_dir(env_value, selected, installed) == expected


def test_the_environment_gets_developer_dir_only_when_one_is_chosen():
    base = {"PATH": "/usr/bin"}
    assert bs.build_environment(base, None) == base
    assert bs.build_environment(base, "/x")["DEVELOPER_DIR"] == "/x"
    assert "DEVELOPER_DIR" not in base, "the caller's mapping is not modified"


# ---- pluginkit output ---------------------------------------------------------

def test_registration_lines_keep_only_this_build():
    out = ("+    com.apple.other(1.0)\n"
           "+    net.marcinwolny.browserplug.Extension(1.1.0)\n"
           "\t Path = /x/BrowserPlug.app/Contents/PlugIns/BrowserPlug Extension.appex   net.marcinwolny.browserplug\n")
    lines = bs.registration_lines(out, ID)
    assert len(lines) == 2 and all(ID in line for line in lines)
    assert bs.registration_lines("", ID) == []


# ---- the driver ---------------------------------------------------------------

class FakeRun:
    """A subprocess.run stand-in that plays the converter and xcodebuild on disk."""

    def __init__(self, out_tree_text=XCPROJ, xcodebuild_rc=0, selected="/Library/Developer/CommandLineTools\n",
                 project_file="project.xcproj"):
        self.project_file = project_file
        self.calls = []
        self.out_tree_text = out_tree_text
        self.xcodebuild_rc = xcodebuild_rc
        self.selected = selected

    def __call__(self, command, env=None, check=False, text=True, capture_output=False):
        self.calls.append((list(command), dict(env or {})))

        class Result:
            returncode = 0
            stdout = ""
        result = Result()
        if command[0] == "xcode-select":
            result.stdout = self.selected
        elif command[:2] == ["xcrun", "safari-web-extension-converter"]:
            out = Path(command[command.index("--project-location") + 1])
            app = command[command.index("--app-name") + 1]
            project = out / app / f"{app}.xcodeproj"
            project.mkdir(parents=True)
            (project / self.project_file).write_text(self.out_tree_text, encoding="utf-8")
        elif command[0] == "xcodebuild":
            result.returncode = self.xcodebuild_rc
            if self.xcodebuild_rc == 0:
                dd = Path(command[command.index("-derivedDataPath") + 1])
                config = command[command.index("-configuration") + 1]
                (dd / "Build" / "Products" / config / "BrowserPlug.app").mkdir(parents=True)
        elif command[0] == "pluginkit":
            result.stdout = f"+    {ID}.Extension(1.1.0)\n"
        return result


@pytest.fixture
def tree(tmp_path):
    tree = tmp_path / "ext"
    tree.mkdir()
    (tree / "manifest.json").write_text("{}", encoding="utf-8")
    return tree


def test_main_refuses_on_every_platform_but_macos(tmp_path, capsys):
    for platform in ("win32", "linux"):
        assert bs.main(["--out", str(tmp_path / "o")], platform=platform) == 2
        assert "only on macOS" in capsys.readouterr().err
    assert not (tmp_path / "o").exists(), "nothing was created"


def test_main_runs_convert_patch_build_in_order_with_ad_hoc_signing(tree, tmp_path, capsys):
    fake = FakeRun()
    out = tmp_path / "o"
    rc = bs.main(["--tree", str(tree), "--out", str(out)], platform="darwin", run=fake,
                 environ={"PATH": "/usr/bin"}, xcode_installed=True)
    assert rc == 0
    commands = [c for c, _ in fake.calls]
    assert [c[0] for c in commands] == ["xcode-select", "xcrun", "xcodebuild", "pluginkit"]
    build_env = fake.calls[1][1]
    assert build_env["DEVELOPER_DIR"] == bs.XCODE_DEVELOPER_DIR, "the command line tools were selected"
    assert "CODE_SIGN_IDENTITY=-" in commands[2]
    patched = (out / "BrowserPlug" / "BrowserPlug.xcodeproj" / "project.xcproj").read_text(encoding="utf-8")
    assert f'"PRODUCT_BUNDLE_IDENTIFIER": "{ID}",' in patched and f"{ID}.BrowserPlug" not in patched
    text = capsys.readouterr().out
    assert "app: " in text and "BrowserPlug.app" in text
    assert "pluginkit registration:" in text and ID in text
    assert "signing: ad hoc" in text


def test_main_with_an_identity_says_so_and_passes_it_through(tree, tmp_path, capsys):
    fake = FakeRun()
    bs.main(["--tree", str(tree), "--out", str(tmp_path / "o"), "--identity", "Dev ID", "--configuration", "Release"],
            platform="darwin", run=fake, environ={}, xcode_installed=True)
    build = [c for c, _ in fake.calls if c[0] == "xcodebuild"][0]
    assert "CODE_SIGN_IDENTITY=Dev ID" in build and "Release" in build
    assert "signing: identity Dev ID" in capsys.readouterr().out


def test_main_stops_at_the_first_failing_step_and_does_not_report_an_app(tree, tmp_path, capsys):
    fake = FakeRun(xcodebuild_rc=65)
    rc = bs.main(["--tree", str(tree), "--out", str(tmp_path / "o")], platform="darwin", run=fake,
                 environ={}, xcode_installed=True)
    assert rc == 1
    assert [c[0][0] for c in fake.calls][-1] == "xcodebuild", "pluginkit was not asked after a failed build"
    captured = capsys.readouterr()
    assert "failed with exit status 65" in captured.err and "app: " not in captured.out


def test_main_patches_an_older_xcodes_pbxproj_too(tree, tmp_path):
    fake = FakeRun(out_tree_text=PBXPROJ, project_file="project.pbxproj")
    out = tmp_path / "o"
    assert bs.main(["--tree", str(tree), "--out", str(out)], platform="darwin", run=fake, environ={},
                   xcode_installed=True) == 0
    patched = (out / "BrowserPlug" / "BrowserPlug.xcodeproj" / "project.pbxproj").read_text(encoding="utf-8")
    assert f'PRODUCT_BUNDLE_IDENTIFIER = "{ID}";' in patched and "com.example" not in patched


def test_main_fails_clearly_when_the_converter_wrote_neither_project_file(tree, tmp_path, capsys):
    fake = FakeRun(project_file="something-else.json")
    rc = bs.main(["--tree", str(tree), "--out", str(tmp_path / "o")], platform="darwin", run=fake,
                 environ={}, xcode_installed=True)
    assert rc == 1 and all(c[0][0] != "xcodebuild" for c in fake.calls)
    assert "project.xcproj or project.pbxproj" in capsys.readouterr().err


def test_main_fails_before_building_when_the_converter_output_has_no_app_id(tree, tmp_path, capsys):
    fake = FakeRun(out_tree_text="// reshaped\n")
    rc = bs.main(["--tree", str(tree), "--out", str(tmp_path / "o")], platform="darwin", run=fake,
                 environ={}, xcode_installed=True)
    assert rc == 1
    assert all(c[0][0] != "xcodebuild" for c in fake.calls)
    assert "no PRODUCT_BUNDLE_IDENTIFIER" in capsys.readouterr().err


def test_no_build_stops_after_the_patch_and_dry_run_runs_nothing(tree, tmp_path, capsys):
    fake = FakeRun()
    assert bs.main(["--tree", str(tree), "--out", str(tmp_path / "o"), "--no-build"], platform="darwin",
                   run=fake, environ={}, xcode_installed=True) == 0
    assert all(c[0][0] != "xcodebuild" for c in fake.calls)
    capsys.readouterr()

    fake = FakeRun()
    assert bs.main(["--tree", str(tree), "--out", str(tmp_path / "o2"), "--dry-run"], platform="darwin",
                   run=fake, environ={}, xcode_installed=True) == 0
    assert fake.calls == [] and not (tmp_path / "o2").exists()
    shown = capsys.readouterr().out
    assert "safari-web-extension-converter" in shown and "xcodebuild" in shown


def test_main_rejects_a_directory_that_is_not_an_extension_and_a_bad_bundle_id(tmp_path, capsys):
    assert bs.main(["--tree", str(tmp_path)], platform="darwin", run=FakeRun(), environ={}) == 1
    assert "no manifest.json" in capsys.readouterr().err
    ok_tree = tmp_path / "t"
    ok_tree.mkdir()
    (ok_tree / "manifest.json").write_text("{}", encoding="utf-8")
    assert bs.main(["--tree", str(ok_tree), "--bundle-id", "nope"], platform="darwin", run=FakeRun(),
                   environ={}) == 1
    assert "not a bundle identifier" in capsys.readouterr().err

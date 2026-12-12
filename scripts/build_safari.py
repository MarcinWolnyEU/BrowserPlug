#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Build extension-safari/ into a macOS app Safari can load, with no Apple Developer account.

macOS only: it runs Xcode's `safari-web-extension-converter` on the tree (which writes an Xcode
project wrapping the extension in a small app) and builds that project with AD-HOC signing.
Nothing else is made: no archive, no notarisation, no installer.

    python scripts/build_safari.py                       # Debug build into dist/safari-app
    python scripts/build_safari.py --out /tmp/bp --configuration Release
    python scripts/build_safari.py --tree /tmp/baked-tree     # the test harness' baked copy
    python scripts/build_safari.py --dry-run             # print what it would run

Run the app once (or `open <printed .app path>`) and Safari lists the extension; an ad-hoc build
shows only while Safari > Settings > Developer > "Allow unsigned extensions" is on, and that
switch resets every time Safari quits. Ticking the extension's checkbox needs a person
(.tmp/dev-docs/safari-port.md, section 6).

Two traps the build has to step around, both from that file:
  * the converter (project.xcproj on Xcode 27, project.pbxproj on older Xcode) writes the app
    target's PRODUCT_BUNDLE_IDENTIFIER as <prefix>.<AppName>, but the
    extension's id is <bundle id>.Extension and must be prefixed by the app's, or xcodebuild fails
    with "Embedded binary's bundle identifier is not prefixed". patch_bundle_identifier() sets the
    app target's id to the bundle id passed in.
  * when `xcode-select` points at the command line tools, xcodebuild and the converter cannot
    find Xcode; DEVELOPER_DIR is pointed at /Applications/Xcode.app/Contents/Developer then.

The logic is in small pure functions (commands, the project-file patch, the developer-dir
choice, the registration filter) tested without Xcode in tests/unit/test_build_safari.py.
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

DEFAULT_BUNDLE_ID = "net.marcinwolny.browserplug"
DEFAULT_APP_NAME = "BrowserPlug"
DEFAULT_TREE = ROOT / "extension-safari"
DEFAULT_OUT = ROOT / "dist" / "safari-app"
XCODE_DEVELOPER_DIR = "/Applications/Xcode.app/Contents/Developer"
EXTENSION_POINT = "com.apple.Safari.web-extension"
AD_HOC = "-"

_BUNDLE_ID_RE = re.compile(r"^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$")
# Both spellings of a build setting: the classic project.pbxproj (`PRODUCT_BUNDLE_IDENTIFIER = x;`,
# value quoted or not) and the JSON-style project.xcproj newer Xcode writes
# (`"PRODUCT_BUNDLE_IDENTIFIER": "x",`, the comma absent on the last key of an object).
_PRODUCT_ID_RE = re.compile(r'("?PRODUCT_BUNDLE_IDENTIFIER"?\s*[=:]\s*)("?)([^";,\n]+)("?)([;,]?)')
# The converter's own project files, in the order they are looked for. Xcode 27 writes the first.
PROJECT_FILES = ("project.xcproj", "project.pbxproj")
EXTENSION_SUFFIX = "Extension"


class BuildError(Exception):
    """A step failed in a way the caller should read; main() prints it and exits nonzero."""


# --------------------------------------------------------------------------- pure functions

def validate_bundle_id(bundle_id: str) -> str:
    """The reverse-DNS id, or BuildError. Apple allows letters, digits, hyphens and dots."""
    if not _BUNDLE_ID_RE.match(bundle_id or ""):
        raise BuildError(f"{bundle_id!r} is not a bundle identifier (expected reverse-DNS, "
                         f"for example {DEFAULT_BUNDLE_ID})")
    return bundle_id


def converter_command(tree: Path | str, project_location: Path | str, app_name: str,
                      bundle_id: str) -> list[str]:
    """Apple's converter, macOS only, resources copied (not referenced), no prompts, overwriting."""
    return ["xcrun", "safari-web-extension-converter", str(tree),
            "--project-location", str(project_location),
            "--app-name", app_name,
            "--bundle-identifier", bundle_id,
            "--macos-only", "--copy-resources", "--no-open", "--no-prompt", "--force"]


def xcodebuild_command(project: Path | str, app_name: str, configuration: str,
                       derived_data: Path | str, identity: str | None = None) -> list[str]:
    """xcodebuild for the converter's project.

    Signing is ad hoc (`CODE_SIGN_IDENTITY=-`, manual style, no team) unless an explicit
    identity is given: nothing here ever picks a certificate from the keychain by itself.
    """
    return ["xcodebuild", "-project", str(project), "-scheme", app_name,
            "-configuration", configuration, "-derivedDataPath", str(derived_data),
            f"CODE_SIGN_IDENTITY={identity or AD_HOC}", "CODE_SIGN_STYLE=Manual",
            "DEVELOPMENT_TEAM=", "build"]


def choose_developer_dir(env_value: str | None, xcode_select_path: str | None,
                         xcode_installed: bool) -> str | None:
    """The DEVELOPER_DIR to export, or None to leave the environment alone.

    An explicit DEVELOPER_DIR wins. Otherwise, when `xcode-select -p` names the command line
    tools (or nothing) and Xcode itself is installed, Xcode's developer directory is used.
    """
    if env_value:
        return None
    selected = (xcode_select_path or "").strip()
    if selected and "CommandLineTools" not in selected:
        return None
    return XCODE_DEVELOPER_DIR if xcode_installed else None


def patch_bundle_identifier(project_text: str, bundle_id: str, app_name: str) -> tuple[str, int]:
    """Set the app target's PRODUCT_BUNDLE_IDENTIFIER to `bundle_id`. Returns (text, changed).

    Works on the text of either project file (see _PRODUCT_ID_RE). The converter writes the app
    target as <prefix>.<app_name> and the extension target as <bundle id>.Extension. Only a value
    whose last component is exactly `app_name` is the app target's, so only those are rewritten.
    An already-correct app id, the extension's, and any other target's (a tests or UI-tests
    target, whatever its id) are left alone.

    Raises BuildError when no app-target id is found (the converter's output changed shape: do
    not guess), when no extension id is found, or when an extension id is not prefixed by
    `bundle_id` after the patch (xcodebuild would refuse to embed it).
    """
    changed = 0
    app_ids = 0
    extension_ids: list[str] = []
    seen: list[str] = []

    def swap(m: re.Match) -> str:
        nonlocal changed, app_ids
        value = m.group(3)
        last = value.rsplit(".", 1)[-1]
        if value == bundle_id:
            app_ids += 1
            return m.group(0)
        if last == app_name:
            app_ids += 1
            changed += 1
            return f"{m.group(1)}{m.group(2)}{bundle_id}{m.group(4)}{m.group(5)}"
        if last == EXTENSION_SUFFIX:
            extension_ids.append(value)
        seen.append(value)
        return m.group(0)

    patched = _PRODUCT_ID_RE.sub(swap, project_text)
    if app_ids == 0:
        raise BuildError(
            f"no PRODUCT_BUNDLE_IDENTIFIER ending in .{app_name} was found in the converter's "
            f"project, so the app target's id cannot be fixed (ids seen: {sorted(set(seen)) or 'none'})")
    if not extension_ids:
        raise BuildError(f"no extension target id (PRODUCT_BUNDLE_IDENTIFIER ending in .{EXTENSION_SUFFIX}) "
                         f"was found, so its prefix cannot be checked (ids seen: {sorted(set(seen)) or 'none'})")
    unprefixed = sorted({v for v in extension_ids if not v.startswith(bundle_id + ".")})
    if unprefixed:
        raise BuildError(f"the extension's bundle identifier(s) {unprefixed} are not prefixed by the "
                         f"app's {bundle_id!r}; xcodebuild would refuse to embed them")
    return patched, changed


def app_path(derived_data: Path | str, configuration: str, app_name: str) -> Path:
    """Where xcodebuild leaves the .app for -derivedDataPath <derived_data>."""
    return Path(derived_data) / "Build" / "Products" / configuration / f"{app_name}.app"


def registration_lines(pluginkit_output: str, bundle_id: str) -> list[str]:
    """The lines of `pluginkit -mAvvv -p com.apple.Safari.web-extension` that name this build."""
    return [line.rstrip() for line in pluginkit_output.splitlines() if bundle_id in line]


def pluginkit_command() -> list[str]:
    return ["pluginkit", "-mAvvv", "-p", EXTENSION_POINT]


def find_project(project_location: Path, app_name: str) -> Path:
    """<location>/<app_name>/<app_name>.xcodeproj, the layout the converter writes."""
    path = Path(project_location) / app_name / f"{app_name}.xcodeproj"
    if not path.is_dir():
        found = sorted(Path(project_location).glob("*/*.xcodeproj"))
        if len(found) == 1:
            return found[0]
        raise BuildError(f"the converter left no {path} (found: {[str(p) for p in found] or 'nothing'})")
    return path


def find_project_file(project: Path) -> Path:
    """The project file inside <app>.xcodeproj: project.xcproj if there, else project.pbxproj."""
    for name in PROJECT_FILES:
        candidate = Path(project) / name
        if candidate.is_file():
            return candidate
    raise BuildError(f"{project} holds none of {' or '.join(PROJECT_FILES)}: the converter's "
                     f"output is not a project this script knows how to patch")


# --------------------------------------------------------------------------- the build

def build_environment(base_env: dict[str, str], developer_dir: str | None) -> dict[str, str]:
    env = dict(base_env)
    if developer_dir:
        env["DEVELOPER_DIR"] = developer_dir
    return env


def _run(run, command: list[str], env: dict[str, str], capture: bool = False):
    """Run one command, echoing it. A step that is not captured must exit 0 or the build stops."""
    print("$ " + " ".join(command), flush=True)
    result = run(command, env=env, check=False, text=True, **({"capture_output": True} if capture else {}))
    if not capture and result.returncode != 0:
        raise BuildError(f"`{' '.join(command[:2])}` failed with exit status {result.returncode}")
    return result


def main(argv: list[str] | None = None, *, platform: str | None = None, run=None,
         environ: dict[str, str] | None = None, xcode_installed=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--bundle-id", default=DEFAULT_BUNDLE_ID,
                        help=f"the app's bundle identifier (default {DEFAULT_BUNDLE_ID}); "
                             "the extension becomes <id>.Extension")
    parser.add_argument("--tree", default=str(DEFAULT_TREE),
                        help="the extension directory to convert (default extension-safari/)")
    parser.add_argument("--out", default=str(DEFAULT_OUT),
                        help="where the Xcode project and the build go (default dist/safari-app)")
    parser.add_argument("--app-name", default=DEFAULT_APP_NAME)
    parser.add_argument("--configuration", default="Debug", choices=["Debug", "Release"])
    parser.add_argument("--identity", default=None,
                        help="a code-signing identity; without it the build is ad hoc (CODE_SIGN_IDENTITY=-)")
    parser.add_argument("--no-build", action="store_true",
                        help="convert and patch the project, then stop before xcodebuild")
    parser.add_argument("--dry-run", action="store_true", help="print the commands, run nothing")
    args = parser.parse_args(argv)

    platform = sys.platform if platform is None else platform
    if platform != "darwin":
        print("build_safari.py builds a Safari app with Xcode, which exists only on macOS "
              f"(this is {platform}). Run it on the Mac; build_xpi.py makes the zip "
              "of the tree on any platform.", file=sys.stderr)
        return 2

    environ = dict(os.environ if environ is None else environ)
    run = subprocess.run if run is None else run
    try:
        bundle_id = validate_bundle_id(args.bundle_id)
        tree = Path(args.tree).resolve()
        out = Path(args.out).resolve()
        if not (tree / "manifest.json").is_file():
            raise BuildError(f"{tree} has no manifest.json: not an extension directory")

        # xcode-select and Xcode's own presence decide DEVELOPER_DIR.
        selected = None
        if not args.dry_run:
            probe = run(["xcode-select", "-p"], env=environ, check=False, text=True,
                        capture_output=True)
            selected = probe.stdout if probe.returncode == 0 else None
        installed = (os.path.isdir(XCODE_DEVELOPER_DIR) if xcode_installed is None
                     else xcode_installed)
        env = build_environment(environ, choose_developer_dir(environ.get("DEVELOPER_DIR"),
                                                              selected, installed))
        if env.get("DEVELOPER_DIR") != environ.get("DEVELOPER_DIR"):
            print(f"DEVELOPER_DIR={env['DEVELOPER_DIR']} (xcode-select points at the command line tools)")

        convert = converter_command(tree, out, args.app_name, bundle_id)
        derived = out / "DerivedData"
        project_guess = out / args.app_name / f"{args.app_name}.xcodeproj"
        build = xcodebuild_command(project_guess, args.app_name, args.configuration, derived,
                                   args.identity)
        if args.dry_run:
            for command in (convert, build):
                print("$ " + " ".join(command))
            print(f"(then the app target's PRODUCT_BUNDLE_IDENTIFIER is set to {bundle_id})")
            return 0

        out.mkdir(parents=True, exist_ok=True)
        _run(run, convert, env)
        project = find_project(out, args.app_name)
        project_file = find_project_file(project)
        text = project_file.read_text(encoding="utf-8")
        patched, changed = patch_bundle_identifier(text, bundle_id, args.app_name)
        if changed:
            project_file.write_text(patched, encoding="utf-8", newline="")
        print(f"app target bundle identifier: {bundle_id} "
              f"({'patched ' + str(changed) + ' setting(s)' if changed else 'already right'})")
        if args.no_build:
            print(f"project: {project}")
            return 0

        build = xcodebuild_command(project, args.app_name, args.configuration, derived, args.identity)
        _run(run, build, env)
        app = app_path(derived, args.configuration, args.app_name)
        if not app.is_dir():
            raise BuildError(f"xcodebuild reported success but {app} is not there")
        print(f"app: {app}")
        print("signing: " + ("identity " + args.identity if args.identity else "ad hoc (CODE_SIGN_IDENTITY=-)"))
        listed = _run(run, pluginkit_command(), env, capture=True)
        lines = registration_lines(listed.stdout or "", bundle_id) if listed.returncode == 0 else []
        if lines:
            print("pluginkit registration:")
            for line in lines:
                print("  " + line)
        else:
            print("pluginkit has not listed it yet; open the app once, then check with:\n  "
                  + " ".join(pluginkit_command()) + f" | grep {bundle_id}")
        return 0
    except BuildError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

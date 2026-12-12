#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""
Sync the parity shared files between the extension trees (design.md D2; the extension-common
evaluation, model C1).

Three trees, two sources:

  extension-gecko/    -> extension-chromium/   every [shared] file
  extension-gecko/    -> extension-safari/     every [shared] file
  extension-chromium/ -> extension-safari/     the [chromium_safari] rows with mode "identical"
                                               (content-main.js: only those two trees have it)

The parity.toml registry IS the machine-readable manifest of exactly which files must be
byte-identical, so this is a thin loop over it. The shared set is expanded with the SAME logic
invariant C uses (parity_lib.expand_shared), so the copy and the check can never disagree with
the validator.

Usage (from the repo root, or anywhere; paths are cwd-independent):
    uv run --script tests/parity/sync_common.py            # copy to chromium and safari
    uv run --script tests/parity/sync_common.py --check    # report drift, no copy

--check exits nonzero (listing the drifted files and which tree each is out of sync in) if any
shared file differs or is missing; it copies nothing. It honors BROWSERPLUG_PARITY_TREE_ROOT
exactly as parity_lib does (via tree_dir), so it can be pointed at scratch copies of the trees.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # so `import parity_lib` works from any cwd
import parity_lib as P


def _pairs() -> list[tuple[str, str, Path, str, Path]]:
    """[(relpath, source tree, source path, target tree, target path)], gecko pairs first."""
    reg = P.load_registry()
    roots = P.tree_dirs(reg)
    shared = P.expand_shared(reg, roots["gecko"])  # gecko is the source of truth
    pairs = []
    for target in ("chromium", "safari"):
        pairs += [(rel, "gecko", roots["gecko"] / rel, target, roots[target] / rel)
                  for rel in sorted(shared)]
    pairs += [(rel, "chromium", roots["chromium"] / rel, "safari", roots["safari"] / rel)
              for rel in sorted(P.chromium_safari_files(reg, "identical"))]
    return pairs


def check() -> int:
    drifted = []
    pairs = _pairs()
    for rel, src_tree, src, dst_tree, dst in pairs:
        if not src.is_file():
            drifted.append(f"{rel}: missing in extension-{src_tree}/ (source of the {dst_tree} copy)")
        elif not dst.is_file():
            drifted.append(f"{rel}: missing in extension-{dst_tree}/")
        elif P.sha256_file(src) != P.sha256_file(dst):
            drifted.append(f"{rel}: sha256 differs ({src_tree} -> {dst_tree})")
    if drifted:
        print(f"DRIFT: {len(drifted)} shared file(s) out of sync:")
        for line in drifted:
            print(f"  {line}")
        print("Re-sync with:  uv run --script tests/parity/sync_common.py")
        return 1
    print(f"OK: all {len(pairs)} shared file pairs are byte-identical "
          f"(gecko == chromium, gecko == safari, chromium == safari for content-main.js).")
    return 0


def sync() -> int:
    copied = 0
    for rel, src_tree, src, dst_tree, dst in _pairs():
        if not src.is_file():
            print(f"SKIP {rel}: missing in extension-{src_tree}/ (source)")
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        print(f"copied {rel} ({src_tree} -> {dst_tree})")
        copied += 1
    print(f"Done: copied {copied} shared file(s) (gecko -> chromium and safari, "
          f"chromium -> safari for [chromium_safari]).")
    return 0


def main(argv: list[str]) -> int:
    if argv and argv[0] in ("--check", "-c"):
        return check()
    if argv:
        print(f"unknown argument: {argv[0]!r} (use --check, or no args to copy)")
        return 2
    return sync()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

#!/usr/bin/env python3
"""Refresh the local IobeamAdmin database using the web backend's sync routine."""

from __future__ import annotations

import re
import shutil
import subprocess
import sys
from pathlib import Path


def find_node() -> str | None:
    node = shutil.which("node")
    if node:
        return node
    versions_dir = Path.home() / ".nvm" / "versions" / "node"
    candidates = list(versions_dir.glob("*/bin/node"))
    candidates.sort(key=lambda path: tuple(int(part) for part in re.findall(r"\d+", path.parent.parent.name)))
    return str(candidates[-1]) if candidates else None


def main() -> int:
    development_root = Path(__file__).resolve().parent.parent
    backend_root = development_root / "ionbeam-web" / "backend"
    sync_cli = backend_root / "dist" / "scripts" / "syncAdminDatabase.js"
    node = find_node()

    if not node:
        print("node was not found on PATH", file=sys.stderr)
        return 127
    if not sync_cli.is_file():
        print(f"compiled sync command not found: {sync_cli}; build the ionbeam-web backend first", file=sys.stderr)
        return 2

    result = subprocess.run([node, str(sync_cli)], cwd=backend_root, check=False)
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())

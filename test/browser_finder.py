"""Locate an already installed full Chromium executable for real-browser verifiers.

The verification host keeps Playwright's Chromium under %LOCALAPPDATA%\\ms-playwright (commonly chromium-1243 on
Windows). When Python Playwright's pinned revision is not installed, callers pass this explicit executable path so
the verifier can still run against the documented installed browser.
"""

import os
from pathlib import Path


def find_chromium_executable(explicit=None, search_roots=None):
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    roots = list(search_roots or [])
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data:
        roots.append(Path(local_app_data) / "ms-playwright")
    candidates = []
    for root in roots:
        root = Path(root)
        if not root.exists():
            continue
        patterns = (
            "chromium-*/chrome-win64/chrome.exe",
            "chromium-*/chrome-win/chrome.exe",
            "chromium-*/chrome-linux/chrome",
            "chromium-*/chrome-linux64/chrome",
            "chromium-*/chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        )
        for pattern in patterns:
            candidates.extend(root.glob(pattern))
    if not candidates:
        return None
    candidates.sort(key=lambda path: (path.stat().st_mtime, str(path)))
    return str(candidates[-1])

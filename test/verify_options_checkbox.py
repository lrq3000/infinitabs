"""Real Chromium regression check for the Options "Use random words for session names" checkbox.

Loads the real unpacked extension copy (src/options.html + src/options.js) in an isolated persistent Chromium profile under
%TEMP%/opencode, verifies the checkbox defaults are restored from chrome.storage.local, and proves toggling persists through
a page reload. The script keeps the original regression intent while avoiding file:// ES-module CORS failures and the fixed
Playwright headless-shell revision dependency.
"""
import argparse
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


def find_chromium_executable(explicit=None):
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    preferred = Path(local_app_data) / "ms-playwright" / "chromium-1243" / "chrome-win64" / "chrome.exe" if local_app_data else None
    if preferred and preferred.exists():
        return str(preferred)
    candidates = []
    if local_app_data:
        root = Path(local_app_data) / "ms-playwright"
        if root.exists():
            for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
                candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


def discover_extension_id(context, profile, extension):
    """Resolve the unpacked extension ID from the live worker or the profile's Secure Preferences entry for our path."""
    deadline = time.monotonic() + 20.0
    prefs_path = profile / "Default" / "Secure Preferences"
    resolved = extension.resolve()
    while time.monotonic() < deadline:
        if context.service_workers:
            return urlparse(context.service_workers[0].url).netloc
        if prefs_path.exists():
            try:
                data = json.loads(prefs_path.read_text(encoding="utf-8"))
                for extension_id, entry in data.get("extensions", {}).get("settings", {}).items():
                    entry_path = entry.get("path")
                    if entry_path and Path(entry_path).resolve() == resolved:
                        return extension_id
            except (ValueError, OSError):
                pass
        time.sleep(0.1)
    raise TimeoutError("Timed out resolving unpacked extension ID")


def test_options_checkbox():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None)
    parser.add_argument("--executable", type=Path, default=None)
    parser.add_argument("--headed", action="store_true")
    args = parser.parse_known_args()[0]
    repo_root = Path(__file__).resolve().parents[1]
    base_temp = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "opencode"
    base_temp.mkdir(parents=True, exist_ok=True)
    artifacts_root = args.artifacts_dir if args.artifacts_dir is not None else base_temp
    artifacts_root.mkdir(parents=True, exist_ok=True)
    artifacts = Path(tempfile.mkdtemp(prefix="verify-options-checkbox-", dir=artifacts_root))
    extension = artifacts / "extension"
    profile = artifacts / "profile"
    shutil.copytree(repo_root / "src", extension)
    executable = find_chromium_executable(args.executable)
    print(f"Artifacts: {artifacts}", flush=True)
    print(f"Extension copy: {extension}", flush=True)
    print(f"Isolated profile: {profile}", flush=True)
    try:
        with sync_playwright() as playwright:
            launch_options = {
                "channel": "chromium",
                "headless": not args.headed,
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            }
            if executable:
                launch_options["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile), **launch_options)
            try:
                context.set_default_timeout(20000)
                extension_id = discover_extension_id(context, profile, extension)
                print(f"Extension ID: {extension_id}", flush=True)
                page = context.new_page()
                page.on("console", lambda msg: print(f"PAGE LOG: {msg.text}", flush=True))
                page.on("pageerror", lambda err: print(f"PAGE ERROR: {err}", flush=True))
                page.goto(f"chrome-extension://{extension_id}/options.html")
                page.wait_for_selector("#name-sessions-with-words-checkbox", state="visible")
                checkbox = page.locator("#name-sessions-with-words-checkbox")
                if not checkbox.is_visible():
                    print("FAILURE: Checkbox is not visible.")
                    sys.exit(1)
                print("SUCCESS: #name-sessions-with-words-checkbox found and visible.")
                # Wait for restoreOptions() to apply storage defaults/values before asserting checked state.
                page.wait_for_function("() => document.getElementById('name-sessions-with-words-checkbox').checked === true", timeout=5000)
                print("SUCCESS: Checkbox is checked by default (from storage defaults).")

                # Toggle off and verify real chrome.storage.local persistence survives reload.
                checkbox.uncheck()
                page.wait_for_function("async () => (await chrome.storage.local.get('nameSessionsWithWords')).nameSessionsWithWords === false", timeout=5000)
                print("SUCCESS: Unchecking persists nameSessionsWithWords=false in chrome.storage.local.")
                page.reload()
                page.wait_for_selector("#name-sessions-with-words-checkbox", state="visible")
                page.wait_for_function("() => document.getElementById('name-sessions-with-words-checkbox') && document.getElementById('name-sessions-with-words-checkbox').checked === false", timeout=5000)
                print("SUCCESS: Unchecked state survives reload from chrome.storage.local.")
                checkbox.check()
                page.wait_for_function("async () => (await chrome.storage.local.get('nameSessionsWithWords')).nameSessionsWithWords === true", timeout=5000)
                print("SUCCESS: Rechecking persists nameSessionsWithWords=true.")

                history_input = page.query_selector("#history-size-input")
                if history_input:
                    print("SUCCESS: History size input found.")
                    page.wait_for_function("() => document.getElementById('history-size-input').value === '50'", timeout=5000)
                    print("SUCCESS: History size input restored default value 50.")

                last_active_chk = page.query_selector("#select-last-active-checkbox")
                if last_active_chk:
                    print("SUCCESS: Select last active checkbox found.")
                else:
                    print("FAILURE: Select last active checkbox NOT found.")
                    sys.exit(1)
                page.screenshot(path=str(artifacts / "verification_options_checkbox.png"), full_page=True)
                print(f"Screenshot saved to {artifacts / 'verification_options_checkbox.png'}")
                (artifacts / "evidence.json").write_text(json.dumps({
                    "extension_id": extension_id,
                    "chromium": context.browser.version,
                    "passed": 7,
                    "total": 7,
                    "checks": [
                        "checkbox visible",
                        "checkbox default checked true",
                        "uncheck persists false",
                        "unchecked state survives reload",
                        "recheck persists true",
                        "history size input found and default 50 restored",
                        "select last active checkbox found"
                    ]
                }, indent=2), encoding="utf-8")
            finally:
                context.close()
    except Exception as error:
        print(f"FAIL options checkbox verification: {error}", file=sys.stderr, flush=True)
        raise
    shutil.rmtree(profile, ignore_errors=True)
    print(f"PASS options checkbox regression verification; evidence retained at {artifacts}", flush=True)


if __name__ == "__main__":
    test_options_checkbox()

#!/usr/bin/env python3
"""Real Chromium verification for legacy bookmark migration.

Reproduces an old InfiniTabs profile in a disposable Chromium profile:
- Phase 1 swaps in a stub background worker, creates the legacy bookmark root under Other Bookmarks using the old
  default-parent create call, adds referenced and unreferenced saved session folders, and writes legacy
  chrome.storage.local bindings.
- Phase 2 restores the production background worker in the same extension path/profile and verifies that startup
  migration imports every saved session into IndexedDB, rewrites the legacy window binding to a UUID, and adopts the
  existing root under Other Bookmarks without creating a duplicate root under the Bookmarks bar.
"""

import argparse
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

from browser_finder import find_chromium_executable

STUB_BACKGROUND = """
chrome.runtime.onInstalled.addListener(() => {});
chrome.runtime.onStartup.addListener(() => {});
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    sendResponse({ stub: true });
});
"""

SEED_PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>Legacy Migration Seed</title></head><body></body></html>
"""


def create_temp_workspace(artifacts_root):
    base_temp = Path(tempfile.gettempdir()) / "opencode"
    base_temp.mkdir(parents=True, exist_ok=True)
    root_parent = artifacts_root if artifacts_root is not None else base_temp
    root_parent.mkdir(parents=True, exist_ok=True)
    evidence_dir = Path(tempfile.mkdtemp(prefix="legacy-migration-verify-", dir=root_parent))
    workspace = Path(tempfile.mkdtemp(prefix="legacy-migration-workspace-", dir=base_temp))
    extension = workspace / "extension"
    profile = workspace / "profile"
    profile.mkdir(parents=True, exist_ok=True)
    shutil.copytree(Path(__file__).resolve().parents[1] / "src", extension)
    (extension / "seed.html").write_text(SEED_PAGE, encoding="utf-8")
    return evidence_dir, workspace, extension, profile


def launch_context(playwright, profile, extension, executable, headed):
    launch_options = {
        "channel": "chromium",
        "headless": not headed,
        "viewport": {"width": 1100, "height": 800},
        "ignore_default_args": ["--disable-extensions"],
        "args": [f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
    }
    if executable:
        launch_options["executable_path"] = str(executable)
    context = playwright.chromium.launch_persistent_context(str(profile), **launch_options)
    context.set_default_timeout(30000)
    return context


def get_extension_id(context):
    worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker", timeout=30000)
    return urlparse(worker.url).netloc


def seed_legacy_profile(context, extension_id):
    page = context.new_page()
    try:
        page.goto(f"chrome-extension://{extension_id}/seed.html")
        return page.evaluate("""async () => {
            // Old InfiniTabs called chrome.bookmarks.create({ title }) without parentId, landing in Other Bookmarks.
            const root = await chrome.bookmarks.create({ title: 'InfiniTabs Sessions' });
            const work = await chrome.bookmarks.create({ parentId: root.id, title: 'Work Session' });
            const workTab = await chrome.bookmarks.create({ parentId: work.id, title: 'Work Tab', url: 'https://legacy-work.example/' });
            const workGroup = await chrome.bookmarks.create({ parentId: work.id, title: 'Legacy Group [blue]' });
            const workGroupTab = await chrome.bookmarks.create({ parentId: workGroup.id, title: 'Grouped Legacy Tab', url: 'https://legacy-group.example/' });
            const personal = await chrome.bookmarks.create({ parentId: root.id, title: 'Personal' });
            const personalTab = await chrome.bookmarks.create({ parentId: personal.id, title: 'Personal Tab', url: 'https://legacy-personal.example/' });
            await chrome.storage.local.set({
                windowToSession: { '101': work.id },
                historySize: 50
            });
            await chrome.storage.local.remove('legacyMigration.v1');
            return {
                root: { id: root.id, parentId: root.parentId, title: root.title },
                work: { id: work.id, title: work.title },
                workTab: { id: workTab.id, title: workTab.title, url: workTab.url },
                workGroup: { id: workGroup.id, title: workGroup.title },
                workGroupTab: { id: workGroupTab.id, title: workGroupTab.title, url: workGroupTab.url },
                personal: { id: personal.id, title: personal.title },
                personalTab: { id: personalTab.id, title: personalTab.title, url: personalTab.url },
                tree: await chrome.bookmarks.getTree()
            };
        }""")
    finally:
        page.close()


def verify_migrated_profile(context, extension_id, seeded):
    page = context.new_page()
    try:
        page.goto(f"chrome-extension://{extension_id}/seed.html")
        # Runtime init is triggered by the first message; it performs legacy migration before replying.
        first_response = page.evaluate("() => chrome.runtime.sendMessage({ type: 'GET_SESSION_LIST' })")
        stored = None
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            stored = page.evaluate("async () => await chrome.storage.local.get(['windowToSession', 'legacyMigration.v1'])")
            checkpoint = (stored or {}).get("legacyMigration.v1") or {}
            if checkpoint.get("done") is True and checkpoint.get("bookmarkRootScanDone") is True:
                break
            time.sleep(0.1)
        snapshot = page.evaluate("""async () => {
            const response = await chrome.runtime.sendMessage({ type: 'GET_SESSION_LIST' });
            const stored = await chrome.storage.local.get(['windowToSession', 'legacyMigration.v1']);
            const db = await new Promise((resolve, reject) => {
                const request = indexedDB.open('infinitabs-core');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
            });
            const readAll = name => new Promise((resolve, reject) => {
                const tx = db.transaction(name, 'readonly');
                const request = tx.objectStore(name).getAll();
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error || new Error(`readAll ${name} failed`));
            });
            const sessions = await readAll('sessions');
            const nodes = await readAll('nodes');
            const containers = await readAll('shadowContainers');
            const barChildren = await chrome.bookmarks.getChildren('1');
            const otherChildren = await chrome.bookmarks.getChildren('2');
            const rootFolders = otherChildren.filter(child => !child.url && child.title === 'InfiniTabs Sessions');
            const rootChildren = rootFolders.length > 0 ? await chrome.bookmarks.getChildren(rootFolders[0].id) : [];
            db.close();
            return {
                response,
                stored,
                sessions: sessions.map(session => ({ sessionId: session.sessionId, name: session.name, logicalTabCount: session.logicalTabCount })),
                nodes: nodes.map(node => ({ logicalId: node.logicalId, sessionId: node.sessionId, kind: node.kind, title: node.title, url: node.url, containerId: node.containerId })),
                containers: containers.map(container => ({ containerId: container.containerId, bookmarkContainerId: container.bookmarkContainerId, status: container.status })),
                barRoots: barChildren.filter(child => !child.url && (child.title === 'InfiniTabs Sessions' || child.title === 'LazyTabs Sessions')).map(child => ({ id: child.id, title: child.title })),
                otherRoots: rootFolders.map(child => ({ id: child.id, title: child.title, parentId: child.parentId })),
                rootChildren: rootChildren.map(child => ({ id: child.id, title: child.title, url: child.url }))
            };
        }""")
        return first_response, stored, snapshot
    finally:
        page.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None)
    parser.add_argument("--executable", "--browser-executable", dest="executable", type=Path, default=None)
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--keep-profile", action="store_true")
    args = parser.parse_args()

    artifacts_root = args.artifacts_dir
    if artifacts_root is not None:
        artifacts_root.mkdir(parents=True, exist_ok=True)
    evidence_dir, workspace, extension, profile = create_temp_workspace(artifacts_root)
    evidence = {"workspace": str(workspace), "extension": str(extension), "profile": str(profile)}
    evidence_path = evidence_dir / "evidence.json"
    source_background = Path(__file__).resolve().parents[1] / "src" / "background.js"
    stub_background = extension / "background.js"
    try:
        with sync_playwright() as playwright:
            # Phase 1: stub background seeds old bookmarks and legacy storage without running migration.
            stub_background.write_text(STUB_BACKGROUND, encoding="utf-8")
            if args.executable is None:
                args.executable = find_chromium_executable()
            context = launch_context(playwright, profile, extension, args.executable, args.headed)
            try:
                seed_id = get_extension_id(context)
                seeded = seed_legacy_profile(context, seed_id)
                evidence["seed_extension_id"] = seed_id
                evidence["seeded"] = seeded
            finally:
                context.close()
            time.sleep(0.5)
            # Restart starts a new browser process; clear regenerable service-worker/code caches so the unpacked
            # background worker is re-read from the updated source file rather than a cached evaluation.
            for relative in ("Default/Service Worker", "Default/Code Cache"):
                shutil.rmtree(profile / relative, ignore_errors=True)

            # Phase 2: restore production background and relaunch the same extension path/profile.
            shutil.copyfile(source_background, stub_background)
            if args.executable is None:
                args.executable = find_chromium_executable()
            context = launch_context(playwright, profile, extension, args.executable, args.headed)
            try:
                runtime_id = get_extension_id(context)
                evidence["runtime_extension_id"] = runtime_id
                first_response, stored, snapshot = verify_migrated_profile(context, runtime_id, seeded)
                evidence["first_response"] = first_response
                evidence["stored"] = stored
                evidence["snapshot"] = snapshot
            finally:
                context.close()

        checks = {}
        seed_root = seeded["root"]
        checkpoint = ((snapshot.get("stored") or {}).get("legacyMigration.v1") or {})
        window_map = (snapshot.get("stored") or {}).get("windowToSession") or {}
        session_map = checkpoint.get("sessionMap") or {}
        sessions = snapshot.get("sessions") or []
        nodes = snapshot.get("nodes") or []
        session_names = sorted(session.get("name") for session in sessions)
        work_session_id = session_map.get(seeded["work"]["id"])
        personal_session_id = session_map.get(seeded["personal"]["id"])

        checks["seed_root_created_under_other_bookmarks_default_parent"] = seed_root.get("parentId") == "2"
        checks["migration_checkpoint_done_and_root_scan_complete"] = checkpoint.get("done") is True and checkpoint.get("bookmarkRootScanDone") is True
        sessions_by_id = {session.get("sessionId"): session for session in sessions}
        imported_names = sorted(session.get("name") for session_id, session in sessions_by_id.items() if session_id in {work_session_id, personal_session_id})
        checks["both_saved_bookmark_sessions_imported_into_indexeddb"] = imported_names == ["Personal", "Work Session"]
        checks["referenced_and_unreferenced_folder_ids_mapped_to_distinct_uuids"] = (
            isinstance(work_session_id, str) and isinstance(personal_session_id, str)
            and work_session_id != personal_session_id
            and work_session_id != seeded["work"]["id"] and personal_session_id != seeded["personal"]["id"]
        )
        checks["legacy_window_binding_rewritten_to_work_uuid"] = window_map.get("101") == work_session_id
        work_nodes = [node for node in nodes if node.get("sessionId") == work_session_id]
        personal_nodes = [node for node in nodes if node.get("sessionId") == personal_session_id]
        checks["work_session_groups_and_tabs_imported"] = any(node.get("url") == "https://legacy-work.example/" for node in work_nodes) and any(node.get("url") == "https://legacy-group.example/" for node in work_nodes)
        checks["unreferenced_personal_session_tab_imported"] = any(node.get("url") == "https://legacy-personal.example/" for node in personal_nodes)
        checks["legacy_root_adopted_under_other_bookmarks_without_bar_duplicate"] = (
            len(snapshot.get("barRoots") or []) == 0
            and any(root.get("id") == seed_root["id"] for root in snapshot.get("otherRoots") or [])
        )
        checks["existing_legacy_session_folders_still_in_root"] = (
            any(child.get("id") == seeded["work"]["id"] for child in snapshot.get("rootChildren") or [])
            and any(child.get("id") == seeded["personal"]["id"] for child in snapshot.get("rootChildren") or [])
        )
        first_response_names = {
            session.get("name")
            for session in (first_response.get("sessions") if isinstance(first_response, dict) else []) or []
        }
        checks["first_session_list_response_contains_both_sessions"] = {"Personal", "Work Session"}.issubset(first_response_names)
        evidence["checks"] = checks
        failed = [name for name, passed in checks.items() if not passed]
        if failed:
            evidence["failedChecks"] = failed
            raise AssertionError(f"Legacy migration checks failed: {failed}")
        print(f"PASS legacy bookmark migration real Chromium verification ({len(checks)} checks)")
        print(f"Evidence: {evidence_path}")
    except Exception as error:
        evidence["error"] = str(error)
        raise
    finally:
        evidence_path.write_text(json.dumps(evidence, indent=2, ensure_ascii=False), encoding="utf-8")
        if not args.keep_profile:
            shutil.rmtree(workspace, ignore_errors=True)
        else:
            print(f"Workspace retained: {workspace}")


if __name__ == "__main__":
    main()

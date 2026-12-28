#!/usr/bin/env python3
"""Real Chromium verification for non-blocking legacy bookmark migration.

Reproduces an old InfiniTabs profile in a disposable Chromium profile:
- Phase 1 swaps in a stub background worker, creates the legacy bookmark root under Other Bookmarks using the old
  default-parent create call, adds referenced and unreferenced saved session folders, and writes legacy
  chrome.storage.local bindings plus a test-only migration pacing key (inactive when absent in production).
- Phase 2 restores the production background worker in the same extension path/profile and opens the real sidebar page.
  While migration is still in progress it proves sidebar/session state and live tab actions work, observes the sidebar
  checking/importing progress UI (theme-aware, determinate X of Y), confirms the open window keeps its independent fresh
  session, then closes the browser mid-import (after one folder completed) to exercise durable resume.
- Phase 3 relaunches the same profile with the production worker, observes completion, and verifies the imported
  sessions were added alongside the live window's fresh session with no duplicates, orphan nodes or lost window binding.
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

# Test-only deterministic pacing key consumed by BackgroundRuntime/LegacyMigrator; absent in production profiles.
TEST_MIGRATION_DELAY_KEY = "__infinitabsTestLegacyMigrationDelayMs"
TEST_MIGRATION_DELAY_MS = 3000
# Test-only startup barrier: BackgroundRuntime waits while this key exists so phase 2 can inject the open-window legacy
# binding before init reads preferences/storage, making the guarded-CAS collision check deterministic instead of racy.
TEST_STARTUP_GATE_KEY = "__infinitabsTestStartupGate"
TEST_STARTUP_GATE_VALUE = "phase2-injection"
TEST_STARTUP_GATE_PHASE4 = "phase4-reload"

LEGACY_WINDOW_MAP = {
    "101": "work-session-folder",
    "102": "personal-session-folder",
    "103": "work-session-folder",
}

SIDEBAR_OBSERVER = r"""
(() => {
    window.__legacyStatusHistory = [];
    const snapshot = () => {
        const root = document.getElementById('legacy-import-status');
        if (!root) return null;
        const text = document.getElementById('legacy-import-status-text');
        const detail = document.getElementById('legacy-import-status-detail');
        const progress = document.getElementById('legacy-import-status-progress');
        const retry = document.getElementById('legacy-import-status-retry');
        return {
            phase: root.dataset.phase || 'idle',
            hidden: Boolean(root.hidden),
            text: text ? text.textContent : '',
            detail: detail ? detail.textContent : '',
            detailHidden: detail ? Boolean(detail.hidden) : null,
            progressHidden: progress ? Boolean(progress.hidden) : null,
            indeterminate: progress ? progress.dataset.indeterminate === 'true' : false,
            progressValue: progress && progress.hasAttribute('value') ? Number(progress.getAttribute('value')) : null,
            progressMax: progress && progress.hasAttribute('max') ? Number(progress.getAttribute('max')) : null,
            completedFolders: root.dataset.completedFolders ?? null,
            totalFolders: root.dataset.totalFolders ?? null,
            migratedSessions: root.dataset.migratedSessions ?? null,
            retryHidden: retry ? Boolean(retry.hidden) : null,
            backgroundColor: getComputedStyle(root).backgroundColor,
            timestamp: performance.now()
        };
    };
    const record = () => {
        const snap = snapshot();
        if (!snap) return;
        const history = window.__legacyStatusHistory;
        const last = history[history.length - 1];
        const comparable = value => {
            if (!value) return null;
            const { timestamp, ...rest } = value;
            return rest;
        };
        if (!last || JSON.stringify(comparable(last)) !== JSON.stringify(comparable(snap))) {
            history.push(snap);
        }
    };
    const start = () => {
        record();
        const observer = new MutationObserver(record);
        observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        setInterval(record, 25);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
})();
"""


def wait_for(predicate, label, timeout=20.0, interval=0.05):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            last = predicate()
            if last:
                return last
        except Exception as error:  # page navigation/worker wake races: retry until deadline
            last = error
        time.sleep(interval)
    raise TimeoutError(f"Timed out waiting for {label}; last={last!r}")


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


def decoded_work_id(seeded):
    return seeded["work"]["id"]


def clear_worker_caches(profile):
    for relative in ("Default/Service Worker", "Default/Code Cache"):
        shutil.rmtree(profile / relative, ignore_errors=True)


def seed_legacy_profile(context, extension_id):
    page = context.new_page()
    try:
        page.goto(f"chrome-extension://{extension_id}/seed.html")
        return page.evaluate("""async ({ delayKey, delayMs, gateKey, gateValue }) => {
            // Old InfiniTabs called chrome.bookmarks.create({ title }) without parentId, landing in Other Bookmarks.
            const root = await chrome.bookmarks.create({ title: 'InfiniTabs Sessions' });
            const work = await chrome.bookmarks.create({ parentId: root.id, title: 'Work Session' });
            const workTab = await chrome.bookmarks.create({ parentId: work.id, title: 'Work Tab', url: 'https://legacy-work.example/' });
            const workGroup = await chrome.bookmarks.create({ parentId: work.id, title: 'Legacy Group [blue]' });
            const workGroupTab = await chrome.bookmarks.create({ parentId: workGroup.id, title: 'Grouped Legacy Tab', url: 'https://legacy-group.example/' });
            const personal = await chrome.bookmarks.create({ parentId: root.id, title: 'Personal' });
            const personalTab = await chrome.bookmarks.create({ parentId: personal.id, title: 'Personal Tab', url: 'https://legacy-personal.example/' });
            await chrome.storage.local.set({
                windowToSession: { '101': work.id, '102': personal.id, '103': work.id },
                historySize: 50,
                [delayKey]: delayMs,
                [gateKey]: gateValue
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
        }""", {
            "delayKey": TEST_MIGRATION_DELAY_KEY,
            "delayMs": TEST_MIGRATION_DELAY_MS,
            "gateKey": TEST_STARTUP_GATE_KEY,
            "gateValue": TEST_STARTUP_GATE_VALUE
        })
    finally:
        page.close()


def open_sidebar_with_observer(context, extension_id):
    page = context.new_page()
    page.add_init_script(SIDEBAR_OBSERVER)
    page.goto(f"chrome-extension://{extension_id}/sidebar.html")
    return page


def read_extension_db_state(page):
    return page.evaluate("""async () => {
        const openDb = () => new Promise((resolve, reject) => {
            const request = indexedDB.open('infinitabs-core');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
        });
        const db = await openDb();
        const readAll = name => new Promise((resolve, reject) => {
            const tx = db.transaction(name, 'readonly');
            const request = tx.objectStore(name).getAll();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error(`readAll ${name} failed`));
        });
        const sessions = await readAll('sessions');
        const nodes = await readAll('nodes');
        const containers = await readAll('shadowContainers');
        const links = await readAll('shadowLinks');
        db.close();
        const stored = await chrome.storage.local.get(['windowToSession', 'legacyMigration.v1', 'legacyMigration.v1.pendingImport']);
        return {
            stored,
            sessions: sessions.map(session => ({ sessionId: session.sessionId, name: session.name, logicalTabCount: session.logicalTabCount, rootItemCount: session.rootItemCount })),
            nodes: nodes.map(node => ({ logicalId: node.logicalId, sessionId: node.sessionId, kind: node.kind, title: node.title, url: node.url, containerId: node.containerId })),
            containers: containers.map(container => ({ containerId: container.containerId, bookmarkContainerId: container.bookmarkContainerId, status: container.status })),
            links: links.map(link => ({ bookmarkId: link.bookmarkId, logicalId: link.logicalId, kind: link.kind }))
        };
    }""")


def get_status(page):
    return page.evaluate("async () => await chrome.runtime.sendMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })")


def phase_two_sidebar_and_live_usage(context, extension_id, seeded):
    # Exercise the guarded storage compare-and-set in a real profile: bind a currently open window's stored legacy
    # reference to the Work folder id before background init reads storage. The test-only startup gate seeded in
    # phase 1 holds background initialization before its preference read until this injection is written, so the
    # CAS collision key is guaranteed to be part of prepare()'s captured legacy entries instead of racing startup.
    worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker", timeout=30000)
    injected = worker.evaluate("""async ({ workFolderId, gateKey, gateValue }) => {
        const gateBefore = await chrome.storage.local.get(gateKey);
        const startupGateHeld = Boolean(gateBefore && gateBefore[gateKey] === gateValue);
        const windows = await chrome.windows.getAll();
        const target = windows.find(win => win.type === 'normal') || windows[0];
        const stored = await chrome.storage.local.get('windowToSession');
        const map = { ...(stored.windowToSession || {}) };
        map[String(target.id)] = workFolderId;
        await chrome.storage.local.set({ windowToSession: map });
        const gateAfterWrite = await chrome.storage.local.get(gateKey);
        const gateHeldThroughInjection = Boolean(gateAfterWrite && gateAfterWrite[gateKey] === gateValue);
        await chrome.storage.local.remove(gateKey);
        const gateAfterRelease = await chrome.storage.local.get(gateKey);
        return {
            windowId: target.id,
            windowToSession: map,
            startupGateHeld,
            gateHeldThroughInjection,
            startupGateCleared: !(gateKey in gateAfterRelease)
        };
    }""", {
        "workFolderId": decoded_work_id(seeded),
        "gateKey": TEST_STARTUP_GATE_KEY,
        "gateValue": TEST_STARTUP_GATE_VALUE
    })
    page = open_sidebar_with_observer(context, extension_id)
    evidence = {"injectedLegacyWindow": injected}
    # Wait until the sidebar has observed the determinate importing phase (it may pass through checking first).
    wait_for(
        lambda: any(entry.get("phase") == "importing" for entry in page.evaluate("() => window.__legacyStatusHistory || []")),
        "sidebar to observe importing status",
        timeout=20,
    )
    wait_for(
        lambda: page.evaluate("""() => {
            const selector = document.getElementById('session-selector');
            const newButton = document.getElementById('new-session-btn');
            return Boolean(selector && selector.value && newButton && !newButton.disabled);
        }"""),
        "sidebar session selector and enabled new-session button",
        timeout=15,
    )
    window_id = page.evaluate("async () => (await chrome.windows.getCurrent()).id")
    meta_before = page.evaluate("async (windowId) => await chrome.runtime.sendMessage({ type: 'GET_SESSION_META', windowId })", window_id)
    fresh_session_id = meta_before["sessionId"]
    evidence["windowId"] = window_id
    evidence["freshSessionBefore"] = meta_before
    evidence["sessionIdBefore"] = fresh_session_id

    status_payload = get_status(page)["status"]
    evidence["statusDuringImport"] = status_payload
    dom_state = page.evaluate("""() => {
        const root = document.getElementById('legacy-import-status');
        const tabs = document.getElementById('tabs-container');
        const progress = document.getElementById('legacy-import-status-progress');
        const selector = document.getElementById('session-selector');
        const rootRect = root.getBoundingClientRect();
        const tabsRect = tabs.getBoundingClientRect();
        return {
            phase: root.dataset.phase,
            hidden: root.hidden,
            text: document.getElementById('legacy-import-status-text').textContent,
            statusAboveTabs: rootRect.bottom <= tabsRect.top + 1,
            statusRect: { top: rootRect.top, bottom: rootRect.bottom, height: rootRect.height },
            tabsRect: { top: tabsRect.top, bottom: tabsRect.bottom },
            progressHidden: progress.hidden,
            indeterminate: progress.dataset.indeterminate === 'true',
            progressValue: progress.hasAttribute('value') ? Number(progress.getAttribute('value')) : null,
            progressMax: progress.hasAttribute('max') ? Number(progress.getAttribute('max')) : null,
            backgroundColor: getComputedStyle(root).backgroundColor,
            selectorValue: selector.value,
            selectorOptions: [...selector.options].map(option => ({ value: option.value, text: option.textContent })),
            newSessionDisabled: document.getElementById('new-session-btn').disabled,
            addNewTabVisible: document.getElementById('add-new-tab-btn').getBoundingClientRect().width > 0
        };
    }""")
    evidence["statusDomDuringImport"] = dom_state

    # Theme-aware check: toggling dark mode changes the status surface color while staying visible and non-blocking.
    page.evaluate("() => document.getElementById('theme-toggle-btn').click()")
    page.wait_for_function("() => document.body.classList.contains('dark-mode')")
    dark_background = page.evaluate("() => getComputedStyle(document.getElementById('legacy-import-status')).backgroundColor")
    page.evaluate("() => document.getElementById('theme-toggle-btn').click()")
    page.wait_for_function("() => !document.body.classList.contains('dark-mode')")
    evidence["statusDarkBackground"] = dark_background
    evidence["themeToggleChangedStatusColor"] = dark_background != dom_state["backgroundColor"]

    # Live tab action through the real sidebar button while migration is still running.
    tabs_before = page.evaluate("async (windowId) => (await chrome.tabs.query({ windowId })).map(tab => tab.id)", window_id)
    page.evaluate("() => document.getElementById('add-new-tab-btn').click()")
    live_tab_state = wait_for(
        lambda: page.evaluate("""async ({ windowId, beforeIds, freshId }) => {
            const tabs = await chrome.tabs.query({ windowId });
            const added = tabs.find(tab => !beforeIds.includes(tab.id));
            if (!added) return null;
            const response = await chrome.runtime.sendMessage({ type: 'GET_CONTAINER_PAGE', sessionId: freshId, containerId: freshId, limit: 50 });
            const items = (response && response.items) || [];
            const linked = items.find(item => Array.isArray(item.liveTabIds) && item.liveTabIds.includes(added.id));
            if (!linked) return null;
            return {
                addedTabId: added.id,
                addedUrl: added.url,
                linkedLogicalId: linked.logicalId,
                linkedUrl: linked.url,
                freshSessionId: freshId
            };
        }""", {"windowId": window_id, "beforeIds": tabs_before, "freshId": fresh_session_id}),
        "new native tab to map into the live window's fresh session during import",
        timeout=10,
    )
    if not live_tab_state:
        raise AssertionError("live tab action did not map during import")
    evidence["liveTabAction"] = live_tab_state

    # Session action through the runtime while migration is still running; sidebar session list must refresh.
    rename_response = page.evaluate("""async ({ sessionId }) => await chrome.runtime.sendMessage({
        type: 'RENAME_SESSION', sessionId, name: 'Live During Import'
    })""", {"sessionId": fresh_session_id})
    evidence["renameDuringImport"] = rename_response
    wait_for(
        lambda: page.evaluate("""() => [...document.getElementById('session-selector').options].some(option => option.textContent === 'Live During Import')"""),
        "sidebar session list to show renamed live session during import",
        timeout=10,
    )
    selector_after_rename = page.evaluate("""() => {
        const selector = document.getElementById('session-selector');
        return { value: selector.value, options: [...selector.options].map(option => ({ value: option.value, text: option.textContent })) };
    }""")
    evidence["selectorAfterRename"] = selector_after_rename

    # Wait until exactly one folder has completed (during the deterministic post-folder pause), then close the browser mid-import.
    completed_one = wait_for(
        lambda: (lambda response: response.get("status") if response and response.get("status", {}).get("phase") == "importing" and response["status"].get("completedFolders") == 1 else None)(get_status(page)),
        "status importing with exactly one completed folder before browser close",
        timeout=20,
        interval=0.04,
    )
    evidence["statusAtInterruption"] = completed_one
    history_before_close = page.evaluate("() => window.__legacyStatusHistory || []")
    state_before_close = read_extension_db_state(page)
    evidence["historyBeforeClose"] = history_before_close
    evidence["stateBeforeClose"] = state_before_close
    # The interrupted tab may be a newly opened tab; sidebar page still holds the real extension context for state.
    return page, evidence


def close_context(context):
    try:
        context.close()
    except Exception:
        pass


def phase_three_resume(context, extension_id, seeded, phase_two_evidence):
    page = open_sidebar_with_observer(context, extension_id)
    evidence = {}
    wait_for(
        lambda: (lambda response: response.get("status", {}).get("phase") == "done" if response else False)(get_status(page)),
        "resumed migration completion status",
        timeout=25,
    )
    history_after = page.evaluate("() => window.__legacyStatusHistory || []")
    wait_for(
        lambda: page.evaluate("""() => {
            const selector = document.getElementById('session-selector');
            return Boolean(selector && selector.value);
        }"""),
        "sidebar session selector after migration completion",
        timeout=10,
    )
    window_id = page.evaluate("async () => (await chrome.windows.getCurrent()).id")
    meta_final = page.evaluate("async (windowId) => await chrome.runtime.sendMessage({ type: 'GET_SESSION_META', windowId })", window_id)
    sessions_final = page.evaluate("async () => await chrome.runtime.sendMessage({ type: 'GET_SESSIONS_LIST' })")
    dom_final = page.evaluate("""() => {
        const selector = document.getElementById('session-selector');
        const root = document.getElementById('legacy-import-status');
        const progress = document.getElementById('legacy-import-status-progress');
        const rows = document.querySelectorAll('.tab-item');
        return {
            selectorValue: selector.value,
            selectorOptions: [...selector.options].map(option => ({ value: option.value, text: option.textContent })),
            statusPhase: root.dataset.phase,
            statusText: document.getElementById('legacy-import-status-text').textContent,
            statusHidden: root.hidden,
            progressHidden: progress.hidden,
            progressIndeterminate: progress.dataset.indeterminate === 'true',
            progressValue: progress.hasAttribute('value') ? Number(progress.getAttribute('value')) : null,
            progressMax: progress.hasAttribute('max') ? Number(progress.getAttribute('max')) : null,
            renderedRowCount: rows.length
        };
    }""")
    checkpoint = (get_status(page) or {})
    db_state = read_extension_db_state(page)
    bookmark_state = page.evaluate("""async () => {
        const barChildren = await chrome.bookmarks.getChildren('1');
        const otherChildren = await chrome.bookmarks.getChildren('2');
        const rootFolders = otherChildren.filter(child => !child.url && child.title === 'InfiniTabs Sessions');
        const rootChildren = rootFolders.length > 0 ? await chrome.bookmarks.getChildren(rootFolders[0].id) : [];
        return {
            barRoots: barChildren.filter(child => !child.url && (child.title === 'InfiniTabs Sessions' || child.title === 'LazyTabs Sessions')).map(child => ({ id: child.id, title: child.title })),
            otherRoots: rootFolders.map(child => ({ id: child.id, title: child.title, parentId: child.parentId })),
            rootChildren: rootChildren.map(child => ({ id: child.id, title: child.title, url: child.url }))
        };
    }""")
    evidence.update({
        "windowId": window_id,
        "freshSession": meta_final,
        "sessionsResponse": sessions_final,
        "dom": dom_final,
        "history": history_after,
        "finalStatus": checkpoint.get("status"),
        "dbState": db_state,
        "bookmarkState": bookmark_state
    })
    return evidence


def seed_phase_four_reload_state(context, seeded):
    worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker", timeout=30000)
    return worker.evaluate("""async ({ workFolderId, personalFolderId, delayKey, gateKey, gateValue }) => {
        const lastKnownWorkspace = {
            id: 'legacy-reload-workspace',
            timestamp: Date.now(),
            sessions: [
                { sessionId: workFolderId, windowId: 101 },
                { sessionId: personalFolderId, windowId: 102 }
            ],
            windowCount: 2,
            sessionCount: 2,
            isTrivial: false
        };
        await chrome.storage.local.remove(delayKey);
        await chrome.storage.session.remove('infinitabs.workspaceReady');
        await chrome.storage.local.set({
            reloadOnRestart: true,
            lastKnownWorkspace,
            [gateKey]: gateValue
        });
        return { reloadOnRestart: true, lastKnownWorkspace, startupGateSeeded: true };
    }""", {
        "workFolderId": str(seeded["work"]["id"]),
        "personalFolderId": str(seeded["personal"]["id"]),
        "delayKey": TEST_MIGRATION_DELAY_KEY,
        "gateKey": TEST_STARTUP_GATE_KEY,
        "gateValue": TEST_STARTUP_GATE_PHASE4
    })


def phase_four_reload_legacy_workspace(context, extension_id, seeded, phase_three_evidence):
    """Reload with reloadOnRestart and a lastKnownWorkspace containing raw legacy folder IDs.

    The startup gate holds init before it reads storage until the extension page records initial windows and starts an
    init-triggering status message; releasing the gate must not reject init with SESSION_NOT_FOUND, must translate the
    workspace through background migration and then run the deferred restore to two UUID-bound windows.
    """
    worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker", timeout=30000)
    page = context.pages[0] if context.pages else context.new_page()
    page.goto(f"chrome-extension://{extension_id}/seed.html")
    initial = page.evaluate("""async ({ gateKey, gateValue }) => {
        const windows = await chrome.windows.getAll();
        const stored = await chrome.storage.local.get(['reloadOnRestart', 'lastKnownWorkspace', gateKey]);
        const sessionStored = await chrome.storage.session.get(null);
        return {
            windowIds: windows.map(win => win.id),
            stored,
            sessionStored,
            startupGateHeld: stored[gateKey] === gateValue
        };
    }""", {"gateKey": TEST_STARTUP_GATE_KEY, "gateValue": TEST_STARTUP_GATE_PHASE4})
    record_initial = page.evaluate("""() => {
        window.__phase4InitResponse = null;
        window.__phase4InitError = null;
        chrome.runtime.sendMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })
            .then(response => {
                window.__phase4InitResponse = response;
                chrome.storage.session.set({ __phase4InitResponse: response }).catch(() => {});
            })
            .catch(error => {
                window.__phase4InitError = String(error);
                chrome.storage.session.set({ __phase4InitError: String(error) }).catch(() => {});
            });
        return true;
    }""")
    # The message listener awaits runtime init, which is blocked on the startup gate key. Give the worker wake/message
    # delivery time to reach that wait and record that the request is still unanswered while the gate is demonstrably
    # present; this complements the deterministic Node startup-gate blocking test.
    page.wait_for_timeout(200)
    pending_while_gate_held = page.evaluate("""async ({ gateKey, gateValue }) => {
        const stored = await chrome.storage.local.get([gateKey]);
        return {
            startupGateStillHeld: stored[gateKey] === gateValue,
            initResponse: window.__phase4InitResponse,
            initError: window.__phase4InitError
        };
    }""", {"gateKey": TEST_STARTUP_GATE_KEY, "gateValue": TEST_STARTUP_GATE_PHASE4})
    released = worker.evaluate("""async ({ gateKey }) => {
        await chrome.storage.local.remove(gateKey);
        const after = await chrome.storage.local.get(gateKey);
        return !(gateKey in after);
    }""", {"gateKey": TEST_STARTUP_GATE_KEY})

    def read_final_state():
        return worker.evaluate("""async () => {
            const [windows, stored, sessionStored] = await Promise.all([
                chrome.windows.getAll(),
                chrome.storage.local.get(['windowToSession', 'lastKnownWorkspace', 'reloadOnRestart', 'legacyMigration.v1', 'legacyMigration.v1.pendingImport']),
                chrome.storage.session.get(['__phase4InitResponse', '__phase4InitError'])
            ]);
            const openDb = () => new Promise((resolve, reject) => {
                const request = indexedDB.open('infinitabs-core');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error || new Error('indexedDB open failed'));
            });
            const db = await openDb();
            const sessions = await new Promise((resolve, reject) => {
                const tx = db.transaction('sessions', 'readonly');
                const request = tx.objectStore('sessions').getAll();
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error || new Error('sessions getAll failed'));
            });
            db.close();
            return {
                windowIds: windows.map(win => win.id),
                windowTypes: windows.map(win => win.type),
                stored,
                sessions: sessions.map(session => ({ sessionId: session.sessionId, name: session.name })),
                initResponse: sessionStored.__phase4InitResponse || null,
                initError: sessionStored.__phase4InitError || null
            };
        }""")

    session_map = ((phase_three_evidence.get("dbState") or {}).get("stored", {}).get("legacyMigration.v1", {}) or {}).get("sessionMap", {}) or {}
    work_uuid = session_map.get(str(seeded["work"]["id"]))
    personal_uuid = session_map.get(str(seeded["personal"]["id"]))
    raw_folder_ids = {str(seeded["work"]["id"]), str(seeded["personal"]["id"]), str(seeded["root"]["id"]), str(seeded["root"]["parentId"])} if seeded.get("root", {}).get("parentId") is not None else {str(seeded["work"]["id"]), str(seeded["personal"]["id"]), str(seeded["root"]["id"])}

    initial_window_ids = {str(window_id) for window_id in initial.get("windowIds", [])}

    def ready_state():
        state = read_final_state()
        if not state or state.get("initError") or not state.get("initResponse"):
            return None
        last_known = state["stored"].get("lastKnownWorkspace") or {}
        workspace_entries = last_known.get("sessions", [])
        workspace_ids = [entry.get("sessionId") for entry in workspace_entries]
        workspace_window_ids = {str(entry.get("windowId")) for entry in workspace_entries}
        final_window_ids = {str(window_id) for window_id in state["windowIds"]}
        window_map = state["stored"].get("windowToSession") or {}
        bound_ids = [window_map.get(str(window_id)) for window_id in state["windowIds"]]
        # Wait for restoreWorkspace's final serialized persistence: replacement window IDs in lastKnownWorkspace,
        # removed old bindings, and replaced windows all visible together (not just the intermediate creation phase).
        if (len(state["windowIds"]) == 2
                and workspace_window_ids == final_window_ids
                and set(workspace_ids) == {work_uuid, personal_uuid}
                and all(window_id not in window_map for window_id in initial_window_ids)
                and all(bound_id in {work_uuid, personal_uuid} for bound_id in bound_ids)
                and set(bound_ids) == {work_uuid, personal_uuid}):
            return state
        return None

    try:
        final_state = wait_for(ready_state, "reloadOnRestart legacy workspace deferred restore completion", timeout=25, interval=0.1)
    except Exception as error:
        return {
            "initial": initial,
            "recordInitialDispatched": record_initial,
            "pendingWhileGateHeld": pending_while_gate_held,
            "startupGateReleased": released,
            "finalState": read_final_state(),
            "expectedWorkSessionId": work_uuid,
            "expectedPersonalSessionId": personal_uuid,
            "rawFolderIds": sorted(raw_folder_ids),
            "error": str(error)
        }
    return {
        "initial": initial,
        "recordInitialDispatched": record_initial,
        "pendingWhileGateHeld": pending_while_gate_held,
        "startupGateReleased": released,
        "finalState": final_state,
        "expectedWorkSessionId": work_uuid,
        "expectedPersonalSessionId": personal_uuid,
        "rawFolderIds": sorted(raw_folder_ids)
    }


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
    seeded = None
    phase_two_evidence = {}
    phase_two_page = None
    phase_two_window_id = None
    phase_two_fresh_session = None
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
                # Record the actual seeded legacy values (folder IDs) by reading them back.
                page = context.new_page()
                page.goto(f"chrome-extension://{seed_id}/seed.html")
                stored = page.evaluate("async () => await chrome.storage.local.get('windowToSession')")
                seeded["windowToSession"] = stored.get("windowToSession", {})
                evidence["seed_extension_id"] = seed_id
                evidence["seeded"] = seeded
                page.close()
            finally:
                close_context(context)
            time.sleep(0.5)
            clear_worker_caches(profile)

            # Phase 2: production background, real sidebar page; prove live usage and interrupt mid-import.
            shutil.copyfile(source_background, stub_background)
            context = launch_context(playwright, profile, extension, args.executable, args.headed)
            try:
                runtime_id = get_extension_id(context)
                evidence["runtime_extension_id"] = runtime_id
                phase_two_page, phase_two_evidence = phase_two_sidebar_and_live_usage(context, runtime_id, seeded)
                phase_two_window_id = phase_two_evidence["windowId"]
                phase_two_fresh_session = phase_two_evidence["sessionIdBefore"]
                evidence["phaseTwo"] = phase_two_evidence
            finally:
                close_context(context)
            time.sleep(0.5)
            clear_worker_caches(profile)

            # Phase 3: relaunch same profile; migration must resume and finish without duplicates or hijacked bindings.
            context = launch_context(playwright, profile, extension, args.executable, args.headed)
            try:
                resumed_id = get_extension_id(context)
                evidence["resumed_extension_id"] = resumed_id
                phase_three = phase_three_resume(context, resumed_id, seeded, phase_two_evidence)
                evidence["phaseThree"] = phase_three
                evidence["phaseFourSeed"] = seed_phase_four_reload_state(context, seeded)
            finally:
                close_context(context)
            time.sleep(0.5)
            clear_worker_caches(profile)

            # Playwright launches unpacked extensions with --load-extension and reports runtime.onInstalled on each
            # profile relaunch, which a normal installed-extension browser restart does not do. Suppress only that
            # listener in the disposable extension copy so phase 4 exercises the real onStartup/message startup path.
            startup_runtime_copy = extension / "core" / "background-runtime.js"
            installed_listener_line = "        chromeApi.runtime.onInstalled?.addListener(details => report(this.handleInstalled(details), 'onInstalled'));"
            startup_runtime_source = startup_runtime_copy.read_text(encoding="utf-8")
            if installed_listener_line in startup_runtime_source:
                startup_runtime_copy.write_text(
                    startup_runtime_source.replace(
                        installed_listener_line,
                        "        // Disposable phase-4 verifier copy: ignore Playwright unpacked-reload onInstalled so normal startup restore is exercised."
                    ),
                    encoding="utf-8"
                )
            # Phase 4: relaunch with reloadOnRestart and a legacy raw-ID lastKnownWorkspace. Init must stay responsive
            # (never reject with SESSION_NOT_FOUND), migration must translate the workspace, then deferred restore runs.
            context = launch_context(playwright, profile, extension, args.executable, args.headed)
            try:
                reload_id = get_extension_id(context)
                evidence["reload_extension_id"] = reload_id
                phase_four = phase_four_reload_legacy_workspace(context, reload_id, seeded, phase_three)
                evidence["phaseFour"] = phase_four
            finally:
                close_context(context)

        checks = {}
        seed_window_map = (phase_two_evidence.get("injectedLegacyWindow") or {}).get("windowToSession") or seeded.get("windowToSession") or {}
        work_folder_id = str(seeded["work"]["id"])
        personal_folder_id = str(seeded["personal"]["id"])
        # ------------------------------------------------------------------
        # Phase 2 observations: sidebar usable + live actions before completion.
        # ------------------------------------------------------------------
        history_two = phase_two_evidence.get("historyBeforeClose") or []
        phases_two = [entry.get("phase") for entry in history_two]
        checks["sidebar_observed_checking_phase_during_import"] = "checking" in phases_two
        checking_entries = [entry for entry in history_two if entry.get("phase") == "checking"]
        checks["checking_status_is_indeterminate_and_describes_bookmark_scan"] = any(
            entry.get("hidden") is False
            and not entry.get("progressHidden")
            and entry.get("indeterminate") is True
            and entry.get("progressValue") is None
            and "Checking bookmarks for saved sessions" in (entry.get("text") or "")
            for entry in checking_entries
        )
        importing_two = [entry for entry in history_two if entry.get("phase") == "importing" and entry.get("hidden") is False]
        checks["sidebar_rendered_determinate_progress_bar_with_completed_total"] = bool(importing_two) and any(
            entry.get("progressHidden") is False
            and entry.get("indeterminate") is False
            and entry.get("progressMax") == 2
            and isinstance(entry.get("progressValue"), int)
            and f"{entry['progressValue']} of 2" in (entry.get("text") or "")
            for entry in importing_two
        )
        import_completed_values = sorted({entry.get("progressValue") for entry in importing_two if isinstance(entry.get("progressValue"), int)})
        checks["sidebar_observed_progress_increments_before_interruption"] = 0 in import_completed_values and 1 in import_completed_values

        dom_import = phase_two_evidence.get("statusDomDuringImport") or {}
        checks["status_is_above_tab_list_and_non_blocking"] = (
            dom_import.get("phase") == "importing"
            and dom_import.get("hidden") is False
            and dom_import.get("statusAboveTabs") is True
            and dom_import.get("addNewTabVisible") is True
            and dom_import.get("progressHidden") is False
            and dom_import.get("indeterminate") is False
            and dom_import.get("progressMax") == 2
        )
        checks["status_surface_is_theme_aware"] = bool(phase_two_evidence.get("themeToggleChangedStatusColor"))
        checks["sidebar_session_selector_works_during_import"] = bool(dom_import.get("selectorValue")) and dom_import.get("selectorValue") == phase_two_evidence.get("sessionIdBefore")
        checks["sidebar_add_new_tab_and_session_rename_work_before_migration_completes"] = (
            (phase_two_evidence.get("liveTabAction") or {}).get("addedTabId") is not None
            and (phase_two_evidence.get("renameDuringImport") or {}).get("success") is True
            and any(option.get("text") == "Live During Import" for option in (phase_two_evidence.get("selectorAfterRename") or {}).get("options", []))
        )
        live_action = phase_two_evidence.get("liveTabAction") or {}
        checks["live_tab_created_during_import_maps_to_fresh_window_session"] = (
            live_action.get("freshSessionId") == phase_two_evidence.get("sessionIdBefore")
            and bool(live_action.get("linkedLogicalId"))
            and str(live_action.get("linkedUrl") or live_action.get("addedUrl") or "").startswith("chrome://newtab")
        )
        phase_two_state = phase_two_evidence.get("stateBeforeClose") or {}
        phase_two_sessions = phase_two_state.get("sessions") or []
        phase_two_work_sessions = [session for session in phase_two_sessions if session.get("name") == "Work Session"]
        phase_two_personal_sessions = [session for session in phase_two_sessions if session.get("name") == "Personal"]
        phase_two_fresh_sessions = [session for session in phase_two_sessions if session.get("sessionId") == phase_two_fresh_session]
        checks["first_folder_visible_second_hidden_during_background_import"] = (
            len(phase_two_work_sessions) == 1
            and len(phase_two_fresh_sessions) == 1
            and len(phase_two_personal_sessions) == 0
        )
        phase_two_window_map = (phase_two_state.get("stored") or {}).get("windowToSession") or {}
        injected_two = phase_two_evidence.get("injectedLegacyWindow") or {}
        injected_collision_active = str(phase_two_window_id) == str(injected_two.get("windowId"))
        checks["open_window_keeps_independent_fresh_binding_during_import"] = (
            phase_two_window_map.get(str(phase_two_window_id)) == phase_two_fresh_session
            and phase_two_fresh_session != (phase_two_work_sessions[0].get("sessionId") if phase_two_work_sessions else None)
            and (not injected_collision_active or str((injected_two.get("windowToSession") or {}).get(str(phase_two_window_id))) == work_folder_id)
        )
        checks["phase2_legacy_binding_injection_synchronized_before_worker_storage_read"] = (
            injected_two.get("startupGateHeld") is True
            and injected_two.get("gateHeldThroughInjection") is True
            and injected_two.get("startupGateCleared") is True
            and injected_collision_active
        )
        phase_two_stored = phase_two_state.get("stored") or {}
        phase_two_checkpoint = phase_two_stored.get("legacyMigration.v1") or {}
        phase_two_pending = (
            phase_two_stored.get("legacyMigration.v1.pendingImport")
            or phase_two_checkpoint.get("pendingImport")
            or {}
        )
        phase_two_work_id = phase_two_work_sessions[0].get("sessionId") if phase_two_work_sessions else None
        checks["interrupted_mid_import_has_durable_pending_checkpoint"] = (
            phase_two_checkpoint.get("done") is not True
            and bool(phase_two_pending.get("sessionId"))
            and phase_two_pending.get("legacyFolderId") in (work_folder_id, personal_folder_id)
        )

        # ------------------------------------------------------------------
        # Phase 3 observations: resumed completion, sidebar completion state, independent sessions.
        # ------------------------------------------------------------------
        phase_three = evidence.get("phaseThree") or {}
        history_three = phase_three.get("history") or []
        phases_three = [entry.get("phase") for entry in history_three]
        checks["resumed_sidebar_observed_checking_importing_and_done"] = (
            "checking" in phases_three and "importing" in phases_three and "done" in phases_three
        )
        done_entries = [entry for entry in history_three if entry.get("phase") == "done" and entry.get("hidden") is False]
        checks["completion_message_is_brief_and_progress_hidden"] = any(
            "imported" in (entry.get("text") or "").lower()
            and entry.get("progressHidden") is True
            for entry in done_entries
        )
        final_status = phase_three.get("finalStatus") or {}
        checks["final_status_bounded_payload_done"] = (
            final_status.get("phase") == "done"
            and final_status.get("completedFolders") == 2
            and final_status.get("totalFolders") == 2
            and final_status.get("migratedSessions") == 2
            and final_status.get("error") is None
            and set(final_status.keys()) == {"phase", "totalFolders", "completedFolders", "currentFolderTitle", "migratedSessions", "error"}
        )
        phase_three_window_id = phase_three.get("windowId")
        phase_three_fresh = (phase_three.get("freshSession") or {}).get("sessionId")
        phase_three_dom = phase_three.get("dom") or {}
        checks["sidebar_selects_live_window_session_after_import"] = (
            bool(phase_three_fresh)
            and phase_three_dom.get("selectorValue") == phase_three_fresh
            and (phase_three.get("freshSession") or {}).get("sessionId") not in {
                (phase_three.get("dbState") or {}).get("stored", {}).get("legacyMigration.v1", {}).get("sessionMap", {}).get(work_folder_id),
                (phase_three.get("dbState") or {}).get("stored", {}).get("legacyMigration.v1", {}).get("sessionMap", {}).get(personal_folder_id)
            }
        )
        selector_texts_three = [option.get("text") for option in (phase_three_dom.get("selectorOptions") or [])]
        checks["imported_sessions_appear_alongside_live_session_in_sidebar"] = (
            "Work Session" in selector_texts_three
            and "Personal" in selector_texts_three
            and "Live During Import" in selector_texts_three
            and phase_three_dom.get("selectorValue") == phase_three_fresh
        )

        db_three = phase_three.get("dbState") or {}
        stored_three = db_three.get("stored") or {}
        checkpoint_three = stored_three.get("legacyMigration.v1") or {}
        session_map = checkpoint_three.get("sessionMap") or {}
        work_session_id = session_map.get(work_folder_id)
        personal_session_id = session_map.get(personal_folder_id)
        sessions_three = db_three.get("sessions") or []
        nodes_three = db_three.get("nodes") or []
        sessions_by_id = {session.get("sessionId"): session for session in sessions_three}
        checks["resumed_completion_checkpoint_done_and_root_scan_complete"] = (
            checkpoint_three.get("done") is True
            and checkpoint_three.get("bookmarkRootScanDone") is True
            and "pendingImport" not in checkpoint_three
            and not stored_three.get("legacyMigration.v1.pendingImport")
        )

        checks["referenced_and_unreferenced_folder_ids_mapped_to_distinct_uuids"] = (
            isinstance(work_session_id, str) and isinstance(personal_session_id, str)
            and work_session_id != personal_session_id
            and work_session_id != work_folder_id and personal_session_id != personal_folder_id
        )
        checks["resumed_work_session_reuses_interrupted_pending_session_without_duplicate"] = (
            isinstance(phase_two_work_id, str)
            and work_session_id == phase_two_work_id
            and len([session for session in sessions_three if session.get("name") == "Work Session"]) == 1
            and len([session for session in sessions_three if session.get("name") == "Personal"]) == 1
        )
        work_nodes = [node for node in nodes_three if node.get("sessionId") == work_session_id]
        personal_nodes = [node for node in nodes_three if node.get("sessionId") == personal_session_id]
        checks["work_session_groups_and_tabs_imported_once"] = (
            len(work_nodes) == 3
            and any(node.get("url") == "https://legacy-work.example/" for node in work_nodes)
            and any(node.get("url") == "https://legacy-group.example/" for node in work_nodes)
            and sum(1 for node in work_nodes if node.get("kind") == "group") == 1
        )
        checks["unreferenced_personal_session_tab_imported_once"] = (
            len(personal_nodes) == 1 and personal_nodes[0].get("url") == "https://legacy-personal.example/"
        )
        orphan_nodes = [node for node in nodes_three if node.get("sessionId") not in sessions_by_id]
        checks["no_orphan_or_half_imported_nodes_after_resume"] = len(orphan_nodes) == 0

        window_map_three = stored_three.get("windowToSession") or {}
        checks["current_phase3_window_bound_to_independent_fresh_session"] = (
            phase_three_fresh in sessions_by_id
            and window_map_three.get(str(phase_three_window_id)) == phase_three_fresh
            and phase_three_fresh not in (work_session_id, personal_session_id)
        )
        phase_two_live_session_exists = any(session.get("name") == "Live During Import" for session in sessions_three)
        checks["phase2_live_session_survives_restart_independently"] = phase_two_live_session_exists and phase_two_fresh_session != work_session_id
        seeded_mapping_ok = True
        seeded_mapping_details = {}
        for key, legacy_value in seed_window_map.items():
            expected = None
            if key == str(phase_three_window_id):
                expected = phase_three_fresh
            elif key == str(phase_two_window_id):
                expected = phase_two_fresh_session
            elif str(legacy_value) == work_folder_id:
                expected = work_session_id
            elif str(legacy_value) == personal_folder_id:
                expected = personal_session_id
            actual = window_map_three.get(key)
            seeded_mapping_details[key] = {"expected": expected, "actual": actual}
            if expected is not None and actual != expected:
                seeded_mapping_ok = False
        evidence["seededWindowBindingChecks"] = seeded_mapping_details
        checks["legacy_window_bindings_rewritten_without_overwriting_fresh_window_bindings"] = seeded_mapping_ok
        checks["no_raw_legacy_folder_values_remain_in_window_bindings"] = all(
            str(value) not in {work_folder_id, personal_folder_id} for value in window_map_three.values()
        )

        bookmark_state = phase_three.get("bookmarkState") or {}
        checks["legacy_root_adopted_under_other_bookmarks_without_bar_duplicate"] = (
            len(bookmark_state.get("barRoots") or []) == 0
            and any(root.get("id") == seeded["root"]["id"] for root in bookmark_state.get("otherRoots") or [])
        )
        checks["existing_legacy_session_folders_still_in_root"] = (
            any(child.get("id") == seeded["work"]["id"] for child in bookmark_state.get("rootChildren") or [])
            and any(child.get("id") == seeded["personal"]["id"] for child in bookmark_state.get("rootChildren") or [])
        )
        # Existing compatibility evidence: first visible session list after resume contains both imported sessions and fresh session.
        checks["phase3_sessions_list_contains_imported_and_live_sessions"] = (
            {"Work Session", "Personal"}.issubset({session.get("name") for session in ((phase_three.get("sessionsResponse") or {}).get("sessions") or [])})
            and any(session.get("sessionId") == phase_three_fresh for session in ((phase_three.get("sessionsResponse") or {}).get("sessions") or []))
        )
        # ------------------------------------------------------------------
        # Phase 4 observations: reloadOnRestart legacy workspace does not brick init and restores translated UUIDs.
        # ------------------------------------------------------------------
        phase_four = evidence.get("phaseFour") or {}
        pf_initial = phase_four.get("initial") or {}
        pf_final = phase_four.get("finalState") or {}
        pf_initial_stored = pf_initial.get("stored") or {}
        pf_initial_workspace = pf_initial_stored.get("lastKnownWorkspace") or {}
        pf_final_stored = pf_final.get("stored") or {}
        pf_final_workspace = pf_final_stored.get("lastKnownWorkspace") or {}
        pf_expected_work = phase_four.get("expectedWorkSessionId")
        pf_expected_personal = phase_four.get("expectedPersonalSessionId")
        pf_raw_ids = {str(item) for item in (phase_four.get("rawFolderIds") or [])}
        pf_initial_workspace_ids = [str(entry.get("sessionId")) for entry in pf_initial_workspace.get("sessions", [])]
        pf_final_workspace_ids = [str(entry.get("sessionId")) for entry in pf_final_workspace.get("sessions", [])]
        pf_final_window_ids = [str(window_id) for window_id in pf_final.get("windowIds", [])]
        pf_initial_window_ids = [str(window_id) for window_id in pf_initial.get("windowIds", [])]
        pf_window_map = pf_final_stored.get("windowToSession") or {}
        pf_bound_values = [pf_window_map.get(window_id) for window_id in pf_final_window_ids]
        pf_init_response = pf_final.get("initResponse") or {}
        checks["reload_on_restart_legacy_workspace_startup_gate_held_raw_workspace"] = (
            pf_initial.get("startupGateHeld") is True
            and pf_initial_stored.get("reloadOnRestart") is True
            and set(pf_initial_workspace_ids) == {work_folder_id, personal_folder_id}
            and phase_four.get("startupGateReleased") is True
        )
        pf_pending = phase_four.get("pendingWhileGateHeld") or {}
        checks["reload_on_restart_init_request_stays_pending_while_gate_held"] = (
            pf_pending.get("startupGateStillHeld") is True
            and pf_pending.get("initResponse") is None
            and pf_pending.get("initError") is None
        )
        checks["reload_on_restart_legacy_workspace_init_succeeds_without_session_not_found"] = (
            pf_final.get("initError") is None
            and isinstance(pf_init_response, dict)
            and pf_init_response.get("ok") is True
            and isinstance(pf_init_response.get("status"), dict)
        )
        checks["reload_on_restart_translates_legacy_workspace_to_uuid_sessions"] = (
            isinstance(pf_expected_work, str)
            and isinstance(pf_expected_personal, str)
            and set(pf_final_workspace_ids) == {pf_expected_work, pf_expected_personal}
            and not (set(pf_final_workspace_ids) & pf_raw_ids)
            and len(pf_final_workspace.get("sessions", [])) == 2
        )
        checks["reload_on_restart_deferred_restore_replaces_window_with_two_uuid_bound_windows"] = (
            len(pf_initial_window_ids) >= 1
            and len(pf_final_window_ids) == 2
            and set(pf_initial_window_ids).isdisjoint(set(pf_final_window_ids))
            and all(window_id not in pf_window_map for window_id in pf_initial_window_ids)
            and set(pf_bound_values) == {pf_expected_work, pf_expected_personal}
            and all(str(value) not in pf_raw_ids for value in pf_window_map.values())
            and pf_final_stored.get("reloadOnRestart") is True
            and bool((pf_final_stored.get("legacyMigration.v1") or {}).get("done") is True)
            and not pf_final_stored.get("legacyMigration.v1.pendingImport")
        )
        pf_final_sessions = pf_final.get("sessions") or []
        checks["reload_on_restart_restore_keeps_single_imported_work_and_personal_sessions"] = (
            len([session for session in pf_final_sessions if session.get("name") == "Work Session"]) == 1
            and len([session for session in pf_final_sessions if session.get("name") == "Personal"]) == 1
        )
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

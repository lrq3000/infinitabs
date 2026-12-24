"""Real Chromium verification for the IndexedDB-primary background runtime and hot paths.

The script copies the extension into a disposable directory under %TEMP%/opencode, injects a
minimal internal harness page (mru/verify-live-flows.html) plus a bookmark API spy module into
the disposable copy only, and launches Chromium with a disposable profile. It then drives the
REAL background service worker through chrome.runtime.sendMessage and real chrome.tabs/windows:
create, in-place navigation, move, native group change, strict unmount, mount, session switch,
worker/extension reload, and the same flows with Smart Bookmark Shadow disabled.

Hot operations run after an explicit clean shadow export settles and while bookmark writes are
gated (never resolving) to prove they do not wait on bookmark writes and issue zero getSubTree
calls. With shadow disabled the spy asserts zero chrome.bookmarks API calls of every kind.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


HARNESS_PAGE = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>InfiniTabs live flow verification harness</title></head>
<body>
<script src="./verify-live-flows.js"></script>
</body>
</html>
"""

HARNESS_SCRIPT = """
(() => {
    const send = message => chrome.runtime.sendMessage(message);
    const waitFor = async (predicate, label, timeout = 8000, interval = 40) => {
        const deadline = performance.now() + timeout;
        let lastValue;
        while (performance.now() < deadline) {
            lastValue = await predicate();
            if (lastValue) return lastValue;
            await new Promise(resolve => setTimeout(resolve, interval));
        }
        throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(lastValue)}`);
    };
    const flatten = async (sessionId, containerId, depth = 0) => {
        const response = await send({ type: 'GET_CONTAINER_PAGE', sessionId, containerId, limit: 100 });
        const items = response && Array.isArray(response.items) ? response.items : [];
        const rows = [];
        for (const item of items) {
            if (item.kind === 'group') {
                rows.push({ ...item, depth });
                if (depth < 20) rows.push(...(await flatten(sessionId, item.logicalId, depth + 1)));
            } else {
                rows.push({ ...item, depth });
            }
        }
        return rows;
    };
    window.__it = {
        send,
        waitFor,
        flatten,
        async meta(windowId) {
            return await send({ type: 'GET_SESSION_META', windowId });
        },
        async tabsFor(sessionId) {
            const rows = await flatten(sessionId, sessionId);
            return rows.filter(row => row.kind === 'tab');
        },
        async node(sessionId, logicalId) {
            const rows = await flatten(sessionId, sessionId);
            return rows.find(row => row.kind === 'tab' && row.logicalId === logicalId) || null;
        }
    };
})();
"""

# Disposable-copy-only spy module. It wraps globalThis.chrome through a Proxy before background.js
# executes its runtime body so every bookmark API call from the real worker can be observed and
# bookmark writes can be gated without changing production source in the repository.
SPY_MODULE = r"""
const __bookmarkMethods = ['get', 'getChildren', 'getSubTree', 'getTree', 'create', 'update', 'move', 'remove', 'removeTree', 'search'];
const __bookmarkWriteMethods = new Set(['create', 'update', 'move', 'remove', 'removeTree']);
const __spyCounts = {};
let __spyGateWrites = false;
let __spyInstallMode = null;
let __spyError = null;

function __installBookmarkSpy() {
    const realChrome = globalThis.chrome;
    if (!realChrome || !realChrome.bookmarks) {
        __spyError = 'chrome.bookmarks unavailable';
        return;
    }
    const realBookmarks = realChrome.bookmarks;
    const bookmarkProxy = new Proxy(realBookmarks, {
        get(target, property) {
            const value = Reflect.get(target, property, target);
            if (typeof value !== 'function' || !__bookmarkMethods.includes(property)) {
                return typeof value === 'function' ? value.bind(target) : value;
            }
            return function (...args) {
                __spyCounts[property] = (__spyCounts[property] || 0) + 1;
                if (__spyGateWrites && __bookmarkWriteMethods.has(property)) {
                    return new Promise(() => {});
                }
                return value.apply(target, args);
            };
        }
    });
    try {
        const chromeProxy = new Proxy(realChrome, {
            get(target, property) {
                if (property === 'bookmarks') return bookmarkProxy;
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        Object.defineProperty(globalThis, 'chrome', { value: chromeProxy, configurable: true, writable: true });
        if (globalThis.chrome.bookmarks !== bookmarkProxy) throw new Error('chrome proxy not installed');
        __spyInstallMode = 'chrome-proxy';
        return;
    } catch (proxyError) {
        __spyError = String(proxyError && proxyError.message || proxyError);
    }
    // Fallback: wrap bookmark methods directly on the real API object.
    for (const method of __bookmarkMethods) {
        const original = realBookmarks[method];
        if (typeof original !== 'function') continue;
        try {
            const replacement = function (...args) {
                __spyCounts[method] = (__spyCounts[method] || 0) + 1;
                if (__spyGateWrites && __bookmarkWriteMethods.has(method)) return new Promise(() => {});
                return original.apply(realBookmarks, args);
            };
            Object.defineProperty(realBookmarks, method, { value: replacement, configurable: true, writable: true });
            if (realBookmarks[method] !== replacement) throw new Error(`bookmark method ${method} not replaced`);
            __spyInstallMode = 'method-wrap';
        } catch (methodError) {
            __spyError = String(methodError && methodError.message || methodError);
        }
    }
}

__installBookmarkSpy();

globalThis.__bookmarkSpy = {
    instanceId: (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
    reset() {
        for (const key of Object.keys(__spyCounts)) delete __spyCounts[key];
    },
    setGate(value) {
        __spyGateWrites = Boolean(value);
    },
    snapshot() {
        return {
            counts: { ...__spyCounts },
            gate: __spyGateWrites,
            mode: __spyInstallMode,
            error: __spyError
        };
    }
};
"""

BOOKMARK_CALL_METHODS = [
    "get", "getChildren", "getSubTree", "getTree", "create", "update", "move",
    "remove", "removeTree", "search",
]


def find_chromium_executable(explicit=None):
    """Resolve explicit path, env override, or Playwright bundled Chromium in LOCALAPPDATA."""
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    roots = [Path(local_app_data) / "ms-playwright"] if local_app_data else []
    preferred = Path(local_app_data) / "ms-playwright" / "chromium-1243" / "chrome-win64" / "chrome.exe" if local_app_data else None
    if preferred and preferred.exists():
        return str(preferred)
    candidates = []
    for root in roots:
        if not root.exists():
            continue
        for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda candidate: str(candidate))
        return str(candidates[-1])
    return None


class PageHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        match = re.match(r"^/page(\d+)(?:/.*)?$", self.path)
        number = match.group(1) if match else "0"
        body = f"<!doctype html><html><head><title>Fixture Page {number}</title></head><body><h1>Fixture {number}</h1></body></html>".encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class LiveFlowVerification:
    def __init__(self, context, artifacts, extension, profile, executable):
        self.context = context
        self.artifacts = artifacts
        self.extension = extension
        self.profile = profile
        self.executable = executable
        self.evidence = {
            "checks": [],
            "total": 0,
            "passed": 0,
            "extension_path": str(extension),
            "isolated_profile": str(profile),
            "executable": executable or "Playwright bundled Chromium",
            "test_script_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        }
        self.page = None
        self.worker = None
        self.window_id = None
        self.extension_id = None
        self.server = None
        self.fixture_base = None

    def check(self, name, condition, detail=None):
        self.evidence["total"] += 1
        if not condition:
            raise AssertionError(f"CHECK FAILED: {name}{' :: ' + json.dumps(detail, default=str) if detail is not None else ''}")
        self.evidence["passed"] += 1
        self.evidence["checks"].append({"name": name, "detail": detail if isinstance(detail, (str, int, float, bool, type(None))) else str(detail)})

    def wait_for(self, predicate, description, timeout=12.0, interval=0.05):
        deadline = time.monotonic() + timeout
        last_error = None
        while time.monotonic() < deadline:
            try:
                value = predicate()
                if value:
                    return value
            except Exception as error:  # Playwright evaluation can transiently fail during navigation/reload.
                last_error = error
            time.sleep(interval)
        raise AssertionError(f"Timed out waiting for {description}" + (f"; last error: {last_error}" if last_error else ""))

    def get_worker(self, timeout=15.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for worker in list(self.context.service_workers):
                try:
                    if worker.evaluate("() => Boolean(globalThis.__bookmarkSpy)"):
                        return worker
                except Exception:
                    continue
            time.sleep(0.05)
        raise AssertionError("Timed out waiting for extension service worker with bookmark spy")

    def start_server(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), PageHandler)
        Thread(target=self.server.serve_forever, daemon=True).start()
        self.fixture_base = f"http://127.0.0.1:{self.server.server_port}"

    def open_harness(self):
        self.worker = self.get_worker()
        self.evidence["chromium"] = self.context.browser.version if self.context.browser else "bundled"
        extension_id = self.runtime_id()
        self.extension_id = extension_id
        existing = self.context.pages[0] if self.context.pages else self.context.new_page()
        harness_url = f"chrome-extension://{extension_id}/mru/verify-live-flows.html"
        existing.goto(harness_url, wait_until="domcontentloaded")
        existing.wait_for_function("() => Boolean(window.__it && typeof window.__it.send === 'function')", timeout=10000)
        # A normal window whose only tab is the internal mru/ harness page is classified as an internal window
        # by the real MRU adapter and intentionally not bound to a session. Seed the fresh window with a real
        # fixture tab first (so the window binds), open the internal harness alongside it, then delete the
        # bootstrap logical tab to leave a clean bound session whose only native tab is the excluded harness page.
        bootstrap_url = f"{self.fixture_base}/bootstrap"
        with self.context.expect_page() as bootstrap_info:
            new_window_id = existing.evaluate("""async (url) => {
                const win = await chrome.windows.create({ url, type: 'normal', focused: true });
                return win.id;
            }""", bootstrap_url)
        bootstrap_page = bootstrap_info.value
        bootstrap_page.wait_for_load_state("domcontentloaded")
        with self.context.expect_page() as new_page_info:
            existing.evaluate("""async ({ windowId, url }) => {
                await chrome.tabs.create({ windowId, url, active: false });
            }""", {"windowId": new_window_id, "url": harness_url})
        harness = new_page_info.value
        harness.wait_for_url("**/mru/verify-live-flows.html", timeout=10000)
        harness.wait_for_function("() => Boolean(window.__it && typeof window.__it.send === 'function')", timeout=10000)
        self.page = harness
        self.window_id = new_window_id
        meta = self.wait_meta_session()
        bootstrap_rows = [row for row in self.page.evaluate("sessionId => window.__it.flatten(sessionId, sessionId)", meta["sessionId"])
                          if row.get("kind") == "tab" and row.get("url") == bootstrap_url]
        for row in bootstrap_rows:
            result = self.send({"type": "DELETE_LOGICAL_TAB", "windowId": self.window_id, "logicalId": row["logicalId"]})
            if not result.get("success"):
                raise AssertionError(f"bootstrap logical tab cleanup failed: {result}")
        self.wait_for(lambda: self.page.evaluate("sessionId => window.__it.tabsFor(sessionId)", meta["sessionId"]) == [],
                      "clean bootstrapped harness session")
        # Close the initial window after the clean harness window exists.
        existing_window_id = existing.evaluate("async () => (await chrome.windows.getCurrent()).id")
        if existing_window_id != self.window_id:
            try:
                existing.evaluate("async id => { try { await chrome.windows.remove(id); } catch {} }", existing_window_id)
            except Exception:
                # Closing the initial window destroys its harness page; expected.
                pass
        return harness

    def runtime_id(self):
        return self.worker.evaluate("() => chrome.runtime.id")

    def spy_snapshot(self, worker=None):
        return (worker or self.get_worker()).evaluate("() => globalThis.__bookmarkSpy.snapshot()")

    def spy_reset(self, worker=None):
        (worker or self.get_worker()).evaluate("() => globalThis.__bookmarkSpy.reset()")

    def spy_gate(self, value):
        self.get_worker().evaluate("value => globalThis.__bookmarkSpy.setGate(value)", value)

    def send(self, message):
        return self.page.evaluate("message => window.__it.send(message)", message)

    def wait_meta_session(self, expected_session_id=None, window_id=None):
        target_window = window_id if window_id is not None else self.window_id
        def probe():
            meta = self.page.evaluate("windowId => window.__it.meta(windowId)", target_window)
            if not meta:
                return None
            if expected_session_id and meta.get("sessionId") != expected_session_id:
                return None
            return meta
        return self.wait_for(probe, f"GET_SESSION_META for window {target_window}")

    def wait_for_tab_node(self, session_id, predicate_js, description, timeout=10.0):
        def probe():
            rows = self.page.evaluate("sessionId => window.__it.flatten(sessionId, sessionId)", session_id)
            return next((row for row in rows if predicate_js(row)), None)
        return self.wait_for(probe, description, timeout=timeout)

    def wait_for_native_tab(self, session_id, tab_id):
        return self.wait_for_tab_node(
            session_id,
            lambda row: isinstance(row.get("liveTabIds"), list) and tab_id in row["liveTabIds"],
            f"logical attachment for native tab {tab_id}",
        )

    def run_enabled_flows(self):
        self.spy_gate(False)
        meta = self.wait_meta_session()
        session_id = meta["sessionId"]
        self.check("initial clean window bound to a UUID session", isinstance(session_id, str) and len(session_id) > 8, meta)
        initial_rows = self.page.evaluate("sessionId => window.__it.tabsFor(sessionId)", session_id)
        self.check("harness mru/ internal page is excluded from logical tabs", initial_rows == [], initial_rows)

        # Explicit clean shadow export settles the initial mirror before hot-path measurements.
        flush = self.send({"type": "FLUSH_BOOKMARK_SHADOW"})
        self.check("explicit FLUSH_BOOKMARK_SHADOW returns ok envelope", flush.get("ok") is True, flush)
        self.page.evaluate("async () => new Promise(resolve => setTimeout(resolve, 250))")
        self.spy_reset()
        snapshot = self.spy_snapshot()
        self.check("bookmark spy installed in real service worker", snapshot.get("mode") in ("chrome-proxy", "method-wrap") and snapshot.get("error") is None, snapshot)

        # Gate bookmark writes so any hot-path code attempting to await them would hang.
        self.spy_gate(True)
        hot_started = time.monotonic()

        tab1_url = f"{self.fixture_base}/page1"
        created1 = self.page.evaluate("""async ({ windowId, url }) => {
            const tab = await chrome.tabs.create({ windowId, url, active: true });
            return tab.id;
        }""", {"windowId": self.window_id, "url": tab1_url})
        row1 = self.wait_for_native_tab(session_id, created1)
        logical1 = row1["logicalId"]
        self.check("create: new live tab creates a logical tab with live link", row1.get("url") == tab1_url and row1.get("liveTabIds") == [created1], row1)
        self.check("create: logicalId is a persistent UUID-like identifier", isinstance(logical1, str) and len(logical1) >= 16 and logical1 != str(created1), logical1)

        tab2_url = f"{self.fixture_base}/page2"
        created2 = self.page.evaluate("""async ({ windowId, url }) => {
            const tab = await chrome.tabs.create({ windowId, url, active: false });
            return tab.id;
        }""", {"windowId": self.window_id, "url": tab2_url})
        row2 = self.wait_for_native_tab(session_id, created2)
        logical2 = row2["logicalId"]
        self.check("create: second tab gets a distinct stable logicalId", logical2 != logical1, row2)

        # Navigation updates the same logical node in place.
        nav_url = f"{self.fixture_base}/page3"
        self.page.evaluate("""async ({ tabId, url }) => {
            await chrome.tabs.update(tabId, { url });
        }""", {"tabId": created1, "url": nav_url})
        row1_nav = self.wait_for_tab_node(session_id, lambda row: row.get("logicalId") == logical1 and row.get("url") == nav_url and row.get("title") == "Fixture Page 3", "in-place navigation on same logicalId", timeout=10.0)
        self.check("navigation: logicalId preserved and URL/title updated in place", row1_nav.get("logicalId") == logical1 and row1_nav.get("liveTabIds") == [created1], row1_nav)

        # Move logical2 before logical1; native tab order follows without bookmark reads.
        move_response = self.send({"type": "MOVE_LOGICAL_TABS", "windowId": self.window_id, "logicalIds": [logical2], "targetLogicalId": logical1, "position": "before"})
        self.check("move: MOVE_LOGICAL_TABS succeeds", move_response.get("success") is True, move_response)
        root_page = self.wait_for(lambda: self._root_order(session_id, [logical2, logical1]), "root order logical2 before logical1")
        native_order = self.page.evaluate("windowId => chrome.tabs.query({ windowId })", self.window_id)
        fixture_tabs = sorted([tab for tab in native_order if tab.get("id") in (created2, created1)], key=lambda tab: tab["index"])
        self.check("move: native fixture tabs follow logical order", [tab["id"] for tab in fixture_tabs] == [created2, created1], {"fixture_tabs": fixture_tabs, "native_order": native_order})
        row1_after_move = self.page.evaluate("({ sessionId, logicalId }) => window.__it.node(sessionId, logicalId)", {"sessionId": session_id, "logicalId": logical1})
        self.check("move: stable logical ids across move", row1_after_move["logicalId"] == logical1, row1_after_move)

        # Group change: native grouping creates a logical group container and moves tabs into it.
        group_native_id = self.page.evaluate("""async (tabIds) => chrome.tabs.group({ tabIds })""", [created2, created1])
        group_row = self.wait_for_tab_node(session_id, lambda row: row.get("kind") == "group", "logical group container for native tab group", timeout=10.0)
        group_logical_id = group_row["logicalId"]
        expected_group_urls = [f"{self.fixture_base}/page2", f"{self.fixture_base}/page3"]
        inside = self.wait_for(lambda: self._container_urls(session_id, group_logical_id) == expected_group_urls, "grouped tabs inside logical group container")
        rows_after_group = self.page.evaluate("sessionId => window.__it.tabsFor(sessionId)", session_id)
        by_id = {row["logicalId"]: row for row in rows_after_group}
        self.check("group change: both live tabs keep logicalIds and move under logical group", by_id[logical1]["containerId"] == group_logical_id and by_id[logical2]["containerId"] == group_logical_id and bool(inside), {"group": group_logical_id, "logical1": logical1, "logical2": logical2, "rows": rows_after_group})
        self.check("group change: native tabs share the group and retain live links", self.page.evaluate("async id => (await chrome.tabs.get(id)).groupId", created1) == group_native_id and by_id[logical1]["liveTabIds"] == [created1], group_native_id)

        # Unmount: navigate first, then immediately unmount; metadata checkpoint must capture latest
        # URL/title and native tab must close while the logical row survives unmounted.
        final_url = f"{self.fixture_base}/page4"
        self.page.evaluate("""async ({ tabId, url }) => { await chrome.tabs.update(tabId, { url }); }""", {"tabId": created1, "url": final_url})
        # Allow one tick for the native tab to commit the URL without waiting for bookmark writes.
        self.wait_for(lambda: self.page.evaluate("async id => (await chrome.tabs.get(id)).url", created1) == final_url, "native navigation committed")
        unmount = self.send({"type": "UNMOUNT_LOGICAL_TAB", "windowId": self.window_id, "logicalId": logical1})
        self.check("unmount: UNMOUNT_LOGICAL_TAB succeeds", unmount.get("success") is True, unmount)
        self.wait_for(lambda: not self.page.evaluate("async id => chrome.tabs.get(id).then(() => true, () => false)", created1), "native tab closed after unmount", timeout=8.0)
        unmounted_row = self.wait_for_tab_node(session_id, lambda row: row.get("logicalId") == logical1 and row.get("liveTabIds") == [], "logical row survives unmount without live links", timeout=8.0)
        self.check("unmount: logical metadata checkpoint preserves latest URL after strict journal commit", unmounted_row.get("url") == final_url and unmounted_row.get("title") == "Fixture Page 4", unmounted_row)

        # Mount: focusOrMount recreates a native tab for the exact logicalId with no duplicate logical record.
        nodes_before_mount = self.page.evaluate("sessionId => window.__it.flatten(sessionId, sessionId)", session_id)
        mount = self.send({"type": "FOCUS_OR_MOUNT_TAB", "windowId": self.window_id, "logicalId": logical1})
        self.check("mount: FOCUS_OR_MOUNT_TAB succeeds", mount.get("success") is True, mount)
        remounted_row = self.wait_for_tab_node(session_id, lambda row: row.get("logicalId") == logical1 and len(row.get("liveTabIds") or []) == 1, "remounted live link for exact logicalId", timeout=8.0)
        remounted_native_id = remounted_row["liveTabIds"][0]
        remounted_url_state = self.wait_for(
            lambda: self._native_tab_url_or_none(remounted_native_id) == final_url,
            "remounted native tab committed the stored logical URL",
            timeout=8.0,
        )
        self.check("mount: new native tab uses stored logical URL and keeps exact logicalId", bool(remounted_url_state), remounted_row)
        nodes_after_mount = self.page.evaluate("sessionId => window.__it.flatten(sessionId, sessionId)", session_id)
        self.check("mount: no duplicate logical node created", len(nodes_after_mount) == len(nodes_before_mount), {"before": len(nodes_before_mount), "after": len(nodes_after_mount)})

        # Session switch to a fresh empty session and back; target logical id mounts and source survives.
        create_empty = self.send({"type": "CREATE_EMPTY_SESSION", "windowId": self.window_id, "sourceSessionId": session_id})
        if create_empty.get("confirmationRequired"):
            create_empty = self.send({"type": "CREATE_EMPTY_SESSION", "windowId": self.window_id, "sourceSessionId": session_id, "confirmedTabIds": create_empty["confirmationRequired"]})
        self.check("session switch: CREATE_EMPTY_SESSION succeeds", create_empty.get("success") is True, create_empty)
        new_session_id = create_empty.get("sessionId")
        self.wait_meta_session(expected_session_id=new_session_id)
        source_rows = self.wait_for(lambda: self._session_tabs(session_id, live_only=False), "source session tabs remain after switch")
        source_by_id = {row["logicalId"]: row for row in source_rows}
        self.check("session switch: source logical nodes retained and unmounted", logical1 in source_by_id and logical2 in source_by_id and all(row["liveTabIds"] == [] for row in source_rows), source_rows)
        switch_back = self.send({"type": "SWITCH_SESSION", "windowId": self.window_id, "sessionId": session_id})
        self.check("session switch: SWITCH_SESSION back succeeds", switch_back.get("success") is True, switch_back)
        self.wait_meta_session(expected_session_id=session_id)
        restored_rows = self.wait_for(lambda: self._session_tabs(session_id, live_only=True), "target last-active/first logical tab mounted after switch back")
        self.check("session switch: target mounts an existing logical tab without altering logical ids", any(row["logicalId"] in (logical1, logical2) for row in restored_rows), restored_rows)

        elapsed = time.monotonic() - hot_started
        snapshot = self.spy_snapshot()
        counts = snapshot.get("counts", {})
        self.check("enabled hot operations: zero bookmark getSubTree calls", counts.get("getSubTree", 0) == 0, counts)
        self.check("enabled hot operations: gated bookmark writes never awaited or issued on hot path", all(counts.get(method, 0) == 0 for method in ("create", "update", "move", "remove", "removeTree")), counts)
        self.check("enabled hot flows completed while bookmark writes were gated", elapsed < 25.0, elapsed)
        self.evidence["enabled_hot_counts"] = counts

        # Keep the current live logical identity set for reload comparison.
        pre_reload = self.page.evaluate("sessionId => window.__it.flatten(sessionId, sessionId)", session_id)
        self.evidence["pre_reload_logical_ids"] = sorted(row["logicalId"] for row in pre_reload)
        return {
            "session_id": session_id,
            "logical1": logical1,
            "logical2": logical2,
            "group_logical_id": group_logical_id,
            "pre_reload_rows": pre_reload,
            "counts": counts,
        }

    def _session_tabs(self, session_id, live_only=False):
        rows = self.page.evaluate("sessionId => window.__it.tabsFor(sessionId)", session_id)
        if live_only:
            return [row for row in rows if row.get("liveTabIds")]
        return rows

    def _native_tab_url_or_none(self, tab_id):
        try:
            native = self.page.evaluate("async id => await chrome.tabs.get(id)", tab_id)
            return native.get("url") or native.get("pendingUrl") or None
        except Exception:
            return None

    def _container_urls(self, session_id, container_id):
        response = self.page.evaluate("({ sessionId, containerId }) => window.__it.send({ type: 'GET_CONTAINER_PAGE', sessionId, containerId, limit: 100 })", {"sessionId": session_id, "containerId": container_id})
        return [item.get("url") for item in response.get("items", [])] if response else None

    def _root_order(self, session_id, expected_logical_ids):
        response = self.page.evaluate("sessionId => window.__it.send({ type: 'GET_CONTAINER_PAGE', sessionId, containerId: sessionId, limit: 100 })", session_id)
        items = response.get("items", []) if response else []
        root_tab_ids = [item["logicalId"] for item in items if item.get("kind") == "tab"]
        # expected order compares logical2 before logical1 among root tabs, group may also exist.
        if all(logical_id in root_tab_ids for logical_id in expected_logical_ids):
            return root_tab_ids.index(expected_logical_ids[0]) < root_tab_ids.index(expected_logical_ids[1])
        return False

    def restart_service_worker(self):
        """Terminates the real MV3 service worker via CDP and waits for a fresh worker instance."""
        old_worker = self.get_worker()
        old_instance = old_worker.evaluate("() => globalThis.__bookmarkSpy.instanceId")
        extension_id = self.runtime_id()
        cdp = self.context.browser.new_browser_cdp_session()
        try:
            targets = cdp.send("Target.getTargets").get("targetInfos", [])
            worker_targets = [target for target in targets if target.get("type") == "service_worker" and f"chrome-extension://{extension_id}/" in target.get("url", "")]
            if not worker_targets:
                raise AssertionError("No extension service worker target found to terminate")
            for target in worker_targets:
                cdp.send("Target.closeTarget", {"targetId": target["targetId"]})
        finally:
            try:
                cdp.detach()
            except Exception:
                pass
        # Give Chromium a moment to tear down the worker, then wake a fresh worker with a runtime message.
        time.sleep(0.25)
        try:
            self.page.evaluate("async windowId => { try { await chrome.runtime.sendMessage({ type: 'GET_SESSION_META', windowId }); } catch {} }", self.window_id)
        except Exception:
            pass
        deadline = time.monotonic() + 20
        last_error = None
        while time.monotonic() < deadline:
            for worker in list(self.context.service_workers):
                try:
                    instance = worker.evaluate("() => globalThis.__bookmarkSpy && globalThis.__bookmarkSpy.instanceId")
                    if instance and instance != old_instance:
                        self.worker = worker
                        return worker, old_instance, instance
                except Exception as error:
                    last_error = error
            time.sleep(0.05)
        raise AssertionError(f"Timed out waiting for restarted extension service worker: {last_error}")

    def run_reload_check(self, state):
        old_instance = None
        new_instance = None
        try:
            worker, old_instance, new_instance = self.restart_service_worker()
        except Exception as error:
            raise AssertionError(f"Worker restart failed: {error}") from error
        self.evidence["worker_restart_instances"] = {"before": old_instance, "after": new_instance}
        self.spy_gate(False)
        self.spy_reset()
        stored = self.page.evaluate("async () => (await chrome.storage.local.get('windowToSession')).windowToSession || {}")
        window_binding = stored.get(str(self.window_id)) or stored.get(self.window_id)
        self.check("reload: windowToSession binding persists with UUID session id", window_binding == state["session_id"], {"stored": stored, "window": self.window_id})
        meta = self.wait_meta_session(expected_session_id=state["session_id"])
        self.check("reload: GET_SESSION_META returns the same session after worker reload", meta.get("sessionId") == state["session_id"], meta)
        rows = self.page.evaluate("sessionId => window.__it.flatten(sessionId, sessionId)", state["session_id"])
        ids_after = sorted(row["logicalId"] for row in rows)
        self.check("reload: logicalIds preserved without bookmark reload", ids_after == state["pre_reload_ids"], {"before": state["pre_reload_ids"], "after": ids_after})
        live_rows = [row for row in rows if row.get("kind") == "tab" and row.get("liveTabIds")]
        self.check("reload: live association reconciled from liveLinks and native tabs", len(live_rows) >= 1, live_rows)
        counts = self.spy_snapshot().get("counts", {})
        self.check("reload: zero bookmark getSubTree calls on worker restart", counts.get("getSubTree", 0) == 0, counts)

    def run_disabled_flows(self, state):
        self.spy_gate(False)
        response = self.send({"type": "SET_BOOKMARK_SHADOW_ENABLED", "enabled": False})
        self.check("shadow disable: SET_BOOKMARK_SHADOW_ENABLED false returns ok", response.get("ok") is True and response.get("settings", {}).get("enabled") is False, response)
        time.sleep(0.1)
        self.spy_reset()
        session_id = state["session_id"]
        # Ensure window is bound to the persisted session (after reload it may or may not have been rebound by startup).
        meta = self.wait_meta_session()
        if meta.get("sessionId") != session_id:
            switch = self.send({"type": "SWITCH_SESSION", "windowId": self.window_id, "sessionId": session_id})
            self.check("shadow disable: switch back succeeds before disabled flows", switch.get("success") is True, switch)
            self.wait_meta_session(expected_session_id=session_id)

        # Create, navigate, unmount, mount, group with shadow disabled: zero bookmark API calls of every kind.
        tab_disabled_url = f"{self.fixture_base}/page5"
        created = self.page.evaluate("""async ({ windowId, url }) => (await chrome.tabs.create({ windowId, url, active: true })).id""", {"windowId": self.window_id, "url": tab_disabled_url})
        row = self.wait_for_native_tab(session_id, created)
        logical_id = row["logicalId"]
        nav_url = f"{self.fixture_base}/page6"
        self.page.evaluate("""async ({ tabId, url }) => { await chrome.tabs.update(tabId, { url }); }""", {"tabId": created, "url": nav_url})
        self.wait_for_tab_node(session_id, lambda item: item.get("logicalId") == logical_id and item.get("url") == nav_url, "disabled shadow navigation updates logical node")
        move = self.send({"type": "MOVE_LOGICAL_TABS", "windowId": self.window_id, "logicalIds": [logical_id], "targetLogicalId": state["group_logical_id"], "position": "inside"})
        self.check("shadow disable: MOVE_LOGICAL_TABS succeeds", move.get("success") is True, move)
        grouped = self.wait_for_tab_node(session_id, lambda item: item.get("logicalId") == logical_id and item.get("containerId") == state["group_logical_id"], "logical node moved into group with shadow disabled")
        self.check("shadow disable: move updates logical container without bookmarks", grouped.get("containerId") == state["group_logical_id"], grouped)
        unmount = self.send({"type": "UNMOUNT_LOGICAL_TAB", "windowId": self.window_id, "logicalId": logical_id})
        self.check("shadow disable: UNMOUNT_LOGICAL_TAB succeeds", unmount.get("success") is True, unmount)
        self.wait_for(lambda: not self.page.evaluate("async id => chrome.tabs.get(id).then(() => true, () => false)", created), "native tab closed while shadow disabled")
        unmounted = self.wait_for_tab_node(session_id, lambda item: item.get("logicalId") == logical_id and item.get("liveTabIds") == [], "unmounted logical node retained with shadow disabled")
        self.check("shadow disable: unmount preserves logical metadata", unmounted.get("url") == nav_url, unmounted)
        mount = self.send({"type": "FOCUS_OR_MOUNT_TAB", "windowId": self.window_id, "logicalId": logical_id})
        self.check("shadow disable: FOCUS_OR_MOUNT_TAB succeeds", mount.get("success") is True, mount)
        mounted = self.wait_for_tab_node(session_id, lambda item: item.get("logicalId") == logical_id and len(item.get("liveTabIds") or []) == 1, "remounted logical node with shadow disabled")
        self.check("shadow disable: mount restores live link", len(mounted.get("liveTabIds") or []) == 1, mounted)
        # Session switch and return with shadow disabled must also work without any bookmark API calls.
        create_empty = self.send({"type": "CREATE_EMPTY_SESSION", "windowId": self.window_id, "sourceSessionId": session_id})
        if create_empty.get("confirmationRequired"):
            create_empty = self.send({"type": "CREATE_EMPTY_SESSION", "windowId": self.window_id, "sourceSessionId": session_id, "confirmedTabIds": create_empty["confirmationRequired"]})
        self.check("shadow disable: CREATE_EMPTY_SESSION succeeds", create_empty.get("success") is True, create_empty)
        switched_session_id = create_empty.get("sessionId")
        self.wait_meta_session(expected_session_id=switched_session_id)
        switch_back = self.send({"type": "SWITCH_SESSION", "windowId": self.window_id, "sessionId": session_id})
        self.check("shadow disable: SWITCH_SESSION back succeeds", switch_back.get("success") is True, switch_back)
        self.wait_meta_session(expected_session_id=session_id)
        self.wait_for(lambda: self._session_tabs(session_id, live_only=True), "target logical tab mounted after disabled switch back")
        snapshot = self.spy_snapshot()
        counts = snapshot.get("counts", {})
        self.check("shadow disable: zero chrome.bookmarks API calls of every kind", all(counts.get(method, 0) == 0 for method in BOOKMARK_CALL_METHODS), counts)
        self.evidence["disabled_phase_counts"] = counts
        return counts

    def run(self):
        self.start_server()
        self.open_harness()
        enabled_state = self.run_enabled_flows()
        pre_reload_rows = enabled_state["pre_reload_rows"]
        reload_state = {
            "session_id": enabled_state["session_id"],
            "pre_reload_ids": sorted(row["logicalId"] for row in pre_reload_rows),
            "logical1": enabled_state["logical1"],
            "logical2": enabled_state["logical2"],
            "group_logical_id": enabled_state["group_logical_id"],
        }
        self.run_reload_check(reload_state)
        self.run_disabled_flows(reload_state)
        package_metadata = json.loads((Path(__file__).resolve().parents[1] / "package.json").read_text(encoding="utf-8"))
        expected_manifest_version = package_metadata.get("version")
        manifest_version = self.page.evaluate("() => chrome.runtime.getManifest().version")
        self.check("manifest version matches package.json", manifest_version == expected_manifest_version,
                   {"manifest": manifest_version, "package": expected_manifest_version})
        self.evidence["createdAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        (self.artifacts / "evidence.json").write_text(json.dumps(self.evidence, indent=2), encoding="utf-8")
        print(f"Passed checks: {self.evidence['passed']}/{self.evidence['total']}", flush=True)
        print(f"Evidence: {self.artifacts / 'evidence.json'}", flush=True)


def prepare_disposable_extension(artifacts, source_extension):
    extension = artifacts / "extension"
    shutil.copytree(source_extension, extension)
    (extension / "mru" / "verify-live-flows.html").write_text(HARNESS_PAGE, encoding="utf-8")
    (extension / "mru" / "verify-live-flows.js").write_text(HARNESS_SCRIPT, encoding="utf-8")
    (extension / "verify-bookmark-spy.js").write_text(SPY_MODULE, encoding="utf-8")
    background_path = extension / "background.js"
    original = background_path.read_text(encoding="utf-8")
    background_path.write_text("import './verify-bookmark-spy.js';\n" + original, encoding="utf-8")
    return extension


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None)
    parser.add_argument("--executable", type=Path, default=None)
    parser.add_argument("--headed", action="store_true")
    args = parser.parse_args()
    base_temp = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "opencode"
    base_temp.mkdir(parents=True, exist_ok=True)
    if args.artifacts_dir is not None:
        artifacts_root = args.artifacts_dir
        artifacts_root.mkdir(parents=True, exist_ok=True)
        artifacts = Path(tempfile.mkdtemp(prefix="indexeddb-live-flows-", dir=artifacts_root))
    else:
        artifacts = Path(tempfile.mkdtemp(prefix="indexeddb-live-flows-", dir=base_temp))
    profile = artifacts / "profile"
    source_extension = Path(__file__).resolve().parents[1] / "src"
    extension = prepare_disposable_extension(artifacts, source_extension)
    executable = find_chromium_executable(args.executable)
    print(f"Artifacts: {artifacts}", flush=True)
    print(f"Extension copy: {extension}", flush=True)
    try:
        with sync_playwright() as playwright:
            launch_options = {
                "channel": "chromium",
                "headless": not args.headed,
                "viewport": {"width": 1100, "height": 800},
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            }
            if executable:
                launch_options["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile), **launch_options)
            try:
                context.set_default_timeout(30000)
                verification = LiveFlowVerification(context, artifacts, extension, profile, executable)
                verification.run()
            finally:
                context.close()
    except Exception as error:
        print(f"FAIL indexeddb live-flows Chromium verification: {error}", file=sys.stderr, flush=True)
        raise
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    print(f"PASS indexeddb live-flows real Chromium verification; evidence retained at {artifacts}", flush=True)


if __name__ == "__main__":
    main()

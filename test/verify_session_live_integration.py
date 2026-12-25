"""Real Chromium end-to-end verification for the merged session × live-tab × repository × bookmark-shadow stack.

The script copies the production `src/` tree into a disposable unpacked extension under `%TEMP%\\opencode`,
injects an isolated harness page and a no-op service worker into that copy only, and launches Chromium with a
disposable profile. The harness page imports and runs the real production modules together against real browser
APIs: IndexedDB `LogicalStore` + direct-write `LogicalRepository`, `SessionService`, `SessionEventBridge`,
`LiveTabSync` driven by real `chrome.tabs`/`chrome.windows` events, and `BookmarkGateway` + `BookmarkShadowCoordinator`
on the real `chrome.bookmarks` tree. It covers:

1. Action-time metadata commits directly before unmount and the atomic live-link detach commits before
   `chrome.tabs.remove`, with zero close-time metadata catch-up writes.
2. Startup reconciliation of surviving and missing native tabs through direct writes without legacy close markers.
3. `SessionService.switchSession` over real native tabs: protected bridge classification and removal, source unmount,
   destination mount, no zero-tab window, binding diff, and failure rollback with retry.
4. Cross-session native tab move via real `chrome.tabs.move` between windows bound to different sessions with live
   `SessionEventBridge` routing.
5. Bookmark shadow co-existence smoke with the shadow coordinator enabled then disabled: session switches and
   logical mount/unmount never call `getSubTree`, disabled mode performs zero bookmark API calls, bookmarks update
   in place and logical unmount keeps bookmark mirrors.
"""

import argparse
import faulthandler
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import traceback
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from playwright.sync_api import sync_playwright


REPO_ROOT = Path(__file__).resolve().parent.parent
TEMP_OPENCODE = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "opencode"


class FixtureHandler(SimpleHTTPRequestHandler):
    """Serves tiny deterministic local HTML pages for real native tabs (URL + title are controlled per request)."""

    def log_message(self, fmt, *args):  # noqa: A003 - keep verification output quiet
        return

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        parsed = urlparse(self.path)
        if parsed.path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        query = parse_qs(parsed.query)
        name = unquote(parsed.path.strip("/")) or "page"
        title = query.get("title", [name])[0]
        body = (
            "<!doctype html><html><head><meta charset='utf-8'>"
            f"<title>{title}</title></head>"
            f"<body><h1>{name}</h1></body></html>"
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def find_chromium_executable(explicit=None):
    """Resolve an explicit Chromium path, then prefer the installed Playwright chromium-1243 revision."""
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    local_app_data = Path(os.environ.get("LOCALAPPDATA", ""))
    direct_candidates = [
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-win64" / "chrome.exe",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-win" / "chrome.exe",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-linux" / "chrome",
        local_app_data / "ms-playwright" / "chromium-1243" / "chrome-linux64" / "chrome",
    ]
    for candidate in direct_candidates:
        if candidate.exists():
            return str(candidate)
    candidates = []
    for root in (local_app_data / "ms-playwright", TEMP_OPENCODE / "pr40-playwright"):
        if not root.exists():
            continue
        for pattern in (
            "chromium-*/chrome-win64/chrome.exe",
            "chromium-*/chrome-win/chrome.exe",
            "chromium-*/chrome-linux/chrome",
            "chromium-*/chrome-linux64/chrome",
        ):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


HARNESS_HTML = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>InfiniTabs session × live integration verification</title></head>
<body>
<script type="module" src="verify-session-live-integration-harness.js"></script>
</body>
</html>
"""

HARNESS_JS = """// Disposable isolated harness: imports the real production core modules copied into this extension.
import { LogicalStore } from './core/logical-store.js';
import { LogicalRepository } from './core/logical-repository.js';
import { SessionService } from './core/session-service.js';
import { SessionEventBridge } from './core/session-event-bridge.js';
import { LiveTabSync, LiveTabOwnership } from './core/live-tab-sync.js';
import { BookmarkGateway } from './core/bookmark-gateway.js';
import { BookmarkShadowCoordinator } from './core/bookmark-shadow.js';

window.__integrationHarness = {
    LogicalStore,
    LogicalRepository,
    SessionService,
    SessionEventBridge,
    LiveTabSync,
    LiveTabOwnership,
    BookmarkGateway,
    BookmarkShadowCoordinator
};
window.__integrationHarnessReady = true;
"""

HARNESS_BACKGROUND = """// Disposable verification extension copy: production background listeners are replaced by this no-op worker.
chrome.runtime.onInstalled.addListener(() => {});
console.log('Session x Live integration verification harness worker ready');
"""


FLOW_SCRIPT = r"""async ({ baseUrl, databaseName }) => {
    const {
        LogicalStore,
        LogicalRepository,
        SessionService,
        SessionEventBridge,
        LiveTabSync,
        BookmarkGateway,
        BookmarkShadowCoordinator
    } = window.__integrationHarness;

    const checks = [];
    const scenarios = [];
    const resultsByScenario = {};
    const check = (name, condition, detail) => {
        if (!condition) throw new Error(`CHECK FAILED: ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
        checks.push(name);
    };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const waitFor = async (condition, label, timeoutMs = 20000) => {
        const deadline = Date.now() + timeoutMs;
        let lastError = null;
        while (Date.now() < deadline) {
            try {
                const value = await condition();
                if (value) return value;
            } catch (error) {
                lastError = error;
            }
            await sleep(25);
        }
        throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
    };

    const harnessWindow = await chrome.windows.getCurrent();
    const harnessTab = await chrome.tabs.getCurrent();
    const harnessWindowId = harnessWindow.id;
    const harnessTabId = harnessTab.id;
    const expectedBridgeUrl = chrome.runtime.getURL('mru/popup.html?bridge=workspace');
    const harnessUrl = chrome.runtime.getURL('verify-session-live-integration-harness.html');

    // Real browser events are observed through the real chrome APIs. Only the harness page itself is internal here so
    // it never becomes a logical tab; production default classification would also treat it as extension-internal.
    const isInternalTab = tab => {
        const urls = [tab?.pendingUrl, tab?.url].filter(url => typeof url === 'string' && url.length > 0);
        if (urls.some(url => url === harnessUrl || url.startsWith(harnessUrl) || url === expectedBridgeUrl)) return true;
        if (urls.some(url => /^chrome-extension:\/\/[^/]+\/mru\//i.test(url))) return true;
        return false;
    };

    // Real bookmark API call accounting through a Proxy forwarding to the real chrome.bookmarks object. Every
    // function property is wrapped dynamically rather than through a fixed method allowlist so methods such as
    // search, getRecent, getTree, or removeTree cannot silently bypass the spy; non-function event objects such as
    // onCreated pass through untouched.
    const bookmarkCounts = {};
    const countedBookmarks = new Proxy({}, {
        get(_target, property) {
            const value = chrome.bookmarks[property];
            if (typeof value !== 'function') return value;
            return (...args) => {
                bookmarkCounts[property] = (bookmarkCounts[property] || 0) + 1;
                return value.apply(chrome.bookmarks, args);
            };
        }
    });
    const resetBookmarkCounts = () => { for (const key of Object.keys(bookmarkCounts)) delete bookmarkCounts[key]; };
    const bookmarkTotal = () => Object.values(bookmarkCounts).reduce((sum, value) => sum + value, 0);
    const bookmarkWrites = () => ['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (bookmarkCounts[key] || 0), 0);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: countedBookmarks } });

    const cleanBookmarkRoots = async () => {
        for (const rootId of ['1', '2', '3']) {
            let children = [];
            try { children = await chrome.bookmarks.getChildren(rootId); } catch { children = []; }
            for (const child of children) {
                try { await chrome.bookmarks.removeTree(child.id); } catch { try { await chrome.bookmarks.remove(child.id); } catch { /* already gone */ } }
            }
        }
    };
    await cleanBookmarkRoots();

    // Each scenario builds a fresh real IndexedDB database, real direct-write repository, real services and real browser windows.
    const createStack = async ({ prefix, hiddenWindow = null, useShadow = false, shadowEnabled = true }) => {
        const dbName = `${databaseName}-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        const store = new LogicalStore({ databaseName: dbName });
        let counter = 0;
        const clock = (() => { let now = 1900000000000; return () => now += 7; })();
        const repository = new LogicalRepository({
            store,
            cacheSize: 64,
            createUuid: () => `${prefix}-logical-${String(++counter).padStart(5, '0')}`,
            clock
        });
        await repository.init();
        const sessionService = new SessionService({
            chrome,
            repository,
            storage: chrome.storage.local,
            createUuid: () => `${prefix}-session-${String(++counter).padStart(5, '0')}`,
            clock: () => clock()
        });
        await sessionService.init();

        let shadowCoordinator = null;
        if (useShadow) {
            // Deterministic non-HTTP timers: shadow flush is driven explicitly by flushNow() during verification.
            const fakeTimers = {
                nextId: 1,
                scheduled: new Map(),
                setTimeout(callback) {
                    const id = this.nextId++;
                    this.scheduled.set(id, callback);
                    return id;
                },
                clearTimeout(id) { this.scheduled.delete(id); }
            };
            shadowCoordinator = new BookmarkShadowCoordinator({
                gateway,
                domain: repository,
                shadowStore: store,
                settings: { enabled: shadowEnabled },
                timers: fakeTimers,
                clock: () => clock()
            });
            await shadowCoordinator.init();
            sessionService.setBookmarkShadow(shadowCoordinator);
        }

        const sentMessages = [];
        const eventBridge = new SessionEventBridge({
            repository,
            getWindowToSession: () => sessionService.windowToSession,
            sendMessage: message => {
                sentMessages.push(structuredClone(message));
                return Promise.resolve();
            },
            chrome
        });
        sessionService.setEventBridge(eventBridge);
        const liveSync = new LiveTabSync({
            chrome,
            repository,
            getWindowSession: windowId => sessionService.getWindowSession(windowId),
            sessionService,
            isInternalTab,
            clock: () => clock(),
            ungroupSettleMs: 0,
            mountTokenTimeoutMs: 500
        });
        sessionService.setLiveSync(liveSync);

        const preexistingTabs = new Set((await chrome.tabs.query({})).map(tab => tab.id));
        eventBridge.start();
        liveSync.start();

        const waitTitles = async (windowId, titles, timeoutMs = 20000) => {
            return waitFor(async () => {
                const tabs = await chrome.tabs.query({ windowId });
                const live = [];
                for (const tab of tabs) {
                    if (tab.status === 'complete' && titles.includes(tab.title)) live.push(tab);
                }
                return live.length >= titles.length ? tabs : null;
            }, `tabs ${titles.join('|')} loaded in window ${windowId}`, timeoutMs);
        };
        const createLocalWindow = async (tabs) => {
            const first = tabs[0];
            const win = await chrome.windows.create({ url: first.url, focused: false });
            for (let index = 1; index < tabs.length; index += 1) {
                await chrome.tabs.create({ windowId: win.id, url: tabs[index].url, active: false });
            }
            await waitTitles(win.id, tabs.map(tab => tab.title));
            return win.id;
        };
        const readNodes = async () => {
            return repository.store.readAll('nodes');
        };
        const readLinks = async () => {
            return repository.store.readAll('liveLinks');
        };
        const createLogicalTab = async (sessionId, url, title, containerId = sessionId) => {
            const receipt = await repository.createTab({ sessionId, containerId, url, title });
            await receipt.materialized;
            return receipt.value;
        };
        const dispose = async ({ removeWindows = [], forceDeleteDb = true } = {}) => {
            try { liveSync.stop(); } catch { /* already stopped */ }
            try { eventBridge.stop(); } catch { /* already stopped */ }
            if (shadowCoordinator) {
                try { await shadowCoordinator.dispose(); } catch { /* already disposed */ }
            }
            for (const windowId of removeWindows) {
                try { await chrome.windows.remove(windowId); } catch { /* vanished externally */ }
            }
            store.close();
            if (forceDeleteDb) {
                await new Promise(resolve => {
                    try {
                        const request = indexedDB.deleteDatabase(dbName);
                        request.onsuccess = () => resolve();
                        request.onerror = () => resolve();
                        request.onblocked = () => resolve();
                    } catch { resolve(); }
                });
            }
        };
        return {
            dbName, store, repository, sessionService, eventBridge, liveSync, shadowCoordinator,
            sentMessages, preexistingTabs, isInternalTab, createLocalWindow, waitTitles, readNodes, readLinks, createLogicalTab, dispose, clock
        };
    };

    const runScenario = async (name, fn) => {
        const start = checks.length;
        let scenarioResult = null;
        try {
            scenarioResult = await fn();
        } finally {
            await cleanBookmarkRoots();
        }
        resultsByScenario[name] = scenarioResult;
        scenarios.push({ name, checks: checks.length - start });
    };

    // ------------------------------------------------------------------
    // Scenario 1: action-time metadata commit and atomic unmount detach before native close
    // ------------------------------------------------------------------
    await runScenario('1-action-time-unmount-atomic-real-indexeddb', async () => {
        const stack = await createStack({ prefix: 'strict' });
        const { repository, sessionService, liveSync, store } = stack;
        const session = await sessionService.createSession({ name: 'Action Time Unmount Session' });
        const startUrl = `${baseUrl}/strict-start?title=Strict%20Start`;
        const finalUrl = `${baseUrl}/strict-final?title=Strict%20Final`;
        const strictWin = await stack.createLocalWindow([{ url: startUrl, title: 'Strict Start' }]);
        const nativeTab = (await chrome.tabs.query({ windowId: strictWin }))[0];
        const logicalTab = await stack.createLogicalTab(session.sessionId, startUrl, 'Strict Start');
        const logicalId = logicalTab.logicalId;
        const attachInitial = await repository.attachLive({
            nativeTabId: nativeTab.id,
            windowId: strictWin,
            nativeGroupId: -1,
            lastKnownIndex: nativeTab.index ?? 0,
            lastKnownUrl: startUrl,
            lastKnownTitle: 'Strict Start'
        }, logicalId);
        await attachInitial.materialized;
        await sessionService.bindWindowToSession(strictWin, session.sessionId, { skipLiveSync: true });
        await liveSync.syncWindowToSession(strictWin, session.sessionId);

        const staleCapabilities = {
            commitLiveMetadataCheckpoint: typeof repository.commitLiveMetadataCheckpoint,
            clearUnmountPending: typeof repository.clearUnmountPending,
            supportsStrictUnmountCheckpoint: typeof repository.supportsStrictUnmountCheckpoint,
            materializePending: typeof repository.materializePending,
            replaceLiveLinks: typeof repository.replaceLiveLinks
        };
        check('repository exposes no legacy close-time checkpoint or materialization APIs',
            staleCapabilities.commitLiveMetadataCheckpoint === 'undefined'
            && staleCapabilities.clearUnmountPending === 'undefined'
            && staleCapabilities.supportsStrictUnmountCheckpoint === 'undefined'
            && staleCapabilities.materializePending === 'undefined', staleCapabilities);

        // Navigation event commits metadata directly at action time (no close/unmount checkpoint involved).
        const order = [];
        await chrome.tabs.update(nativeTab.id, { url: finalUrl });
        await waitFor(async () => {
            const node = await store.read('nodes', logicalId);
            const link = await store.read('liveLinks', nativeTab.id);
            return node && node.url === finalUrl && node.title === 'Strict Final'
                && link && link.lastPersistedUrl === finalUrl && link.lastPersistedTitle === 'Strict Final';
        }, 'metadata action-time commit reflected in primary records');
        order.push('metadata-committed');
        const committedNode = await store.read('nodes', logicalId);
        const committedLink = await store.read('liveLinks', nativeTab.id);
        check('action-time metadata updates node and live link together',
            committedNode.url === finalUrl && committedNode.title === 'Strict Final'
            && committedLink.lastKnownUrl === finalUrl && committedLink.lastPersistedTitle === 'Strict Final'
            && !Object.prototype.hasOwnProperty.call(committedLink, 'unmountPending'), { committedNode, committedLink });

        // Count real IndexedDB transactions during unmount only.
        const originalRunTransaction = store.runTransaction.bind(store);
        const writesDuringUnmount = [];
        store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
            const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
            const entry = { names, mode, durability: options?.durability ?? 'default', committed: false };
            try {
                const result = await originalRunTransaction(storeNames, mode, scopeFn, options);
                entry.committed = true;
                return result;
            } finally {
                writesDuringUnmount.push(entry);
            }
        };
        const originalBatchDetach = repository.detachLiveLinks.bind(repository);
        repository.detachLiveLinks = async entries => {
            const receipt = await originalBatchDetach(entries);
            const rawLink = await store.read('liveLinks', nativeTab.id);
            check('detach transaction is committed before tabs.remove', rawLink === undefined, rawLink);
            order.push('detach-committed');
            return receipt;
        };
        const originalRemove = chrome.tabs.remove.bind(chrome.tabs);
        let removeObserved = false;
        let rowAtRemove = 'not-observed';
        chrome.tabs.remove = async (...args) => {
            if (!removeObserved) {
                removeObserved = true;
                rowAtRemove = (await store.read('liveLinks', nativeTab.id)) ?? null;
                order.push('tabs.remove');
            }
            return originalRemove(...args);
        };
        let unmountResult;
        let unmountError = null;
        try {
            unmountResult = await liveSync.unmountLogicalIds([logicalId]);
        } catch (error) {
            unmountError = String(error && error.stack || error);
            throw error;
        } finally {
            chrome.tabs.remove = originalRemove;
            repository.detachLiveLinks = originalBatchDetach;
            store.runTransaction = originalRunTransaction;
        }
        check('unmount succeeds and reports exact logical id', unmountResult.unmountedIds.includes(logicalId) && unmountResult.failedIds.length === 0, { unmountResult, unmountError });
        check('unmount commits detach before native close with no close-time metadata catch-up',
            order.join('>') === 'metadata-committed>detach-committed>tabs.remove' && rowAtRemove === null, { order, rowAtRemove });
        check('unmount uses exactly one strict primary liveLinks-only transaction',
            writesDuringUnmount.length === 1
            && writesDuringUnmount[0].mode === 'readwrite'
            && writesDuringUnmount[0].durability === 'strict'
            && writesDuringUnmount[0].committed === true
            && writesDuringUnmount[0].names.join(',') === 'liveLinks'
            && !writesDuringUnmount.some(entry => entry.names.includes('opJournal') || entry.names.includes('nodes') || entry.names.includes('exportOutbox')),
            writesDuringUnmount);
        const survivingNodes = await stack.readNodes();
        const survivingLinks = await stack.readLinks();
        const nodeAfter = survivingNodes.find(entry => entry.logicalId === logicalId);
        check('unmounted logical node keeps committed action-time metadata and revision unchanged',
            Boolean(nodeAfter) && nodeAfter.url === finalUrl && nodeAfter.title === 'Strict Final'
            && nodeAfter.revision === committedNode.revision, nodeAfter);
        check('unmounted live link detached and no legacy markers ever stored',
            survivingLinks.every(entry => entry.nativeTabId !== nativeTab.id)
            && !survivingLinks.some(entry => Object.prototype.hasOwnProperty.call(entry, 'unmountPending')), survivingLinks);
        await stack.dispose({ removeWindows: [strictWin] });
        return { unmountResult, order, writesDuringUnmount };
    });

    // ------------------------------------------------------------------
    // Scenario 2: startup reconciliation refreshes committed metadata directly without legacy marker clearing
    // ------------------------------------------------------------------
    await runScenario('2-startup-reconciliation-direct-writes-real-tabs', async () => {
        const stack = await createStack({ prefix: 'startup' });
        const { repository, sessionService, store, liveSync } = stack;
        const session = await sessionService.createSession({ name: 'Startup Recovery Session' });
        const startWin = await stack.createLocalWindow([
            { url: `${baseUrl}/survive-a?title=Survive%20A`, title: 'Survive A' },
            { url: `${baseUrl}/vanish-b?title=Vanish%20B`, title: 'Vanish B' }
        ]);
        const tabs = await chrome.tabs.query({ windowId: startWin });
        const surviveTab = tabs.find(tab => tab.title === 'Survive A');
        const vanishTab = tabs.find(tab => tab.title === 'Vanish B');
        const nodeA = await stack.createLogicalTab(session.sessionId, surviveTab.url, 'Survive A');
        const nodeB = await stack.createLogicalTab(session.sessionId, vanishTab.url, 'Vanish B');
        const attachA = await repository.attachLive({ nativeTabId: surviveTab.id, windowId: startWin, nativeGroupId: -1, lastKnownIndex: surviveTab.index ?? 0, lastKnownUrl: surviveTab.url, lastKnownTitle: 'Survive A' }, nodeA.logicalId);
        await attachA.materialized;
        const attachB = await repository.attachLive({ nativeTabId: vanishTab.id, windowId: startWin, nativeGroupId: -1, lastKnownIndex: vanishTab.index ?? 0, lastKnownUrl: vanishTab.url, lastKnownTitle: 'Vanish B' }, nodeB.logicalId);
        await attachB.materialized;
        const seeded = await stack.readLinks();
        check('seeded live links contain no legacy unmount marker',
            seeded.length === 2 && seeded.every(link => !Object.prototype.hasOwnProperty.call(link, 'unmountPending')), seeded);

        // Simulate missed events while the worker was suspended: surviving native tab navigates, other tab is closed.
        stack.liveSync.stop();
        const updatedUrl = `${baseUrl}/survive-updated?title=Survive%20Updated`;
        await chrome.tabs.update(surviveTab.id, { url: updatedUrl });
        await waitFor(async () => {
            const native = await chrome.tabs.get(surviveTab.id);
            return native.title === 'Survive Updated';
        }, 'surviving native tab loaded updated page while listeners stopped');
        await chrome.tabs.remove(vanishTab.id);

        const originalRunTransaction = store.runTransaction.bind(store);
        const syncWrites = [];
        store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
            const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
            const entry = { names, mode, durability: options?.durability ?? 'default', committed: false };
            try {
                const result = await originalRunTransaction(storeNames, mode, scopeFn, options);
                entry.committed = true;
                return result;
            } finally {
                syncWrites.push(entry);
            }
        };
        stack.liveSync.start();
        let syncResult;
        try {
            syncResult = await liveSync.syncWindowToSession(startWin, session.sessionId);
        } finally {
            store.runTransaction = originalRunTransaction;
        }
        const recovered = await stack.readLinks();
        const linkA = recovered.find(link => link.nativeTabId === surviveTab.id);
        const linkB = recovered.find(link => link.nativeTabId === vanishTab.id);
        check('startup reconciliation attaches surviving tab and links it to refreshed committed metadata',
            syncResult.attached >= 1 && Boolean(linkA) && linkA.logicalId === nodeA.logicalId
            && linkA.lastKnownUrl === updatedUrl && linkA.lastPersistedUrl === updatedUrl
            && linkA.lastKnownTitle === 'Survive Updated' && linkA.lastPersistedTitle === 'Survive Updated'
            && !Object.prototype.hasOwnProperty.call(linkA, 'unmountPending'), { syncResult, linkA });
        check('startup reconciliation removes missing native tab link without deleting logical node', !linkB, recovered);
        const nodes = await stack.readNodes();
        check('closed native tab logical record survives with URL intact',
            nodes.some(node => node.logicalId === nodeB.logicalId && node.url === vanishTab.url), nodes);
        check('surviving tab logical record refreshed once without duplicate',
            nodes.filter(node => node.title === 'Survive Updated').length === 1
            && nodes.some(node => node.logicalId === nodeA.logicalId && node.url === updatedUrl), nodes);
        check('reconciliation writes only direct primary-store transactions with no opJournal or legacy marker writes',
            syncWrites.length >= 1 && syncWrites.every(entry => entry.committed && !entry.names.includes('opJournal'))
            && syncWrites.some(entry => entry.names.includes('nodes') && entry.names.includes('liveLinks') && entry.names.includes('exportOutbox'))
            && syncWrites.some(entry => entry.names.includes('liveLinks') && entry.names.length === 1), syncWrites);
        await stack.dispose({ removeWindows: [startWin] });
        return { syncResult, syncWrites };
    });

    // ------------------------------------------------------------------
    // Scenario 3: switchSession bridge safety, real unmount/mount and routing
    // ------------------------------------------------------------------
    await runScenario('3-session-switch-real-live-tabs', async () => {
        const stack = await createStack({ prefix: 'switch' });
        const { repository, sessionService, liveSync, eventBridge } = stack;
        const sessionA = await sessionService.createSession({ name: 'Switch Session A' });
        const sessionB = await sessionService.createSession({ name: 'Switch Session B' });
        const b1 = await stack.createLogicalTab(sessionB.sessionId, `${baseUrl}/b-one?title=B%20One`, 'B One');
        const b2 = await stack.createLogicalTab(sessionB.sessionId, `${baseUrl}/b-two?title=B%20Two`, 'B Two');
        const lastActive = await repository.updateSessionMeta(sessionB.sessionId, { lastActiveLogicalId: b2.logicalId });
        await lastActive.materialized;
        const switchWin = await stack.createLocalWindow([
            { url: `${baseUrl}/a-one?title=A%20One`, title: 'A One' },
            { url: `${baseUrl}/a-two?title=A%20Two`, title: 'A Two' },
            { url: `${baseUrl}/a-three?title=A%20Three`, title: 'A Three' }
        ]);
        await sessionService.bindWindowToSession(switchWin, sessionA.sessionId);
        await waitFor(async () => (await repository.getLiveLinksForWindow(switchWin)).length === 3, 'session A tabs imported');
        const sourceTabIds = (await chrome.tabs.query({ windowId: switchWin })).map(tab => tab.id);

        // Observe bridge classification without stubbing production logic: wrap tabs.create only to capture the tab handed to onCreated.
        const bridgeObservations = [];
        const originalCreate = chrome.tabs.create.bind(chrome.tabs);
        chrome.tabs.create = async (props = {}) => {
            const tab = await originalCreate(props);
            if (props.url === expectedBridgeUrl) {
                bridgeObservations.push({ tabId: tab.id, internal: liveSync.isInternalTab(tab), protectedService: sessionService.isProtectedBridgeTab(tab.id) });
            }
            return tab;
        };
        // Observe tab counts on every real removal to prove the window never drops to zero native tabs.
        const removeSamples = [];
        const removeCalls = [];
        const originalRemove = chrome.tabs.remove.bind(chrome.tabs);
        chrome.tabs.remove = async (tabIds, ...rest) => {
            const ids = Array.isArray(tabIds) ? [...tabIds] : [tabIds];
            removeCalls.push(ids);
            for (const tabId of ids) {
                let before = null;
                let windowId = null;
                try { const tab = await chrome.tabs.get(tabId); windowId = tab.windowId; before = (await chrome.tabs.query({ windowId })).length; } catch { /* already gone */ }
                removeSamples.push({ tabId, windowId, before });
            }
            return originalRemove(tabIds, ...rest);
        };
        const originalUpdateTabMeta = repository.updateTabMetadata.bind(repository);
        let switchResult;
        try {
            switchResult = await sessionService.switchSession(switchWin, sessionB.sessionId);
        } finally {
            chrome.tabs.create = originalCreate;
            chrome.tabs.remove = originalRemove;
        }
        // Session switching returns once the target live tab is created/attached; its HTTP document may still be
        // loading, so wait for the mounted fixture title before snapshotting final native URLs.
        await stack.waitTitles(switchWin, ['B Two']);
        const finalTabs = await chrome.tabs.query({ windowId: switchWin });
        const linksAfter = await stack.readLinks();
        const nodesAfter = await stack.readNodes();
        const sessionBNodes = nodesAfter.filter(node => node.sessionId === sessionB.sessionId);
        const sessionANodes = nodesAfter.filter(node => node.sessionId === sessionA.sessionId);
        check('switch created and classified one bridge internal', bridgeObservations.length === 1 && bridgeObservations[0].internal === true, bridgeObservations);
        check('switch closed the bridge and released protection', switchResult.bridgeClosed === true
            && sessionService.protectedBridgeTabIds.size === 0 && liveSync.protectedTabIds.size === 0
            && !finalTabs.some(tab => tab.id === switchResult.bridgeTabId || tab.url === expectedBridgeUrl), { switchResult, finalTabs: finalTabs.map(tab => tab.url) });
        check('switch mounted session B lastActive logical tab', switchResult.mountedLogicalId === b2.logicalId
            && finalTabs.some(tab => tab.url === `${baseUrl}/b-two?title=B%20Two`),
            { switchResult, expectedLogicalId: b2.logicalId, finalTabs: finalTabs.map(tab => ({ id: tab.id, url: tab.url, pendingUrl: tab.pendingUrl, status: tab.status })) });
        check('switch closed all source native tabs in one remove call', removeCalls.some(ids => ids.length === sourceTabIds.length && sourceTabIds.every(tabId => ids.includes(tabId))), { removeCalls, sourceTabIds });
        check('switch left window with a surviving native tab and observed target removals', finalTabs.length >= 1
            && removeSamples.some(sample => sample.windowId === switchWin && Number.isSafeInteger(sample.before) && sample.before >= 2)
            && removeSamples.every(sample => sample.windowId !== null && Number.isSafeInteger(sample.before) && sample.before >= 2), { removeSamples, finalTabs: finalTabs.length });
        check('session B target link carries destination window/session', linksAfter.some(link => link.logicalId === b2.logicalId && link.windowId === switchWin && link.sessionId === sessionB.sessionId), linksAfter);
        check('source logical records retained in storage', sessionANodes.length === 3 && sessionANodes.every(node => node.url.startsWith(`${baseUrl}/a-`)), sessionANodes);
        check('saved unmounted session B tab stays unmounted logical', sessionBNodes.length === 2 && sessionBNodes.some(node => node.logicalId === b1.logicalId), sessionBNodes);
        check('bridge never imported as logical node', !nodesAfter.some(node => /mru\/popup\.html/.test(node.url || '')), nodesAfter);
        const stored = await chrome.storage.local.get(['windowToSession']);
        check('binding persisted to window 1 for session B', stored.windowToSession && stored.windowToSession[String(switchWin)] === sessionB.sessionId
            && sessionService.getWindowSession(switchWin) === sessionB.sessionId, stored);

        // Live delta routing after the switch: session B update reaches window 1; session A does not.
        stack.sentMessages.length = 0;
        const updateB = await repository.updateTabMetadata(b2.logicalId, { title: 'B Two Updated' });
        await updateB.materialized;
        check('session B delta routed to window 1', stack.sentMessages.some(message => message.type === 'LOGICAL_NODES_CHANGED' && message.windowId === switchWin && message.sessionId === sessionB.sessionId), stack.sentMessages);
        stack.sentMessages.length = 0;
        const updateA = await originalUpdateTabMeta(sessionANodes[0].logicalId, { title: 'A One Updated' });
        await updateA.materialized;
        check('session A delta no longer routed to window 1', !stack.sentMessages.some(message => message.type === 'LOGICAL_NODES_CHANGED' && message.windowId === switchWin && message.sessionId === sessionA.sessionId), stack.sentMessages);

        await stack.dispose({ removeWindows: [switchWin] });
        return { switchResult, bridgeObservations, removeSamples, finalTabUrls: finalTabs.map(tab => tab.url) };
    });

    // ------------------------------------------------------------------
    // Scenario 4: real native cross-window move between sessions bound to different sessions
    // ------------------------------------------------------------------
    await runScenario('4-cross-session-native-move-real-tabs-move', async () => {
        const stack = await createStack({ prefix: 'move' });
        const { repository, sessionService } = stack;
        const sessionA = await sessionService.createSession({ name: 'Move Session A' });
        const sessionB = await sessionService.createSession({ name: 'Move Session B' });
        const winA = await stack.createLocalWindow([
            { url: `${baseUrl}/move-a?title=Move%20A`, title: 'Move A' },
            { url: `${baseUrl}/stay-a?title=Stay%20A`, title: 'Stay A' }
        ]);
        const winB = await stack.createLocalWindow([{ url: `${baseUrl}/b-home?title=B%20Home`, title: 'B Home' }]);
        await sessionService.bindWindowToSession(winA, sessionA.sessionId);
        await sessionService.bindWindowToSession(winB, sessionB.sessionId);
        await waitFor(async () => (await repository.getLiveLinksForWindow(winA)).length === 2 && (await repository.getLiveLinksForWindow(winB)).length === 1, 'move initial links');
        const tabsA = await chrome.tabs.query({ windowId: winA });
        const movingTab = tabsA.find(tab => tab.title === 'Move A');
        const movingLogicalId = repository.liveByNativeTabId.get(movingTab.id);
        // Reassignment visibility: SessionService.init() replaces windowToSession; the bridge must still see both windows.
        await sessionService.init();
        check('bridge sees reassigned windowToSession after init', stack.eventBridge.getWindowToSession() === sessionService.windowToSession
            && stack.eventBridge.getWindowToSession()[String(winA)] === sessionA.sessionId
            && stack.eventBridge.getWindowToSession()[String(winB)] === sessionB.sessionId, stack.eventBridge.getWindowToSession());

        stack.sentMessages.length = 0;
        await chrome.tabs.move(movingTab.id, { windowId: winB, index: 1 });
        await waitFor(async () => {
            const node = await repository.getNode(movingLogicalId);
            const links = await repository.getLiveLinksForLogical(movingLogicalId);
            return node && node.sessionId === sessionB.sessionId && links.some(link => link.windowId === winB);
        }, 'native move migrates logical node into session B', 20000);
        await sleep(150);
        const nodes = await stack.readNodes();
        const links = await stack.readLinks();
        const movedNode = nodes.find(node => node.logicalId === movingLogicalId);
        const movedLink = links.find(link => link.nativeTabId === movingTab.id);
        check('moved logical node migrated to session B without duplicate', movedNode && movedNode.sessionId === sessionB.sessionId && movedNode.containerId === sessionB.sessionId
            && nodes.filter(node => node.url === movingTab.url).length === 1, { movedNode, nodes });
        check('moved live link updates window and session', movedLink && movedLink.windowId === winB && movedLink.sessionId === sessionB.sessionId, movedLink);
        check('native tabs moved across real windows', (await chrome.tabs.query({ windowId: winB })).some(tab => tab.id === movingTab.id)
            && !(await chrome.tabs.query({ windowId: winA })).some(tab => tab.id === movingTab.id));
        const destinationDelta = stack.sentMessages.find(message => message.type === 'LOGICAL_NODES_CHANGED' && message.windowId === winB && message.sessionId === sessionB.sessionId && message.moved.some(entry => entry.logicalId === movingLogicalId));
        const sourceDelta = stack.sentMessages.find(message => message.type === 'LOGICAL_NODES_CHANGED' && message.windowId === winA && message.sessionId === sessionA.sessionId && message.crossSessionMoveOut === true);
        check('destination window receives moved/upsert delta', Boolean(destinationDelta) && destinationDelta.upserts.some(entry => entry.logicalId === movingLogicalId), stack.sentMessages);
        check('source window receives crossSessionMoveOut removal delta', Boolean(sourceDelta) && sourceDelta.deleted.some(entry => entry.logicalId === movingLogicalId), stack.sentMessages);
        check('session bindings unchanged by native move', sessionService.getWindowSession(winA) === sessionA.sessionId && sessionService.getWindowSession(winB) === sessionB.sessionId);
        await stack.dispose({ removeWindows: [winA, winB] });
        return { movingLogicalId, winA, winB, sentTypes: stack.sentMessages.map(message => ({ windowId: message.windowId, sessionId: message.sessionId, cross: Boolean(message.crossSessionMoveOut) })) };
    });

    // ------------------------------------------------------------------
    // Scenario 5: BookmarkShadowCoordinator co-existence smoke (enabled then disabled)
    // ------------------------------------------------------------------
    await runScenario('5-bookmark-shadow-coexistence-enabled-then-disabled', async () => {
        await cleanBookmarkRoots();
        const stack = await createStack({ prefix: 'shadow', useShadow: true, shadowEnabled: true });
        const { repository, sessionService, liveSync, shadowCoordinator } = stack;
        const sessionA = await sessionService.createSession({ name: 'Shadow A' });
        const sessionB = await sessionService.createSession({ name: 'Shadow B' });
        const shadowWinA = await stack.createLocalWindow([
            { url: `${baseUrl}/shadow-a1?title=Shadow%20A1`, title: 'Shadow A1' },
            { url: `${baseUrl}/shadow-a2?title=Shadow%20A2`, title: 'Shadow A2' }
        ]);
        // window B starts empty (harness window itself is the only native tab there); use a saved session B tab so switch mounts it.
        const bTarget = await stack.createLogicalTab(sessionB.sessionId, `${baseUrl}/shadow-b1?title=Shadow%20B1`, 'Shadow B1');
        const lastActiveB = await repository.updateSessionMeta(sessionB.sessionId, { lastActiveLogicalId: bTarget.logicalId });
        await lastActiveB.materialized;
        await sessionService.bindWindowToSession(shadowWinA, sessionA.sessionId);
        await waitFor(async () => (await repository.getLiveLinksForWindow(shadowWinA)).length === 2, 'shadow session A links');
        const linkA1 = (await repository.getLiveLinksForWindow(shadowWinA)).find(entry => entry.lastKnownTitle === 'Shadow A1');
        const linkA2 = (await repository.getLiveLinksForWindow(shadowWinA)).find(entry => entry.lastKnownTitle === 'Shadow A2');

        // First clean flush mirrors sessions and tabs under InfiniTabs Sessions.
        const initialStatus = await shadowCoordinator.flushNow();
        check('initial shadow flush clean with zero pending', initialStatus.lastError === null && initialStatus.pendingOutboxCount === 0, initialStatus);
        const rootFolders = (await chrome.bookmarks.getChildren('1')).filter(node => node.url == null && node.title === 'InfiniTabs Sessions');
        check('real bookmarks contain InfiniTabs Sessions root', rootFolders.length === 1, rootFolders);
        const rootId = rootFolders[0].id;
        const sessionFolders = await chrome.bookmarks.getChildren(rootId);
        check('sessions mirrored as bookmark folders', sessionFolders.length === 2 && sessionFolders.some(folder => folder.title === 'Shadow A') && sessionFolders.some(folder => folder.title === 'Shadow B'), sessionFolders);
        const shadowLinksBefore = await stack.store.readAll('shadowLinks');
        const bookmarkByLogical = new Map(shadowLinksBefore.map(entry => [entry.logicalId, entry.bookmarkId]));
        const a1BookmarkBefore = bookmarkByLogical.get(linkA1.logicalId);
        check('both live tabs mirrored with bookmark IDs', Boolean(a1BookmarkBefore) && Boolean(bookmarkByLogical.get(linkA2.logicalId)), shadowLinksBefore);
        // Positive control: the enabled phase must have really gone through the counting spy so the later disabled
        // zero-call assertions cannot pass vacuously if the spy ever missed bookmark methods.
        check('enabled shadow phase performed real bookmark calls and writes (positive control)', bookmarkTotal() > 0 && bookmarkWrites() > 0, bookmarkCounts);

        // Ordinary switch/unmount/mount must not call getSubTree.
        resetBookmarkCounts();
        const switched = await sessionService.switchSession(shadowWinA, sessionB.sessionId);
        await stack.readLinks();
        check('switch over shadow-enabled stack succeeded', switched.sessionId === sessionB.sessionId && switched.mountedLogicalId === bTarget.logicalId, switched);
        check('switch issued zero getSubTree calls', (bookmarkCounts.getSubTree || 0) === 0, bookmarkCounts);
        const unmountedUrl = `${baseUrl}/shadow-unmounted?title=Shadow%20Unmounted`;
        const unmountTargetTab = await chrome.tabs.create({ windowId: shadowWinA, url: unmountedUrl, active: false });
        await waitFor(async () => {
            const mapped = repository.liveByNativeTabId.get(unmountTargetTab.id);
            return mapped && (await repository.getNode(mapped))?.title === 'Shadow Unmounted';
        }, 'new live tab imported for unmount smoke', 20000);
        const unmountLogicalId = repository.liveByNativeTabId.get(unmountTargetTab.id);
        const unmountNode = await repository.getNode(unmountLogicalId);
        const flushBeforeUnmount = await shadowCoordinator.flushNow();
        check('flush mirrors the newly created live tab', flushBeforeUnmount.lastError === null, flushBeforeUnmount);
        const linksWithNewTab = await stack.store.readAll('shadowLinks');
        const unmountBookmarkId = linksWithNewTab.find(entry => entry.logicalId === unmountLogicalId)?.bookmarkId;
        check('unmount target has a real bookmark mirror before unmount', Boolean(unmountBookmarkId), linksWithNewTab);

        resetBookmarkCounts();
        const unmountResult = await liveSync.unmountLogicalIds([unmountLogicalId]);
        await stack.readLinks();
        check('logical unmount succeeded over shadow-enabled stack', unmountResult.unmountedIds.includes(unmountLogicalId) && unmountResult.failedIds.length === 0, unmountResult);
        check('unmount issued zero getSubTree calls', (bookmarkCounts.getSubTree || 0) === 0, bookmarkCounts);
        // Navigate a live tab and remount the unmounted tab: also zero getSubTree.
        const liveTabAfterSwitch = (await repository.getLiveLinksForWindow(shadowWinA))[0];
        const navUrl = `${baseUrl}/shadow-navigated?title=Shadow%20Navigated`;
        await chrome.tabs.update(liveTabAfterSwitch.nativeTabId, { url: navUrl });
        await stack.waitTitles(shadowWinA, ['Shadow Navigated']);
        await waitFor(async () => (await repository.getNode(liveTabAfterSwitch.logicalId))?.url === navUrl, 'shadow navigation metadata updated');
        const remount = await liveSync.focusOrMountLogicalTab(shadowWinA, unmountLogicalId);
        await stack.readLinks();
        check('remount over shadow-enabled stack succeeded', remount.action === 'mounted' || remount.action === 'focused', remount);
        check('remount issued zero getSubTree calls', (bookmarkCounts.getSubTree || 0) === 0, bookmarkCounts);

        // Shadow flush after navigation/mount updates bookmarks in place and keeps bookmark mirror for unmounted logical tab.
        const flushAfter = await shadowCoordinator.flushNow();
        check('post-activity shadow flush clean', flushAfter.lastError === null && flushAfter.pendingOutboxCount === 0, flushAfter);
        const allNodes = await stack.readNodes();
        const allLinks = await stack.readLinks();
        const navNode = allNodes.find(node => node.logicalId === liveTabAfterSwitch.logicalId);
        const navShadowLink = (await stack.store.readAll('shadowLinks')).find(entry => entry.logicalId === liveTabAfterSwitch.logicalId);
        const navBookmark = (await chrome.bookmarks.get(navShadowLink.bookmarkId))[0];
        check('navigated logical tab bookmark updated in place', navBookmark.id === navShadowLink.bookmarkId && navBookmark.url === navNode.url && navBookmark.title === navNode.title, { navBookmark, navNode });
        const unmountNodeAfter = allNodes.find(node => node.logicalId === unmountLogicalId);
        const unmountShadowLink = (await stack.store.readAll('shadowLinks')).find(entry => entry.logicalId === unmountLogicalId);
        check('unmounted logical tab still exists logically with bookmark mirror', Boolean(unmountNodeAfter) && unmountNodeAfter.url === unmountNode.url
            && Boolean(unmountShadowLink) && unmountShadowLink.bookmarkId === unmountBookmarkId, { unmountNodeAfter, unmountShadowLink });
        const mirrorStillExists = await chrome.bookmarks.get(unmountBookmarkId).then(entries => entries.length > 0).catch(() => false);
        check('unmount does not delete the bookmark mirror', mirrorStillExists);
        const sessionA1Shadow = (await stack.store.readAll('shadowLinks')).find(entry => entry.logicalId === linkA1.logicalId);
        const a1BookmarkStill = await chrome.bookmarks.get(a1BookmarkBefore).then(entries => entries.length > 0).catch(() => false);
        check('session A unmounted tabs keep their bookmark mirrors with stable IDs', a1BookmarkStill && sessionA1Shadow && sessionA1Shadow.bookmarkId === a1BookmarkBefore, { sessionA1Shadow, a1BookmarkBefore });

        // Close enabled stack, then run a disabled shadow stack that must make ZERO bookmark API calls of any type.
        await stack.dispose({ removeWindows: [shadowWinA] });
        await cleanBookmarkRoots();
        const disabledStack = await createStack({ prefix: 'shadow-off', useShadow: true, shadowEnabled: false });
        // Reset after coordinator init and count every disabled session lifecycle/switch/unmount/remount operation.
        resetBookmarkCounts();
        const disabledSessionA = await disabledStack.sessionService.createSession({ name: 'Shadow Disabled A' });
        const disabledSessionB = await disabledStack.sessionService.createSession({ name: 'Shadow Disabled B' });
        const disabledTarget = await disabledStack.createLogicalTab(disabledSessionB.sessionId, `${baseUrl}/shadow-off-b?title=Shadow%20Off%20B`, 'Shadow Off B');
        const disabledActive = await disabledStack.repository.updateSessionMeta(disabledSessionB.sessionId, { lastActiveLogicalId: disabledTarget.logicalId });
        await disabledActive.materialized;
        const disabledWin = await disabledStack.createLocalWindow([{ url: `${baseUrl}/shadow-off-a?title=Shadow%20Off%20A`, title: 'Shadow Off A' }]);
        await disabledStack.sessionService.bindWindowToSession(disabledWin, disabledSessionA.sessionId);
        await waitFor(async () => (await disabledStack.repository.getLiveLinksForWindow(disabledWin)).length === 1, 'disabled session A link');
        await sleep(60);
        const disabledSwitched = await disabledStack.sessionService.switchSession(disabledWin, disabledSessionB.sessionId);
        check('disabled shadow switch succeeded', disabledSwitched.sessionId === disabledSessionB.sessionId && disabledSwitched.mountedLogicalId === disabledTarget.logicalId, disabledSwitched);
        const disabledExtra = await chrome.tabs.create({ windowId: disabledWin, url: `${baseUrl}/shadow-off-extra?title=Shadow%20Off%20Extra`, active: false });
        await waitFor(async () => {
            const mapped = disabledStack.repository.liveByNativeTabId.get(disabledExtra.id);
            return mapped && (await disabledStack.repository.getNode(mapped))?.title === 'Shadow Off Extra';
        }, 'disabled shadow extra tab imported', 20000);
        const disabledUnmountId = disabledStack.repository.liveByNativeTabId.get(disabledExtra.id);
        await disabledStack.liveSync.unmountLogicalIds([disabledUnmountId]);
        await disabledStack.liveSync.focusOrMountLogicalTab(disabledWin, disabledUnmountId);
        await sleep(120);
        check('disabled shadow performed ZERO bookmark API calls of every method', bookmarkTotal() === 0
            && Object.values(bookmarkCounts).every(count => count === 0), bookmarkCounts);
        await disabledStack.dispose({ removeWindows: [disabledWin] });
        return { bookmarkCounts };
    });

    // ------------------------------------------------------------------
    // Scenario 6: failed native close repairs the live link through action-time attach without legacy marker writes
    // ------------------------------------------------------------------
    await runScenario('6-failed-native-close-repairs-link-directly', async () => {
        const stack = await createStack({ prefix: 'closefail' });
        const { repository, sessionService, liveSync, store } = stack;
        const session = await sessionService.createSession({ name: 'Close Failure Session' });
        const closeFailUrl = `${baseUrl}/close-fail?title=Close%20Fail`;
        const closeWin = await stack.createLocalWindow([{ url: closeFailUrl, title: 'Close Fail' }]);
        const nativeTab = (await chrome.tabs.query({ windowId: closeWin }))[0];
        const logicalNode = await stack.createLogicalTab(session.sessionId, closeFailUrl, 'Close Fail');
        const attach = await repository.attachLive({
            nativeTabId: nativeTab.id,
            windowId: closeWin,
            nativeGroupId: -1,
            lastKnownIndex: nativeTab.index ?? 0,
            lastKnownUrl: closeFailUrl,
            lastKnownTitle: 'Close Fail'
        }, logicalNode.logicalId);
        await attach.materialized;
        await sessionService.bindWindowToSession(closeWin, session.sessionId, { skipLiveSync: true });
        await liveSync.syncWindowToSession(closeWin, session.sessionId);

        const legacyApis = {
            clearUnmountPending: typeof repository.clearUnmountPending,
            commitLiveMetadataCheckpoint: typeof repository.commitLiveMetadataCheckpoint,
            materializePending: typeof repository.materializePending
        };
        check('failed-close scenario starts without legacy checkpoint APIs',
            legacyApis.clearUnmountPending === 'undefined'
            && legacyApis.commitLiveMetadataCheckpoint === 'undefined'
            && legacyApis.materializePending === 'undefined', legacyApis);

        const originalRunTransaction = store.runTransaction.bind(store);
        const writesDuringUnmount = [];
        store.runTransaction = async (storeNames, mode, scopeFn, options = {}) => {
            const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
            const entry = { names, mode, durability: options?.durability ?? 'default', committed: false };
            try {
                const result = await originalRunTransaction(storeNames, mode, scopeFn, options);
                entry.committed = true;
                return result;
            } finally {
                writesDuringUnmount.push(entry);
            }
        };
        // Only tabs.remove rejects once; detachment and failure repair use the real repository direct transactions.
        const originalRemove = chrome.tabs.remove.bind(chrome.tabs);
        let failOnce = true;
        chrome.tabs.remove = async (...args) => {
            if (failOnce) {
                failOnce = false;
                throw new Error('Injected native close failure');
            }
            return originalRemove(...args);
        };
        let unmountResult;
        try {
            unmountResult = await liveSync.unmountLogicalIds([logicalNode.logicalId]);
        } finally {
            chrome.tabs.remove = originalRemove;
            store.runTransaction = originalRunTransaction;
        }
        const links = await stack.readLinks();
        const nodes = await stack.readNodes();
        check('failed native close reports failedIds and keeps logical node',
            unmountResult.unmountedIds.length === 0
            && unmountResult.failedIds.includes(logicalNode.logicalId)
            && nodes.some(node => node.logicalId === logicalNode.logicalId), { unmountResult, nodes });
        const repairedLink = links.find(link => link.nativeTabId === nativeTab.id);
        check('failed native close repairs the live link directly with no legacy unmount marker',
            Boolean(repairedLink) && repairedLink.logicalId === logicalNode.logicalId
            && !Object.prototype.hasOwnProperty.call(repairedLink, 'unmountPending'), { links, repairedLink });
        check('failed native close writes one detach and one repair transaction with no metadata catch-up',
            writesDuringUnmount.length === 2
            && writesDuringUnmount.every(entry => entry.committed && entry.names.join(',') === 'liveLinks' && entry.durability === 'strict')
            && !writesDuringUnmount.some(entry => entry.names.includes('nodes') || entry.names.includes('exportOutbox') || entry.names.includes('opJournal')),
            writesDuringUnmount);
        check('failed native close keeps the native tab open',
            (await chrome.tabs.get(nativeTab.id).then(() => true).catch(() => false))
            && (await chrome.tabs.query({ windowId: closeWin })).some(tab => tab.id === nativeTab.id));
        const syncResult = await liveSync.syncWindowToSession(closeWin, session.sessionId);
        const finalLinks = await stack.readLinks();
        const finalNodes = await stack.readNodes();
        check('later sync attaches surviving repaired tab once without creating duplicate node',
            syncResult.created === 0 && syncResult.attached >= 1
            && finalNodes.filter(node => node.url === closeFailUrl).length === 1
            && finalLinks.filter(link => link.nativeTabId === nativeTab.id && !Object.prototype.hasOwnProperty.call(link, 'unmountPending')).length === 1,
            { syncResult, finalLinks, finalNodes });
        await stack.dispose({ removeWindows: [closeWin] });
        return { unmountResult, writesDuringUnmount, syncResult };
    });

    // ------------------------------------------------------------------
    // Scenario 7: switchSession target mount failure rollback and retry with real live tabs
    // ------------------------------------------------------------------
    await runScenario('7-session-switch-failure-rollback-and-retry', async () => {
        const stack = await createStack({ prefix: 'switchfail' });
        const { repository, sessionService, liveSync } = stack;
        const sessionA = await sessionService.createSession({ name: 'Switch Fail A' });
        const sessionB = await sessionService.createSession({ name: 'Switch Fail B' });
        const targetB1 = await stack.createLogicalTab(sessionB.sessionId, `${baseUrl}/sf-b1?title=SF%20B1`, 'SF B1');
        const targetB2 = await stack.createLogicalTab(sessionB.sessionId, `${baseUrl}/sf-b2?title=SF%20B2`, 'SF B2');
        const lastActive = await repository.updateSessionMeta(sessionB.sessionId, { lastActiveLogicalId: targetB2.logicalId });
        await lastActive.materialized;
        const switchWin = await stack.createLocalWindow([
            { url: `${baseUrl}/sf-a1?title=SF%20A1`, title: 'SF A1' },
            { url: `${baseUrl}/sf-a2?title=SF%20A2`, title: 'SF A2' }
        ]);
        await sessionService.bindWindowToSession(switchWin, sessionA.sessionId);
        await waitFor(async () => (await repository.getLiveLinksForWindow(switchWin)).length === 2, 'switch failure source links imported');

        // Only the target mount create rejects once; bridge creation and everything else stay real.
        const originalCreate = chrome.tabs.create.bind(chrome.tabs);
        let failTargetOnce = true;
        chrome.tabs.create = async (props = {}) => {
            if (failTargetOnce && props.url === `${baseUrl}/sf-b2?title=SF%20B2`) {
                failTargetOnce = false;
                throw new Error('Injected target mount create failure');
            }
            return originalCreate(props);
        };
        let errorMessage = null;
        try {
            await sessionService.switchSession(switchWin, sessionB.sessionId);
        } catch (error) {
            errorMessage = String(error && error.message || error);
        } finally {
            chrome.tabs.create = originalCreate;
        }
        await sleep(100);
        const tabsAfterFailure = await chrome.tabs.query({ windowId: switchWin });
        const survivor = tabsAfterFailure[0] ?? null;
        check('target mount failure rejects and keeps protected bridge survivor only', Boolean(errorMessage && errorMessage.includes('Injected target mount create failure'))
            && tabsAfterFailure.length === 1 && survivor.url === expectedBridgeUrl
            && sessionService.protectedBridgeTabIds.has(survivor.id) && liveSync.protectedTabIds.has(survivor.id), { errorMessage, tabsAfterFailure });
        const storageAfterFailure = await chrome.storage.local.get(['windowToSession']);
        const metaAAfterFailure = await repository.getSession(sessionA.sessionId);
        const metaBAfterFailure = await repository.getSession(sessionB.sessionId);
        check('switch failure restores session A binding consistently', sessionService.getWindowSession(switchWin) === sessionA.sessionId
            && storageAfterFailure.windowToSession[String(switchWin)] === sessionA.sessionId
            && metaAAfterFailure.lastBoundWindowId === switchWin && metaBAfterFailure.lastBoundWindowId === null, { storageAfterFailure, metaAAfterFailure, metaBAfterFailure });
        const nodesAfterFailure = await stack.readNodes();
        const linksAfterFailure = await stack.readLinks();
        check('switch failure preserves source nodes and leaves saved target tabs unmounted', nodesAfterFailure.filter(node => node.sessionId === sessionA.sessionId).length === 2
            && nodesAfterFailure.filter(node => node.sessionId === sessionB.sessionId).length === 2
            && !linksAfterFailure.some(link => link.logicalId === targetB2.logicalId)
            && !nodesAfterFailure.some(node => /mru\/popup\.html/.test(node.url || '')), { nodesAfterFailure, linksAfterFailure });
        // Retry with the injected failure cleared: reuse the retained bridge, mount the target, release protection.
        const retry = await sessionService.switchSession(switchWin, sessionB.sessionId);
        await sleep(100);
        const finalTabs = await chrome.tabs.query({ windowId: switchWin });
        check('retry reuses and closes retained bridge and mounts target', retry.sessionId === sessionB.sessionId
            && retry.bridgeTabId === survivor.id && retry.bridgeClosed === true && retry.mountedLogicalId === targetB2.logicalId
            && sessionService.protectedBridgeTabIds.size === 0 && liveSync.protectedTabIds.size === 0
            && finalTabs.length === 1 && finalTabs[0].url === `${baseUrl}/sf-b2?title=SF%20B2`, { retry, finalTabs: finalTabs.map(tab => ({ id: tab.id, url: tab.url })) });
        const retryLinks = await stack.readLinks();
        check('retry persists session B binding and target live link', sessionService.getWindowSession(switchWin) === sessionB.sessionId
            && (await repository.getSession(sessionB.sessionId)).lastBoundWindowId === switchWin
            && retryLinks.some(link => link.logicalId === targetB2.logicalId && link.windowId === switchWin && link.sessionId === sessionB.sessionId), { retryLinks });
        check('saved session B first tab stays unlinked after retry', retryLinks.every(link => link.logicalId !== targetB1.logicalId));
        await stack.dispose({ removeWindows: [switchWin] });
        return { errorMessage, survivorId: survivor.id, retry };
    });

    // ------------------------------------------------------------------
    // Scenario 8: workspace restore mounts live candidates into replacement windows while old windows still exist
    // ------------------------------------------------------------------
    await runScenario('8-workspace-restore-preserves-live-candidates', async () => {
        const stack = await createStack({ prefix: 'restore' });
        const { repository, sessionService } = stack;
        const sessionA = await sessionService.createSession({ name: 'Restore Workspace A' });
        const sessionB = await sessionService.createSession({ name: 'Restore Workspace B' });
        const oldWinA = await stack.createLocalWindow([
            { url: `${baseUrl}/restore-a1?title=Restore%20A1`, title: 'Restore A1' },
            { url: `${baseUrl}/restore-a2?title=Restore%20A2`, title: 'Restore A2' }
        ]);
        const oldWinB = await stack.createLocalWindow([
            { url: `${baseUrl}/restore-b1?title=Restore%20B1`, title: 'Restore B1' }
        ]);
        await sessionService.bindWindowToSession(oldWinA, sessionA.sessionId);
        await sessionService.bindWindowToSession(oldWinB, sessionB.sessionId);
        await waitFor(async () => (await repository.getLiveLinksForWindow(oldWinA)).length === 2
            && (await repository.getLiveLinksForWindow(oldWinB)).length === 1, 'restore source live links imported', 20000);
        const oldTabsA = await chrome.tabs.query({ windowId: oldWinA });
        const oldTabsB = await chrome.tabs.query({ windowId: oldWinB });
        const candidateATab = oldTabsA.find(tab => tab.title === 'Restore A2');
        const candidateBTab = oldTabsB.find(tab => tab.title === 'Restore B1');
        const candidateAId = candidateATab ? repository.liveByNativeTabId.get(candidateATab.id) : null;
        const candidateBId = candidateBTab ? repository.liveByNativeTabId.get(candidateBTab.id) : null;
        check('restore setup bound old windows to live logical candidates', Boolean(candidateATab && candidateBTab && candidateAId && candidateBId),
            { oldTabsA, oldTabsB, candidateAId, candidateBId });
        const lastActiveA = await repository.updateSessionMeta(sessionA.sessionId, { lastActiveLogicalId: candidateAId });
        await lastActiveA.materialized;
        const lastActiveB = await repository.updateSessionMeta(sessionB.sessionId, { lastActiveLogicalId: candidateBId });
        await lastActiveB.materialized;
        const oldNativeTabIdsA = oldTabsA.map(tab => tab.id);
        const expectedAUrl = `${baseUrl}/restore-a2?title=Restore%20A2`;
        const expectedBUrl = `${baseUrl}/restore-b1?title=Restore%20B1`;
        // Protect the verification harness window: production restore closes every normal/popup window returned by
        // windows.getAll, so this wrapper delegates real Chrome APIs for user windows while hiding the disposable harness.
        const originalRuntime = sessionService.windowRuntime;
        sessionService.windowRuntime = {
            getAll: async () => (await chrome.windows.getAll({})).filter(win => win.id !== harnessWindowId),
            create: async data => chrome.windows.create(data),
            remove: async id => {
                if (id === harnessWindowId) throw new Error('refusing to close the verification harness window');
                return chrome.windows.remove(id);
            },
            update: async (id, info) => chrome.windows.update(id, info)
        };
        let restoreResult = null;
        let replacementA = null;
        let replacementB = null;
        try {
            restoreResult = await sessionService.restoreWorkspace({
                id: 'restore-workspace-snapshot',
                timestamp: 1,
                sessions: [
                    { sessionId: sessionA.sessionId, windowId: oldWinA, state: 'normal' },
                    { sessionId: sessionB.sessionId, windowId: oldWinB, state: 'normal' }
                ]
            }, { closeOldWindows: true });
            replacementA = restoreResult.restored.find(entry => entry.sessionId === sessionA.sessionId);
            replacementB = restoreResult.restored.find(entry => entry.sessionId === sessionB.sessionId);
            check('restore returned replacement windows with mounted candidates', Boolean(replacementA && replacementB)
                && restoreResult.rolledBack === false
                && replacementA.mountedLogicalId === candidateAId && replacementB.mountedLogicalId === candidateBId
                && restoreResult.closedWindowIds.includes(oldWinA) && restoreResult.closedWindowIds.includes(oldWinB),
                { restoreResult, candidateAId, candidateBId });
            await stack.waitTitles(replacementA.windowId, ['Restore A2']);
            await stack.waitTitles(replacementB.windowId, ['Restore B1']);
            await waitFor(async () => {
                const links = await stack.readLinks();
                return links.some(link => link.logicalId === candidateAId && link.windowId === replacementA.windowId)
                    && links.some(link => link.logicalId === candidateBId && link.windowId === replacementB.windowId)
                    && !links.some(link => link.windowId === oldWinA || link.windowId === oldWinB);
            }, 'replacement live links settled after old-window close', 20000);
            await sleep(150);
            const finalTabsA = await chrome.tabs.query({ windowId: replacementA.windowId });
            const finalTabsB = await chrome.tabs.query({ windowId: replacementB.windowId });
            const linksAfter = await stack.readLinks();
            const allWindows = await chrome.windows.getAll({});
            const oldWindowAClosed = !allWindows.some(win => win.id === oldWinA);
            const oldWindowBClosed = !allWindows.some(win => win.id === oldWinB);
            const linkA = linksAfter.find(link => link.logicalId === candidateAId && link.windowId === replacementA.windowId);
            const linkB = linksAfter.find(link => link.logicalId === candidateBId && link.windowId === replacementB.windowId);
            check('old windows closed after replacement candidates mounted', oldWindowAClosed && oldWindowBClosed
                && sessionService.getWindowSession(oldWinA) === null && sessionService.getWindowSession(oldWinB) === null,
                { oldWindowAClosed, oldWindowBClosed, bindings: sessionService.windowToSession });
            check('replacement windows contain the live candidate tabs, not empty initial tabs', finalTabsA.length === 1
                && finalTabsA[0].url === expectedAUrl && finalTabsA[0].active === true
                && finalTabsB.length === 1 && finalTabsB[0].url === expectedBUrl && finalTabsB[0].active === true,
                { finalTabsA: finalTabsA.map(tab => ({ id: tab.id, url: tab.url, active: tab.active })), finalTabsB: finalTabsB.map(tab => ({ id: tab.id, url: tab.url, active: tab.active })) });
            check('live links point to new native tabs in replacement windows only', Boolean(linkA) && Boolean(linkB)
                && linkA.nativeTabId === finalTabsA[0].id && linkB.nativeTabId === finalTabsB[0].id
                && repository.liveByNativeTabId.get(finalTabsA[0].id) === candidateAId
                && repository.liveByNativeTabId.get(finalTabsB[0].id) === candidateBId
                && linksAfter.every(link => link.windowId !== oldWinA && link.windowId !== oldWinB)
                && !oldNativeTabIdsA.some(tabId => linksAfter.some(link => link.nativeTabId === tabId)),
                { linkA, linkB, linksAfter });
            check('replacement session bindings persisted', sessionService.getWindowSession(replacementA.windowId) === sessionA.sessionId
                && sessionService.getWindowSession(replacementB.windowId) === sessionB.sessionId,
                sessionService.windowToSession);
        } finally {
            sessionService.windowRuntime = originalRuntime;
            await stack.dispose({
                removeWindows: [oldWinA, oldWinB, replacementA?.windowId, replacementB?.windowId].filter(id => Number.isSafeInteger(id))
            });
        }
        return { restoreResult, replacementA, replacementB };
    });

    return {
        checks,
        scenarios,
        resultsByScenario
    };
}
"""


class SessionLiveIntegrationVerification:
    """Owns one disposable extension harness and real Chromium context, and retains its serializable evidence."""

    def __init__(self, context, artifacts_dir, profile_dir, extension_dir, executable):
        self.context = context
        self.artifacts_dir = artifacts_dir
        self.profile_dir = profile_dir
        self.extension_dir = extension_dir
        self.executable = executable
        self.evidence = {
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "artifactsDir": str(artifacts_dir),
            "profileDir": str(profile_dir),
            "extensionDir": str(extension_dir),
            "executable": executable or "Playwright bundled Chromium",
            "pageLogs": [],
        }
        self.page = None

    def open_harness_page(self):
        worker = self.context.service_workers[0] if self.context.service_workers else None
        if worker is None:
            worker = self.context.wait_for_event("serviceworker", timeout=20000)
        extension_id = urlparse(worker.url).netloc
        self.evidence["extensionId"] = extension_id
        self.evidence["chromiumVersion"] = self.context.browser.version
        self.page = self.context.new_page()
        self.page.on("console", lambda message: self.evidence["pageLogs"].append({"type": message.type, "text": message.text}))
        self.page.on("pageerror", lambda error: self.evidence["pageLogs"].append({"type": "pageerror", "text": str(error)}))
        self.page.goto(f"chrome-extension://{extension_id}/verify-session-live-integration-harness.html", wait_until="load")
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            state = self.page.evaluate("() => ({ ready: window.__integrationHarnessReady === true, modules: Boolean(window.__integrationHarness) })")
            if state["ready"] and state["modules"]:
                return extension_id
            time.sleep(0.025)
        raise RuntimeError(f"Harness page module did not load: logs={self.evidence['pageLogs']}")

    def run(self, base_url, database_name):
        self.open_harness_page()
        result = self.page.evaluate(FLOW_SCRIPT, {"baseUrl": base_url, "databaseName": database_name})
        self.evidence["result"] = result
        self.evidence["pageLogs"] = [entry for entry in self.evidence["pageLogs"] if entry["type"] in ("error", "warning", "pageerror")]
        return result


def verify_result(result):
    scenarios = result["scenarios"]
    assert len(scenarios) == 8, scenarios
    for scenario in scenarios:
        assert scenario["checks"] > 0, scenario
    assert result["checks"], result
    print(f"Browser checks passed: {len(result['checks'])}/{len(result['checks'])}", flush=True)
    for scenario in scenarios:
        print(f"PASS {scenario['name']}: {scenario['checks']} checks", flush=True)


def prepare_extension_copy(extension_dir):
    extension_dir.mkdir(parents=True, exist_ok=True)
    shutil.copytree(REPO_ROOT / "src", extension_dir, dirs_exist_ok=True)
    (extension_dir / "verify-session-live-integration-harness.html").write_text(HARNESS_HTML, encoding="utf-8")
    (extension_dir / "verify-session-live-integration-harness.js").write_text(HARNESS_JS, encoding="utf-8")
    (extension_dir / "background.js").write_text(HARNESS_BACKGROUND, encoding="utf-8")
    manifest_path = extension_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["background"] = {"service_worker": "background.js", "type": "module"}
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser-executable", default=None, help="Explicit Chromium executable path")
    parser.add_argument("--headed", action="store_true", help="Run Chromium with a visible window")
    parser.add_argument("--artifacts-dir", default=None, help="Parent directory for the temporary artifact directory")
    parser.add_argument("--keep-profile", action="store_true", help="Retain the disposable profile/extension copy")
    args = parser.parse_args()

    TEMP_OPENCODE.mkdir(parents=True, exist_ok=True)
    stamp = f"{int(time.time())}-{os.getpid()}"
    artifacts_parent = Path(args.artifacts_dir) if args.artifacts_dir else TEMP_OPENCODE
    artifacts_parent.mkdir(parents=True, exist_ok=True)
    artifacts_dir = Path(tempfile.mkdtemp(prefix=f"session-live-integration-{stamp}-", dir=str(artifacts_parent)))
    profile_dir = Path(tempfile.mkdtemp(prefix=f"session-live-integration-profile-{stamp}-", dir=str(TEMP_OPENCODE)))
    extension_dir = Path(tempfile.mkdtemp(prefix=f"session-live-integration-extension-{stamp}-", dir=str(TEMP_OPENCODE)))
    executable = find_chromium_executable(args.browser_executable)
    database_name = f"infinitabs-session-live-{stamp}-{os.urandom(3).hex()}"
    prepare_extension_copy(extension_dir)

    evidence = {
        "script": str(Path(__file__).resolve()),
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "artifactsDir": str(artifacts_dir),
        "profileDir": str(profile_dir),
        "extensionDir": str(extension_dir),
        "databaseName": database_name,
        "browserExecutable": executable,
        "headless": not args.headed,
        "pageLogs": [],
        "result": None,
        "error": None,
    }
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    started = time.monotonic()
    faulthandler.dump_traceback_later(180, repeat=False)
    profile_cleaned = False
    extension_cleaned = False
    try:
        with sync_playwright() as playwright:
            launch_options = {
                "headless": not args.headed,
                "viewport": {"width": 1280, "height": 900},
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension_dir}", f"--load-extension={extension_dir}"],
            }
            if executable:
                launch_options["executable_path"] = executable
            else:
                launch_options["channel"] = "chromium"
            context = playwright.chromium.launch_persistent_context(str(profile_dir), **launch_options)
            context.set_default_timeout(30000)
            try:
                verification = SessionLiveIntegrationVerification(context, artifacts_dir, profile_dir, extension_dir, executable)
                result = verification.run(base_url, database_name)
                evidence.update(verification.evidence)
                verify_result(result)
                page_errors = [entry for entry in evidence["pageLogs"] if entry["type"] == "pageerror"]
                assert not page_errors, page_errors
                print(f"PASS session x live integration real Chromium verification ({evidence['extensionId']})", flush=True)
            finally:
                context.close()
    except Exception:
        evidence["error"] = traceback.format_exc()
        print(evidence["error"], flush=True)
        raise
    finally:
        faulthandler.cancel_dump_traceback_later()
        server.shutdown()
        server.server_close()
        thread.join()
        evidence["durationMs"] = round((time.monotonic() - started) * 1000, 2)
        if not args.keep_profile:
            shutil.rmtree(profile_dir, ignore_errors=True)
            shutil.rmtree(extension_dir, ignore_errors=True)
            profile_cleaned = not profile_dir.exists()
            extension_cleaned = not extension_dir.exists()
        evidence["profileCleaned"] = profile_cleaned if not args.keep_profile else False
        evidence["extensionCleaned"] = extension_cleaned if not args.keep_profile else False
        evidence["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        artifact_path = artifacts_dir / "evidence.json"
        artifact_path.write_text(json.dumps(evidence, indent=2), encoding="utf-8")
        print(f"Evidence: {artifact_path}", flush=True)
        print(f"Profile: {profile_dir} (cleaned={evidence['profileCleaned']})", flush=True)
        print(f"Extension copy: {extension_dir} (cleaned={evidence['extensionCleaned']})", flush=True)


if __name__ == "__main__":
    main()

"""Real Chromium verification for LiveTabSync against actual Chrome tabs/groups/bookmarks.

The script copies the real `src/core/*.js` modules into a disposable extension copy whose production
background worker is replaced by a no-op harness worker, starts a disposable persistent Chromium profile,
and drives a real native window through one isolated extension harness page. It verifies native tab import,
metadata synchronization, concurrent focus/mount deduplication, durable unmount, native move ordering, native
group assignment/metadata, and that no bookmark API write occurs (bookmark tree unchanged and write spy empty).
"""

import argparse
import faulthandler
import html
import json
import os
import shutil
import tempfile
import time
import traceback
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright


REPO_ROOT = Path(__file__).resolve().parent.parent
TEMP_OPENCODE = Path(tempfile.gettempdir()) / "opencode"


class FixtureHandler(SimpleHTTPRequestHandler):
    """Serves small local HTML pages with deterministic titles for real native tab navigation."""

    def log_message(self, fmt, *args):  # noqa: A003 - keep verification output quiet
        return

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        parsed = urlparse(self.path)
        if parsed.path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        query = parse_qs(parsed.query)
        name = parsed.path.strip("/") or "page"
        title = query.get("title", [name])[0]
        body = (
            "<!doctype html><html><head><meta charset='utf-8'>"
            f"<title>{html.escape(title)}</title></head>"
            f"<body><h1>{html.escape(name)}</h1></body></html>"
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def find_chromium_executable(explicit=None):
    """Resolve the installed Chromium executable, preferring ms-playwright chromium-1243/chrome-win64/chrome.exe."""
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
<head><meta charset="utf-8"><title>InfiniTabs LiveTabSync verification harness</title></head>
<body>
<script type="module" src="verify-live-tab-sync-harness.js"></script>
</body>
</html>
"""

HARNESS_JS = """// Isolated verification harness: imports the real core modules copied into the disposable extension.
import { LogicalStore } from './core/logical-store.js';
import { MutationPipeline } from './core/mutation-pipeline.js';
import { LogicalRepository } from './core/logical-repository.js';
import { LiveTabSync, LiveTabOwnership } from './core/live-tab-sync.js';

window.__liveTabSyncModules = {
    LogicalStore,
    MutationPipeline,
    LogicalRepository,
    LiveTabSync,
    LiveTabOwnership
};
window.__harnessReady = true;
"""

HARNESS_BACKGROUND = """// Disposable verification extension copy: production background listeners are intentionally replaced by this no-op module.
chrome.runtime.onInstalled.addListener(() => {});
console.log('LiveTabSync verification harness worker ready');
"""

FLOW_SCRIPT = r"""
async ({ baseUrl, databaseName }) => {
    const { LogicalStore, MutationPipeline, LogicalRepository, LiveTabSync, LiveTabOwnership } = window.__liveTabSyncModules;
    const assert = (condition, message) => {
        if (!condition) throw new Error(`ASSERT: ${message}`);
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
            await sleep(50);
        }
        throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
    };

    // Best-effort bookmark write spy; the bookmark tree snapshot below remains the authoritative write oracle even if the API object is non-writable.
    const bookmarkWriteCalls = [];
    window.__bookmarkWriteCalls = bookmarkWriteCalls;
    let bookmarkSpyInstalled = false;
    for (const method of ['create', 'update', 'move', 'remove', 'removeTree']) {
        const original = chrome.bookmarks?.[method];
        if (typeof original !== 'function') continue;
        try {
            chrome.bookmarks[method] = (...args) => {
                bookmarkWriteCalls.push({ method, args: args.map(arg => {
                    try { return JSON.parse(JSON.stringify(arg)); } catch { return String(arg); }
                }) });
                return original.apply(chrome.bookmarks, args);
            };
            bookmarkSpyInstalled = true;
        } catch {
            // Chrome API namespaces may reject property replacement; tree equality still proves no bookmark mutations happened.
        }
    }
    assert(bookmarkSpyInstalled, 'bookmark write spy must be installed for verification');
    const bookmarkTreeJson = async () => JSON.stringify(await chrome.bookmarks.getTree());
    const bookmarksBefore = await bookmarkTreeJson();

    const store = new LogicalStore({ databaseName });
    const pipeline = new MutationPipeline({ store, maxBatchSize: 64, strictByDefault: true });
    let uuidCounter = 0;
    const repository = new LogicalRepository({
        store,
        pipeline,
        cacheSize: 128,
        createUuid: () => `verify-${++uuidCounter}`,
        clock: () => Date.now()
    });
    await repository.init();
    const sessionReceipt = await repository.createSession({ name: 'Live Tab Sync Verify' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;

    const persistedNodes = async () => {
        await repository.materializePending();
        return repository.store.readAll('nodes');
    };
    const persistedLinks = async () => {
        await repository.materializePending();
        return repository.store.readAll('liveLinks');
    };
    const rootPage = async containerId => (await repository.getContainerPage(containerId, { limit: 1000 })).items;

    // Use the harness page's own disposable normal window and expose the harness page as an internal tab through
    // LiveTabSync's public isInternalTab option; this keeps Chrome's tabs.move/tabs.group current-window context coherent.
    const harnessTab = await chrome.tabs.getCurrent();
    assert(harnessTab && Number.isInteger(harnessTab.windowId), 'harness page must have a native tab/window');
    const windowId = harnessTab.windowId;
    const harnessUrl = chrome.runtime.getURL('verify-live-tab-sync-harness.html');
    const isInternalTab = tab => {
        const urls = [tab?.url, tab?.pendingUrl].filter(url => typeof url === 'string' && url.length > 0);
        return urls.some(url => url.startsWith(harnessUrl) || /^chrome-extension:\/\/[^/]+\/mru\//.test(url));
    };
    const nativeTabs = async () => (await chrome.tabs.query({ windowId }))
        .filter(tab => !isInternalTab(tab))
        .sort((left, right) => left.index - right.index);
    const otherInitialTabs = (await chrome.tabs.query({ windowId })).filter(tab => tab.id !== harnessTab.id).map(tab => tab.id);
    if (otherInitialTabs.length > 0) await chrome.tabs.remove(otherInitialTabs);

    const seedUrl = `${baseUrl}/seed?title=Seed`;
    const seedTab = await chrome.tabs.create({ windowId, url: seedUrl, active: true });
    const initialTab = await waitFor(async () => {
        const tab = await chrome.tabs.get(seedTab.id);
        return tab.title === 'Seed' ? tab : null;
    }, 'seed native tab loaded');

    const liveTabSync = new LiveTabSync({
        chrome,
        repository,
        getWindowSession: async id => (id === windowId ? sessionId : null),
        isInternalTab,
        clock: () => Date.now()
    });
    liveTabSync.start();

    // 1) Initial window import through syncWindowToSession.
    const syncResult = await liveTabSync.syncWindowToSession(windowId, sessionId);
    await waitFor(async () => {
        const links = await persistedLinks();
        return links.some(link => link.nativeTabId === initialTab.id);
    }, 'initial sync live link persisted');
    const seedLogicalId = repository.liveByNativeTabId.get(initialTab.id);
    assert(Boolean(seedLogicalId), 'seed native tab must map to a logical node');
    let nodes = await persistedNodes();
    let links = await persistedLinks();
    assert(nodes.length === 1 && links.length === 1, `expected one node/link after sync, got ${nodes.length}/${links.length}`);
    assert(syncResult.created === 1 && syncResult.attached === 0 && syncResult.skipped === 1, `unexpected sync result ${JSON.stringify(syncResult)}`);
    const bookmarksAfterSync = await bookmarkTreeJson();
    assert(bookmarksAfterSync === bookmarksBefore, 'bookmark tree changed during initial sync');

    // 2) Real native tab creation via onCreated creates exactly one logical record and one live link.
    const newUrl = `${baseUrl}/new?title=Page%20New`;
    const createdNative = await chrome.tabs.create({ windowId, url: newUrl, active: true });
    await waitFor(async () => {
        const mapped = repository.liveByNativeTabId.get(createdNative.id);
        if (!mapped) return false;
        const persisted = await persistedLinks();
        return persisted.some(link => link.nativeTabId === createdNative.id && link.logicalId === mapped);
    }, 'onCreated import persisted');
    const createdLogicalId = repository.liveByNativeTabId.get(createdNative.id);
    assert(Boolean(createdLogicalId) && createdLogicalId !== seedLogicalId, 'created tab must create a distinct logical node');
    nodes = await persistedNodes();
    links = await persistedLinks();
    assert(nodes.length === 2 && links.length === 2, `expected 2 nodes/links after native create, got ${nodes.length}/${links.length}`);
    assert(links.filter(link => link.logicalId === createdLogicalId).length === 1, 'exactly one live link for created logical tab');
    const bookmarksAfterCreate = await bookmarkTreeJson();
    assert(bookmarksAfterCreate === bookmarksBefore, 'bookmark tree changed during native tab creation');

    // 3) Metadata navigation/title update updates the logical node.
    const navUrl = `${baseUrl}/navigated?title=Navigated%20Title`;
    await chrome.tabs.update(createdNative.id, { url: navUrl });
    await waitFor(async () => {
        const native = await chrome.tabs.get(createdNative.id);
        await repository.materializePending();
        const node = await repository.store.read('nodes', createdLogicalId);
        return native.title === 'Navigated Title' && node && node.url === native.url && node.title === 'Navigated Title';
    }, 'metadata navigation reflected in logical node');
    const navigatedNode = await repository.store.read('nodes', createdLogicalId);

    // 4) Double concurrent focusOrMountLogicalTab on an unmounted logical node creates/focuses one native tab.
    const savedReceipt = await repository.createTab({
        sessionId,
        containerId: sessionId,
        url: `${baseUrl}/saved?title=Saved%20Mount`,
        title: 'Saved Mount'
    });
    await savedReceipt.materialized;
    const savedLogicalId = savedReceipt.value.logicalId;
    const nativesBeforeMount = await nativeTabs();
    const nodesBeforeMount = (await persistedNodes()).length;
    const [mountFirst, mountSecond] = await Promise.all([
        liveTabSync.focusOrMountLogicalTab(windowId, savedLogicalId),
        liveTabSync.focusOrMountLogicalTab(windowId, savedLogicalId)
    ]);
    assert(mountFirst.action === 'mounted' && mountSecond.action === 'mounted', `expected mounted actions, got ${JSON.stringify([mountFirst, mountSecond])}`);
    assert(mountFirst.tabId === mountSecond.tabId, 'concurrent mount calls must share one native tab id');
    const savedTabId = mountFirst.tabId;
    await waitFor(async () => {
        const currentNodes = await persistedNodes();
        const currentLinks = await persistedLinks();
        return currentNodes.length === nodesBeforeMount
            && currentLinks.filter(link => link.logicalId === savedLogicalId).length === 1;
    }, 'saved logical mounted once without duplicate node');
    const nativesAfterMount = await nativeTabs();
    assert(nativesAfterMount.length === nativesBeforeMount.length + 1, `expected one new native tab, got ${nativesAfterMount.length - nativesBeforeMount.length}`);
    const savedNative = await chrome.tabs.get(savedTabId);
    assert(savedNative.windowId === windowId, 'mounted tab must live in target window');
    const savedLinks = (await persistedLinks()).filter(link => link.logicalId === savedLogicalId);
    assert(savedLinks.length === 1 && savedLinks[0].nativeTabId === savedTabId, 'mounted saved logical must have one live link');
    const focusResult = await liveTabSync.focusOrMountLogicalTab(windowId, savedLogicalId);
    assert(focusResult.action === 'focused' && focusResult.tabId === savedTabId, `expected focus existing tab, got ${JSON.stringify(focusResult)}`);
    assert((await nativeTabs()).length === nativesAfterMount.length, 'focus must not create another native tab');
    assert((await chrome.tabs.get(savedTabId)).active === true, 'existing live tab must be activated by focus');

    // 5) Unmount persists final native metadata before close and keeps the logical record with live link removed.
    const finalUrl = `${baseUrl}/final?title=Final%20Title`;
    await chrome.tabs.update(createdNative.id, { url: finalUrl });
    await waitFor(async () => {
        const native = await chrome.tabs.get(createdNative.id);
        return native.status === 'complete' && native.title === 'Final Title';
    }, 'final navigation complete before unmount');
    const finalNativeUrl = (await chrome.tabs.get(createdNative.id)).url;
    const unmountResult = await liveTabSync.unmountLogicalIds([createdLogicalId]);
    assert(unmountResult.unmountedIds.includes(createdLogicalId) && unmountResult.failedIds.length === 0, `unexpected unmount result ${JSON.stringify(unmountResult)}`);
    let nativeGone = false;
    try {
        await chrome.tabs.get(createdNative.id);
    } catch {
        nativeGone = true;
    }
    assert(nativeGone, 'unmounted native tab must be closed');
    await waitFor(async () => {
        const currentLinks = await persistedLinks();
        return !currentLinks.some(link => link.nativeTabId === createdNative.id || link.logicalId === createdLogicalId);
    }, 'unmount live link removed after native close');
    const unmountedNode = (await persistedNodes()).find(node => node.logicalId === createdLogicalId);
    assert(unmountedNode && unmountedNode.url === finalNativeUrl && unmountedNode.title === 'Final Title', `unmounted logical node metadata mismatch: ${JSON.stringify(unmountedNode)}`);

    // 6) Moving a real native tab reorders logical labels correctly.
    const thirdUrl = `${baseUrl}/third?title=Third`;
    const thirdNative = await chrome.tabs.create({ windowId, url: thirdUrl, active: false });
    await waitFor(async () => {
        const mapped = repository.liveByNativeTabId.get(thirdNative.id);
        if (!mapped) return false;
        const persisted = await persistedLinks();
        return persisted.some(link => link.nativeTabId === thirdNative.id);
    }, 'third native tab imported');
    const thirdLogicalId = repository.liveByNativeTabId.get(thirdNative.id);
    await chrome.tabs.move(thirdNative.id, { index: 0, windowId });
    const nativeOrderAfterMove = await nativeTabs();
    const expectedLiveOrder = nativeOrderAfterMove.map(tab => repository.liveByNativeTabId.get(tab.id));
    assert(expectedLiveOrder.every(Boolean), `all native tabs must be mapped before move check: ${JSON.stringify(nativeOrderAfterMove)}`);
    await waitFor(async () => {
        const items = await rootPage(sessionId);
        const liveIdSet = new Set(expectedLiveOrder);
        const actualLiveOrder = items.filter(item => liveIdSet.has(item.logicalId)).map(item => item.logicalId);
        return actualLiveOrder.length === expectedLiveOrder.length && actualLiveOrder.every((id, index) => id === expectedLiveOrder[index]);
    }, 'native move reordered logical labels');
    const rootItemsAfterMove = await rootPage(sessionId);
    const allLiveIds = new Set((await persistedLinks()).map(link => link.logicalId));
    const actualLiveOrderAfterMove = rootItemsAfterMove.filter(item => allLiveIds.has(item.logicalId)).map(item => item.logicalId);

    // 7) Native group assignment updates logical container/group metadata with zero bookmark writes.
    const groupNativeId = await chrome.tabs.group({ tabIds: [initialTab.id, savedTabId] });
    try {
        await waitFor(async () => {
            const groupLinks = await repository.getNativeGroupLinks(windowId);
            return groupLinks.some(link => link.nativeGroupId === groupNativeId && link.sessionId === sessionId);
        }, 'native group link upserted', 5000);
    } catch (error) {
        const diagnostics = {
            groupNativeId,
            nativeTabs: await nativeTabs(),
            allTabs: await chrome.tabs.query({}),
            nativeGroup: await chrome.tabGroups.get(groupNativeId).catch(groupError => String(groupError)),
            groupLinks: await repository.getNativeGroupLinks(windowId),
            liveLinks: await persistedLinks(),
            liveMap: [...repository.liveByNativeTabId],
            ownership: [...liveTabSync.ownership],
            closing: [...liveTabSync.closingTabIds],
            nodeSeed: await repository.getNode(seedLogicalId),
            nodeSaved: await repository.getNode(savedLogicalId)
        };
        throw new Error(`native group link upserted diagnostics: ${JSON.stringify(diagnostics)}; cause=${error.message}`);
    }
    const groupLink = (await repository.getNativeGroupLinks(windowId)).find(link => link.nativeGroupId === groupNativeId);
    const groupLogicalId = groupLink.logicalGroupId;
    await chrome.tabGroups.update(groupNativeId, { title: 'Verify Group', color: 'blue' });
    await waitFor(async () => {
        await repository.materializePending();
        const groupNode = await repository.store.read('nodes', groupLogicalId);
        const seedNode = await repository.store.read('nodes', seedLogicalId);
        const savedNode = await repository.store.read('nodes', savedLogicalId);
        const thirdNode = await repository.store.read('nodes', thirdLogicalId);
        return groupNode && groupNode.kind === 'group'
            && groupNode.name === 'Verify Group' && groupNode.color === 'blue'
            && seedNode.containerId === groupLogicalId
            && savedNode.containerId === groupLogicalId
            && thirdNode.containerId === sessionId;
    }, 'native group membership and metadata applied to logical tree');
    const rootItemsAfterGroup = await rootPage(sessionId);
    assert(rootItemsAfterGroup.some(item => item.logicalId === groupLogicalId && item.kind === 'group'), 'logical group node must appear in session root');
    const groupChildren = await rootPage(groupLogicalId);
    assert(groupChildren.length === 2
        && JSON.stringify(groupChildren.map(item => item.logicalId).sort()) === JSON.stringify([seedLogicalId, savedLogicalId].sort()),
        `unexpected logical group children: ${JSON.stringify(groupChildren)}`);

    // 8) Real two-window cross-window protection: syncing window 1 must never steal or detach a live link whose
    // native tab still exists in window 2, even when both native tabs share the same URL.
    const sharedUrl = `${baseUrl}/shared?title=Shared%20CrossWindow`;
    const secondWindow = await chrome.windows.create({ url: sharedUrl, focused: false });
    assert(secondWindow && Number.isInteger(secondWindow.id), 'second browser window must be created');
    const secondWindowId = secondWindow.id;
    const sharedTab = await waitFor(async () => {
        const tabs = await chrome.tabs.query({ windowId: secondWindowId });
        const candidate = tabs.find(tab => tab.url === sharedUrl || tab.pendingUrl === sharedUrl);
        if (!candidate) return null;
        try {
            const loaded = await chrome.tabs.get(candidate.id);
            return loaded.title === 'Shared CrossWindow' && loaded.url === sharedUrl ? loaded : null;
        } catch {
            return null;
        }
    }, 'second window shared URL tab loaded');
    const sharedReceipt = await repository.createTab({
        sessionId,
        containerId: sessionId,
        url: sharedUrl,
        title: 'Shared CrossWindow'
    });
    await sharedReceipt.materialized;
    const l2LogicalId = sharedReceipt.value.logicalId;
    const sharedLinkReceipt = await repository.attachLive({
        nativeTabId: sharedTab.id,
        windowId: secondWindowId,
        nativeGroupId: -1,
        lastKnownIndex: sharedTab.index ?? 0,
        lastKnownUrl: sharedUrl,
        lastKnownTitle: 'Shared CrossWindow'
    }, l2LogicalId);
    await sharedLinkReceipt.materialized;
    // Pause native listeners so the same-URL tab seeded in window 1 reaches syncWindowToSession without an earlier onCreated import.
    liveTabSync.stop();
    const window1SharedTab = await chrome.tabs.create({ windowId, url: sharedUrl, active: false });
    await waitFor(async () => {
        try {
            const tab = await chrome.tabs.get(window1SharedTab.id);
            return tab.title === 'Shared CrossWindow' && tab.url === sharedUrl ? tab : null;
        } catch {
            return null;
        }
    }, 'window 1 shared URL tab loaded');
    const crossWindowSyncResult = await liveTabSync.syncWindowToSession(windowId, sessionId);
    const persistedAfterCrossWindow = await persistedLinks();
    const sharedLinkRow = persistedAfterCrossWindow.find(link => link.nativeTabId === sharedTab.id) ?? null;
    assert(sharedLinkRow && sharedLinkRow.logicalId === l2LogicalId && sharedLinkRow.windowId === secondWindowId,
        `window 2 live link must remain attached to l2 in window 2: ${JSON.stringify(sharedLinkRow)}`);
    const window1SharedLogicalId = repository.liveByNativeTabId.get(window1SharedTab.id);
    assert(window1SharedLogicalId && window1SharedLogicalId !== l2LogicalId,
        'window 1 same-URL tab must receive its own logical record instead of stealing l2');
    assert(repository.liveByNativeTabId.get(sharedTab.id) === l2LogicalId,
        'window 2 native tab must remain mapped to its original logical id');

    // 9) Bookmark invariants: tree unchanged and zero bookmark write API calls.
    const finalBookmarkTree = await bookmarkTreeJson();
    assert(finalBookmarkTree === bookmarksBefore, 'bookmark tree changed during LiveTabSync verification');
    assert(bookmarkWriteCalls.length === 0, `bookmark write methods were called: ${JSON.stringify(bookmarkWriteCalls)}`);

    const summary = {
        windowId,
        sessionId,
        seedLogicalId,
        createdLogicalId,
        savedLogicalId,
        thirdLogicalId,
        groupLogicalId,
        groupNativeId,
        syncResult,
        navigation: { url: navigatedNode.url, title: navigatedNode.title },
        mount: { first: mountFirst, second: mountSecond, focusResult, savedTabId },
        unmount: {
            result: unmountResult,
            finalUrl: unmountedNode.url,
            finalTitle: unmountedNode.title
        },
        move: {
            nativeOrder: nativeOrderAfterMove.map(tab => tab.id),
            expectedLiveOrder,
            actualLiveOrderAfterMove
        },
        group: {
            groupLogicalId,
            groupNativeId,
            groupMetadata: (await repository.getNode(groupLogicalId)),
            rootKinds: rootItemsAfterGroup.map(item => ({ logicalId: item.logicalId, kind: item.kind, name: item.name ?? null })),
            childLogicalIds: groupChildren.map(item => item.logicalId)
        },
        crossWindow: {
            secondWindowId,
            sharedNativeTabId: sharedTab.id,
            l2LogicalId,
            window1SharedTabId: window1SharedTab.id,
            window1SharedLogicalId,
            sharedLinkRow,
            syncResult: crossWindowSyncResult
        },
        bookmarks: {
            spyInstalled: bookmarkSpyInstalled,
            writeCalls: bookmarkWriteCalls.length,
            treeUnchanged: finalBookmarkTree === bookmarksBefore
        },
        counts: {
            nodes: (await persistedNodes()).length,
            liveLinks: (await persistedLinks()).length
        }
    };

    liveTabSync.stop();
    await pipeline.close();
    store.close();
    return summary;
}
"""


def verify_result(result):
    assert result["bookmarks"]["spyInstalled"] is True, result["bookmarks"]
    assert result["bookmarks"]["writeCalls"] == 0, result["bookmarks"]
    assert result["bookmarks"]["treeUnchanged"] is True, result["bookmarks"]
    assert result["syncResult"] == {"attached": 0, "created": 1, "skipped": 1}, result["syncResult"]
    assert result["navigation"]["title"] == "Navigated Title", result["navigation"]
    assert "/navigated" in result["navigation"]["url"], result["navigation"]
    assert result["mount"]["first"]["action"] == "mounted", result["mount"]
    assert result["mount"]["second"]["action"] == "mounted", result["mount"]
    assert result["mount"]["first"]["tabId"] == result["mount"]["second"]["tabId"], result["mount"]
    assert result["mount"]["focusResult"]["action"] == "focused", result["mount"]
    assert result["mount"]["focusResult"]["tabId"] == result["mount"]["savedTabId"], result["mount"]
    assert result["unmount"]["result"]["unmountedIds"], result["unmount"]
    assert not result["unmount"]["result"]["failedIds"], result["unmount"]
    assert "/final" in result["unmount"]["finalUrl"], result["unmount"]
    assert result["unmount"]["finalTitle"] == "Final Title", result["unmount"]
    assert result["move"]["expectedLiveOrder"] == result["move"]["actualLiveOrderAfterMove"], result["move"]
    assert len(result["move"]["actualLiveOrderAfterMove"]) == 3, result["move"]
    assert result["group"]["groupMetadata"]["kind"] == "group", result["group"]
    assert result["group"]["groupMetadata"]["name"] == "Verify Group", result["group"]
    assert result["group"]["groupMetadata"]["color"] == "blue", result["group"]
    assert len(result["group"]["childLogicalIds"]) == 2, result["group"]
    assert any(item["logicalId"] == result["group"]["groupLogicalId"] and item["kind"] == "group"
               for item in result["group"]["rootKinds"]), result["group"]
    cross = result["crossWindow"]
    assert cross["sharedLinkRow"] is not None, cross
    assert cross["sharedLinkRow"]["logicalId"] == cross["l2LogicalId"], cross
    assert cross["sharedLinkRow"]["windowId"] == cross["secondWindowId"], cross
    assert cross["window1SharedLogicalId"] not in (None, cross["l2LogicalId"]), cross
    assert cross["syncResult"]["created"] >= 1, cross
    assert result["counts"]["nodes"] == 7, result["counts"]
    assert result["counts"]["liveLinks"] == 5, result["counts"]


def prepare_extension_copy(temp_root):
    extension = temp_root / "extension"
    shutil.copytree(REPO_ROOT / "src", extension)
    # Isolated copy only: replace production background listeners with a no-op verification worker.
    (extension / "background.js").write_text(HARNESS_BACKGROUND, encoding="utf-8")
    (extension / "verify-live-tab-sync-harness.html").write_text(HARNESS_HTML, encoding="utf-8")
    (extension / "verify-live-tab-sync-harness.js").write_text(HARNESS_JS, encoding="utf-8")
    return extension


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser-executable", default=None, help="Explicit Chromium executable path")
    parser.add_argument("--headless", action="store_true", help="Run Chromium in headless mode (default when omitted unless --headed is used)")
    parser.add_argument("--headed", action="store_true", help="Run Chromium with a visible window")
    args = parser.parse_args()

    TEMP_OPENCODE.mkdir(parents=True, exist_ok=True)
    stamp = f"{int(time.time())}-{os.getpid()}"
    temp_root = Path(tempfile.mkdtemp(prefix=f"live-tab-sync-verify-{stamp}-", dir=str(TEMP_OPENCODE)))
    artifacts_dir = temp_root / "artifacts"
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    profile_dir = temp_root / "profile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    extension_dir = None
    executable = find_chromium_executable(args.browser_executable)
    database_name = f"live-tab-sync-verify-{stamp}-{os.urandom(3).hex()}"
    headless = not args.headed

    evidence = {
        "script": str(Path(__file__).resolve()),
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "tempRoot": str(temp_root),
        "profileDir": str(profile_dir),
        "artifactsDir": str(artifacts_dir),
        "databaseName": database_name,
        "browserExecutable": executable,
        "headless": headless,
        "pageLogs": [],
        "result": None,
        "error": None,
    }
    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
    server.daemon_threads = True
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    faulthandler.dump_traceback_later(120, repeat=False)
    try:
        extension_dir = prepare_extension_copy(temp_root)
        with sync_playwright() as playwright:
            launch_kwargs = {
                "headless": headless,
                "viewport": {"width": 1280, "height": 900},
                "ignore_default_args": ["--disable-extensions"],
                "args": [
                    f"--disable-extensions-except={extension_dir}",
                    f"--load-extension={extension_dir}",
                ],
            }
            if executable:
                launch_kwargs["executable_path"] = executable
            else:
                launch_kwargs["channel"] = "chromium"
            context = playwright.chromium.launch_persistent_context(str(profile_dir), **launch_kwargs)
            context.set_default_timeout(20000)
            try:
                worker = context.service_workers[0] if context.service_workers else None
                if worker is None:
                    worker = context.wait_for_event("serviceworker", timeout=20000)
                extension_id = urlparse(worker.url).netloc
                evidence["extensionId"] = extension_id
                evidence["chromiumVersion"] = context.browser.version
                harness = context.new_page()
                harness.on("console", lambda message: evidence["pageLogs"].append({"type": message.type, "text": message.text}))
                harness.on("pageerror", lambda error: evidence["pageLogs"].append({"type": "pageerror", "text": str(error)}))
                harness.goto(f"chrome-extension://{extension_id}/verify-live-tab-sync-harness.html", wait_until="load")
                # Extension pages enforce MV3 CSP script-src 'self'; poll with evaluate instead of wait_for_function's in-page eval.
                ready_deadline = time.monotonic() + 20
                while time.monotonic() < ready_deadline:
                    if harness.evaluate("() => window.__harnessReady === true"):
                        break
                    time.sleep(0.05)
                else:
                    diagnostics = harness.evaluate("() => ({ url: location.href, ready: window.__harnessReady, modules: Boolean(window.__liveTabSyncModules), html: document.documentElement.outerHTML })")
                    raise TimeoutError(f"LiveTabSync verification harness module did not become ready: {diagnostics}; logs={evidence['pageLogs']}")
                result = harness.evaluate(FLOW_SCRIPT, {"baseUrl": base_url, "databaseName": database_name})
                evidence["result"] = result
                verify_result(result)
                page_errors = [entry for entry in evidence["pageLogs"] if entry.get("type") == "pageerror"]
                assert not page_errors, page_errors
                print(f"PASS live-tab-sync real Chromium verification ({extension_id})", flush=True)
                print(f"Window {result['windowId']} native order after move: {result['move']['actualLiveOrderAfterMove']}", flush=True)
                print(f"Bookmark spy installed: {result['bookmarks']['spyInstalled']}; writes: {result['bookmarks']['writeCalls']}; tree unchanged: {result['bookmarks']['treeUnchanged']}", flush=True)
            finally:
                context.close()
    except Exception as error:  # noqa: BLE001 - preserve diagnostics in evidence and re-raise below
        evidence["error"] = "".join(traceback.format_exception(type(error), error, error.__traceback__))
        print(evidence["error"], flush=True)
        print(f"Page logs: {json.dumps(evidence['pageLogs'], ensure_ascii=False)}", flush=True)
        raise
    finally:
        faulthandler.cancel_dump_traceback_later()
        server.shutdown()
        server.server_close()
        thread.join()
        # Always remove the disposable profile and extension copy; artifacts directory keeps the small evidence file.
        shutil.rmtree(profile_dir, ignore_errors=True)
        if extension_dir is not None and extension_dir.exists():
            shutil.rmtree(extension_dir, ignore_errors=True)
    evidence["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    (artifacts_dir / "evidence.json").write_text(json.dumps(evidence, indent=2), encoding="utf-8")
    print(f"Evidence: {artifacts_dir / 'evidence.json'}", flush=True)


if __name__ == "__main__":
    main()

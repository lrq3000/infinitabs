"""Real Chromium verification for SessionService and SessionEventBridge.

The script copies the extension into a disposable directory, injects an isolated harness page and client listener pages only into that copy, and launches a persistent Chromium profile under %TEMP%\\opencode. It instantiates the real LogicalStore/LogicalRepository/SessionService/SessionEventBridge with real chrome.storage.local, real chrome.tabs/chrome.windows, and real chrome.runtime messaging between extension pages. Bookmark safety is proved with a Proxy passed as chrome.bookmarks to SessionService (any access throws) plus before/after chrome.bookmarks.getTree snapshots taken outside the service.
"""

import argparse
import json
import os
import shutil
import sys
import tempfile
import time
import traceback
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import unquote, urlparse

from playwright.sync_api import sync_playwright


REPO_ROOT = Path(__file__).resolve().parent.parent
TEMP_OPENCODE = Path(tempfile.gettempdir()) / "opencode"

TEST_PAGE = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>SessionService verification</title></head>
<body>
<script type="module" src="./session-service-test.js"></script>
</body>
</html>
"""

TEST_MODULE = r"""try {
    const [storeModule, pipelineModule, repositoryModule, serviceModule, bridgeModule] = await Promise.all([
        import('./core/logical-store.js'),
        import('./core/mutation-pipeline.js'),
        import('./core/logical-repository.js'),
        import('./core/session-service.js'),
        import('./core/session-event-bridge.js')
    ]);
    window.__sessionTest = {
        LogicalStore: storeModule.LogicalStore,
        MutationPipeline: pipelineModule.MutationPipeline,
        LogicalRepository: repositoryModule.LogicalRepository,
        SessionService: serviceModule.SessionService,
        SessionEventBridge: bridgeModule.SessionEventBridge
    };
    window.__sessionTestReady = true;
} catch (error) {
    window.__sessionTestError = String((error && error.stack) || error);
    window.__sessionTestReady = true;
}
"""

CLIENT_PAGE = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>SessionService client</title></head>
<body>
<script src="./session-service-client.js"></script>
</body>
</html>
"""

CLIENT_SCRIPT = r"""window.__clientMessages = [];
window.__filteredMessages = [];
window.__clientWindowId = null;
chrome.runtime.onMessage.addListener((message) => {
    window.__clientMessages.push(message);
    if (window.__clientWindowId !== null && message && message.windowId === window.__clientWindowId) {
        window.__filteredMessages.push(message);
    }
});
"""

WORKER_SCRIPT = "self.__sessionServiceTestWorker = true;\n"

SETUP_SCRIPT = r"""async ({ dbName, baseUrl }) => {
    const { LogicalStore, MutationPipeline, LogicalRepository, SessionService, SessionEventBridge } = window.__sessionTest;
    const bookmarkAccess = { count: 0 };
    const bookmarkProxy = new Proxy({}, {
        get(_target, prop) { bookmarkAccess.count += 1; throw new Error('SessionService accessed chrome.bookmarks.' + String(prop)); },
        set(_target, prop) { bookmarkAccess.count += 1; throw new Error('SessionService wrote chrome.bookmarks.' + String(prop)); },
        has() { bookmarkAccess.count += 1; throw new Error('SessionService probed chrome.bookmarks'); },
        ownKeys() { bookmarkAccess.count += 1; throw new Error('SessionService enumerated chrome.bookmarks'); },
        getOwnPropertyDescriptor() { bookmarkAccess.count += 1; throw new Error('SessionService inspected chrome.bookmarks'); }
    });
    const tabCountSamples = [];
    const zeroTabEvents = [];
    const recordCount = async (windowId, op, detail = {}) => {
        let count = 0;
        try {
            const tabs = await chrome.tabs.query({ windowId });
            count = tabs.length;
        } catch {
            count = 0;
        }
        const sample = { windowId, op, count, ...detail };
        tabCountSamples.push(sample);
        if (count === 0) zeroTabEvents.push(sample);
        return count;
    };
    const observedTabs = {
        query: async queryInfo => {
            const tabs = await chrome.tabs.query(queryInfo);
            if (queryInfo && queryInfo.windowId !== undefined) {
                tabCountSamples.push({ windowId: queryInfo.windowId, op: 'query', count: tabs.length });
                if (tabs.length === 0) zeroTabEvents.push({ windowId: queryInfo.windowId, op: 'query', count: 0 });
            }
            return tabs;
        },
        get: async tabId => chrome.tabs.get(tabId),
        create: async props => {
            const tab = await chrome.tabs.create(props);
            if (props && props.windowId !== undefined) await recordCount(props.windowId, 'create', { url: props.url, tabId: tab.id });
            return tab;
        },
        remove: async tabId => {
            let windowId = null;
            try { windowId = (await chrome.tabs.get(tabId)).windowId; } catch { windowId = null; }
            await chrome.tabs.remove(tabId);
            if (windowId !== null) await recordCount(windowId, 'remove', { tabId });
        },
        update: async (tabId, props) => chrome.tabs.update(tabId, props)
    };
    const observedChrome = { tabs: observedTabs, windows: chrome.windows, runtime: chrome.runtime, storage: chrome.storage, bookmarks: bookmarkProxy };

    await chrome.storage.local.remove(['windowToSession', 'workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace', 'historySize']);
    const bookmarkTreeSnapshot = async () => {
        const tree = await chrome.bookmarks.getTree();
        const items = [];
        const visit = node => {
            items.push({ id: node.id, title: node.title || '', url: node.url || null, parentId: node.parentId || null, children: (node.children || []).map(child => child.id) });
            for (const child of node.children || []) visit(child);
        };
        for (const root of tree) visit(root);
        return items;
    };
    const initialBookmarkTree = await bookmarkTreeSnapshot();

    const store = new LogicalStore({ databaseName: dbName });
    const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
    const repository = new LogicalRepository({ store, pipeline, cacheSize: 64 });
    await repository.init();
    const bookmarkShadow = {
        scheduleFlushCount: 0,
        flushNowCount: 0,
        scheduleFlush() { this.scheduleFlushCount += 1; },
        async flushNow() { this.flushNowCount += 1; }
    };
    const sentMessages = [];
    let service = null;
    const bridge = new SessionEventBridge({
        repository,
        getWindowToSession: () => ({ ...service.windowToSession }),
        sendMessage: message => {
            sentMessages.push(structuredClone(message));
            try {
                const result = chrome.runtime.sendMessage(message);
                return result && typeof result.catch === 'function' ? result.catch(() => {}) : Promise.resolve();
            } catch {
                return Promise.resolve();
            }
        },
        chrome: observedChrome,
        maxPageSize: 25,
        maxItemsPerCall: 500
    });

    class TestLiveSync {
        constructor(chromeApi) {
            this.chrome = chromeApi;
            this.calls = { sync: [], unmount: [], focus: [] };
            this.protected = new Set();
            this.mounted = [];
        }
        isInternalTab(tab) {
            const url = tab?.pendingUrl || tab?.url || '';
            return /^(?:chrome-extension:\/\/|chrome:\/\/|edge:\/\/)/i.test(url);
        }
        addProtectedTabId(tabId) { this.protected.add(tabId); }
        removeProtectedTabId(tabId) { this.protected.delete(tabId); }
        async syncWindowToSession(windowId, sessionId, options = {}) {
            this.calls.sync.push({ windowId, sessionId, excluded: [...(options?.excludeNativeTabIds || [])] });
            const excluded = new Set(options?.excludeNativeTabIds || []);
            const tabs = await this.chrome.tabs.query({ windowId });
            const links = await repository.getLiveLinksForWindow(windowId);
            const mapped = new Map(links.map(link => [link.nativeTabId, link.logicalId]));
            for (const tab of tabs) {
                if (this.isInternalTab(tab) || excluded.has(tab.id) || this.protected.has(tab.id) || mapped.has(tab.id)) continue;
                const url = tab.pendingUrl || tab.url || 'about:blank';
                const receipt = await repository.createTab({ sessionId, containerId: sessionId, url, title: tab.title || '' });
                await receipt.materialized;
                const attach = await repository.attachLive({
                    nativeTabId: tab.id,
                    windowId,
                    nativeGroupId: tab.groupId ?? -1,
                    lastKnownIndex: tab.index ?? 0,
                    lastKnownUrl: url,
                    lastKnownTitle: tab.title || ''
                }, receipt.value.logicalId);
                await attach.materialized;
            }
        }
        async unmountLogicalIds(logicalIds) {
            this.calls.unmount.push([...logicalIds]);
            const unmountedIds = [];
            const failedIds = [];
            for (const logicalId of logicalIds) {
                const links = await repository.getLiveLinksForLogical(logicalId);
                let failed = false;
                for (const link of links) {
                    try {
                        let exists = true;
                        try { await this.chrome.tabs.get(link.nativeTabId); } catch { exists = false; }
                        if (exists) await this.chrome.tabs.remove(link.nativeTabId);
                    } catch {
                        failed = true;
                    }
                    const detach = await repository.detachLive(link.nativeTabId, { expectedLogicalId: logicalId });
                    await detach.materialized;
                }
                if (failed) failedIds.push(logicalId);
                else unmountedIds.push(logicalId);
            }
            return { unmountedIds, failedIds };
        }
        async focusOrMountLogicalTab(windowId, logicalId) {
            this.calls.focus.push({ windowId, logicalId });
            const links = await repository.getLiveLinksForLogical(logicalId);
            for (const link of links) {
                if (link.windowId !== windowId) continue;
                try {
                    await this.chrome.tabs.update(link.nativeTabId, { active: true });
                    return { logicalId, nativeTabId: link.nativeTabId, focused: true };
                } catch {
                    // Fall through to creating a fresh native tab when the old attachment disappeared.
                }
            }
            const node = await repository.getNode(logicalId);
            const tab = await this.chrome.tabs.create({ windowId, url: node?.url || 'about:blank', active: true });
            const attach = await repository.attachLive({
                nativeTabId: tab.id,
                windowId,
                nativeGroupId: -1,
                lastKnownIndex: tab.index ?? 0,
                lastKnownUrl: tab.url,
                lastKnownTitle: node?.title || ''
            }, logicalId);
            await attach.materialized;
            this.mounted.push({ windowId, logicalId, nativeTabId: tab.id });
            return { logicalId, nativeTabId: tab.id, mounted: true };
        }
    }

    const liveSync = new TestLiveSync(observedChrome);
    service = new SessionService({
        chrome: observedChrome,
        repository,
        liveSync,
        bookmarkShadow,
        storage: chrome.storage.local,
        clock: () => Date.now()
    });
    await service.init();
    bridge.start();
    window.__svc = {
        store,
        pipeline,
        repository,
        bridge,
        service,
        liveSync,
        bookmarkShadow,
        observedChrome,
        sentMessages,
        bookmarkAccess,
        tabCountSamples,
        zeroTabEvents,
        bookmarkTreeSnapshot,
        initialBookmarkTree,
        baseUrl,
        state: {}
    };
    return { ready: true, bookmarkAccess: bookmarkAccess.count };
}"""

FLOW_LIFECYCLE_SCRIPT = r"""async ({ baseUrl }) => {
    const s = window.__svc;
    const beforeTree = await s.bookmarkTreeSnapshot();
    const bookmarkCallsBefore = s.bookmarkAccess.count;
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const sessionA = await s.service.createSession({ name: 'Real Session A' });
    const sessionB = await s.service.createSession({ name: 'Real Session B' });
    const win = await chrome.windows.create({ url: `${baseUrl}/page/Source-A`, focused: false });
    const winId = win.id;
    await chrome.tabs.create({ windowId: winId, url: `${baseUrl}/page/Source-A2`, active: false });
    const waitTitles = async (windowId, count, pattern) => {
        for (let attempt = 0; attempt < 120; attempt += 1) {
            const tabs = await chrome.tabs.query({ windowId });
            if (tabs.length >= count && tabs.every(tab => pattern.test(tab.title || ''))) return tabs;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        return chrome.tabs.query({ windowId });
    };
    const sourceTabs = await waitTitles(winId, 2, /^Source-A/);
    const bound = await s.service.bindWindowToSession(winId, sessionA.sessionId);
    const storageAfterBind = await chrome.storage.local.get(['windowToSession']);
    const repoSessionA = await s.repository.getSession(sessionA.sessionId);
    const sourceLinks = await s.repository.getLiveLinksForWindow(winId);
    const key = String(winId);
    const renamed = await s.service.renameSession(sessionA.sessionId, '  Renamed Real Session A  ');
    const storedSessionA = await s.repository.getSession(sessionA.sessionId);
    const afterTree = await s.bookmarkTreeSnapshot();

    // Session B gets a group with B2 and 40 paging filler tabs so GET_CONTAINER_PAGE can be bounded.
    const groupReceipt = await s.repository.createGroup({ sessionId: sessionB.sessionId, containerId: sessionB.sessionId, name: 'B Group', color: 'blue' });
    await groupReceipt.materialized;
    const b2Receipt = await s.repository.createTab({ sessionId: sessionB.sessionId, containerId: groupReceipt.value.logicalId, url: `${baseUrl}/page/Target-B2`, title: 'Target B2' });
    await b2Receipt.materialized;
    for (let index = 0; index < 40; index += 1) {
        const filler = await s.repository.createTab({ sessionId: sessionB.sessionId, containerId: sessionB.sessionId, url: `${baseUrl}/page/Filler-${index}`, title: `Filler ${index}` });
        await filler.materialized;
    }
    const activeReceipt = await s.repository.setLastActiveLogical(sessionB.sessionId, b2Receipt.value.logicalId);
    await activeReceipt.materialized;

    s.state.winId = winId;
    s.state.sessionAId = sessionA.sessionId;
    s.state.sessionBId = sessionB.sessionId;
    s.state.sourceTabIds = sourceTabs.map(tab => tab.id);
    s.state.sourceLogicalIds = sourceLinks.map(link => link.logicalId);
    s.state.b2LogicalId = b2Receipt.value.logicalId;
    s.state.groupLogicalId = groupReceipt.value.logicalId;

    return {
        sessionAId: sessionA.sessionId,
        sessionBId: sessionB.sessionId,
        winId,
        sessionIdIsUuid: uuidPattern.test(sessionA.sessionId) && uuidPattern.test(sessionB.sessionId),
        boundLastWindowId: bound.lastBoundWindowId,
        repoLastBoundWindowId: repoSessionA.lastBoundWindowId,
        storageWindowToSession: storageAfterBind.windowToSession || null,
        mappingValue: storageAfterBind.windowToSession ? storageAfterBind.windowToSession[key] : null,
        mappingKeyIsString: Boolean(storageAfterBind.windowToSession && Object.prototype.hasOwnProperty.call(storageAfterBind.windowToSession, key)),
        sessionIdIsNotBookmarkId: typeof sessionA.sessionId === 'string' && !/^\d+$/.test(sessionA.sessionId),
        renamedName: renamed.name,
        storedName: storedSessionA.name,
        sourceTabCount: sourceTabs.length,
        sourceTabTitles: sourceTabs.map(tab => tab.title),
        sourceLinkCount: sourceLinks.length,
        liveSyncSyncCalls: s.liveSync.calls.sync.length,
        bookmarkAccessDelta: s.bookmarkAccess.count - bookmarkCallsBefore,
        bookmarkTreeUnchanged: JSON.stringify(beforeTree) === JSON.stringify(afterTree),
        bookmarkNodeCountBefore: beforeTree.length,
        bookmarkNodeCountAfter: afterTree.length,
        shadowFlushCount: s.bookmarkShadow.scheduleFlushCount,
        b2LogicalId: b2Receipt.value.logicalId
    };
}"""

FLOW_SWITCH_SCRIPT = r"""async ({ baseUrl }) => {
    const s = window.__svc;
    const { winId, sessionAId, sessionBId, b2LogicalId, sourceLogicalIds, sourceTabIds } = s.state;
    const beforeTree = await s.bookmarkTreeSnapshot();
    const bookmarkCallsBefore = s.bookmarkAccess.count;
    const samplesBefore = s.tabCountSamples.length;
    const zeroBefore = s.zeroTabEvents.length;
    const messageCountBefore = s.sentMessages.length;
    // Change the source native tabs' metadata so saveTabsBeforeUnloading must materialize the checkpoint before unmount.
    await chrome.tabs.update(sourceTabIds[0], { url: `${baseUrl}/page/Updated-Source`, active: false });
    for (let attempt = 0; attempt < 120; attempt += 1) {
        const tabs = await chrome.tabs.query({ windowId: winId });
        const updated = tabs.find(tab => tab.id === sourceTabIds[0]);
        if (updated && /^Updated-Source/.test(updated.title || '')) break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    const switched = await s.service.switchSession(winId, sessionBId, { bridgeUrl: 'about:blank' });
    const finalTabs = await chrome.tabs.query({ windowId: winId });
    let windowStillOpen = true;
    try { await chrome.windows.get(winId); } catch { windowStillOpen = false; }
    const storageAfter = await chrome.storage.local.get(['windowToSession']);
    const sessionB = await s.repository.getSession(sessionBId);
    const b2Links = await s.repository.getLiveLinksForLogical(b2LogicalId);
    const sourceNodes = [];
    for (const logicalId of sourceLogicalIds) sourceNodes.push(await s.repository.getNode(logicalId));
    const afterTree = await s.bookmarkTreeSnapshot();
    const newSamples = s.tabCountSamples.slice(samplesBefore).filter(sample => sample.windowId === winId);
    const bridgeCreateSample = newSamples.find(sample => sample.op === 'create' && sample.url === 'about:blank');
    const bridgeRemoveSample = newSamples.find(sample => sample.op === 'remove' && sample.tabId === switched.bridgeTabId);
    const zeroTabEventsAfter = s.zeroTabEvents.slice(zeroBefore);
    s.state.winOtherPlaceholder = null;
    return {
        switched,
        finalTabUrls: finalTabs.map(tab => tab.pendingUrl || tab.url),
        finalTabCount: finalTabs.length,
        windowStillOpen,
        storageMap: storageAfter.windowToSession || null,
        mappedSessionId: storageAfter.windowToSession ? storageAfter.windowToSession[String(winId)] : null,
        lastBoundWindowId: sessionB.lastBoundWindowId,
        b2Links: b2Links.map(link => ({ nativeTabId: link.nativeTabId, windowId: link.windowId, logicalId: link.logicalId })),
        sourceNodeUrls: sourceNodes.map(node => node?.url || null),
        sourceNodeTitles: sourceNodes.map(node => node?.title || null),
        sourceLogicalIds,
        minSampleCount: newSamples.length > 0 ? Math.min(...newSamples.map(sample => sample.count)) : null,
        sampleCount: newSamples.length,
        bridgeCreateSample,
        bridgeRemoveSample,
        zeroTabEventsAfter,
        bookmarkAccessDelta: s.bookmarkAccess.count - bookmarkCallsBefore,
        bookmarkTreeUnchanged: JSON.stringify(beforeTree) === JSON.stringify(afterTree),
        messagesDuringSwitch: s.sentMessages.slice(messageCountBefore).map(message => ({ type: message.type, windowId: message.windowId, sessionId: message.sessionId }))
    };
}"""

FLOW_BIND_OTHER_SCRIPT = r"""async ({ baseUrl }) => {
    const s = window.__svc;
    const { sessionAId } = s.state;
    const winOther = await chrome.windows.create({ url: `${baseUrl}/page/Other-Client`, focused: false });
    for (let attempt = 0; attempt < 120; attempt += 1) {
        const tabs = await chrome.tabs.query({ windowId: winOther.id });
        if (tabs.length >= 1 && /^Other-Client/.test(tabs[0].title || '')) break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    await s.service.bindWindowToSession(winOther.id, sessionAId);
    s.state.winOtherId = winOther.id;
    const storage = await chrome.storage.local.get(['windowToSession']);
    return { winOtherId: winOther.id, storageMap: storage.windowToSession || null };
}"""

FLOW_TRIGGER_DELTA_SCRIPT = r"""async () => {
    const s = window.__svc;
    const { b2LogicalId } = s.state;
    s.sentMessages.length = 0;
    const receipt = await s.repository.updateTabMetadata(b2LogicalId, { title: 'Target B2 Updated' });
    await receipt.materialized;
    return { sentCount: s.sentMessages.length, sent: s.sentMessages.slice() };
}"""

FLOW_QUERY_SCRIPT = r"""async () => {
    const s = window.__svc;
    const { winId, sessionAId, sessionBId, b2LogicalId, groupLogicalId } = s.state;
    const { winOtherId } = s.state;
    const page = await s.bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionBId,
        containerId: sessionBId,
        limit: 100000
    });
    const anchorPage = await s.bridge.handleMessage({
        type: 'GET_CONTAINER_PAGE',
        sessionId: sessionBId,
        containerId: groupLogicalId,
        anchorLogicalId: b2LogicalId,
        limit: 5
    });
    const itemIds = page.items.slice(0, 10).map(item => item.logicalId);
    const items = await s.bridge.handleMessage({ type: 'GET_LOGICAL_ITEMS', logicalIds: itemIds });
    const sessions = await s.bridge.handleMessage({ type: 'GET_SESSIONS_LIST' });
    const meta = await s.bridge.handleMessage({ type: 'GET_SESSION_META', windowId: winId });
    const metaOther = await s.bridge.handleMessage({ type: 'GET_SESSION_META', windowId: winOtherId });
    const activeTabs = await chrome.tabs.query({ windowId: winId, active: true });
    const activeTabsOther = await chrome.tabs.query({ windowId: winOtherId, active: true });
    const unknown = await s.bridge.handleMessage({ type: 'NOT_A_REAL_MESSAGE' });
    return {
        metaActiveNativeTabId: meta ? meta.activeNativeTabId : null,
        metaHasActiveNativeTabId: Boolean(meta && Object.prototype.hasOwnProperty.call(meta, 'activeNativeTabId')),
        expectedActiveNativeTabId: activeTabs.length > 0 ? activeTabs[0].id : null,
        metaOtherActiveNativeTabId: metaOther ? metaOther.activeNativeTabId : null,
        metaOtherHasActiveNativeTabId: Boolean(metaOther && Object.prototype.hasOwnProperty.call(metaOther, 'activeNativeTabId')),
        expectedMetaOtherActiveNativeTabId: activeTabsOther.length > 0 ? activeTabsOther[0].id : null,
        page: {
            containerId: page.containerId,
            itemCount: page.items.length,
            childCount: page.childCount,
            hasMoreBefore: page.hasMoreBefore,
            hasMoreAfter: page.hasMoreAfter,
            firstIds: page.items.slice(0, 3).map(item => item.logicalId)
        },
        anchorPage: {
            itemCount: anchorPage.items.length,
            itemIds: anchorPage.items.map(item => item.logicalId),
            includesAnchor: anchorPage.items.some(item => item.logicalId === b2LogicalId),
            hasMoreBefore: anchorPage.hasMoreBefore,
            hasMoreAfter: anchorPage.hasMoreAfter,
            childCount: anchorPage.childCount
        },
        items: { count: items.items.length, itemIds: items.items.map(item => item.logicalId), requestedIds: itemIds },
        sessions,
        meta,
        metaOther,
        unknown,
        sessionIds: { winId, sessionAId, sessionBId, winOtherId }
    };
}"""

FLOW_RESTORE_FAILURE_SCRIPT = r"""async () => {
    const s = window.__svc;
    const { LogicalRepository, SessionService } = window.__sessionTest;
    const { sessionAId, sessionBId, winId } = s.state;
    const beforeTree = await s.bookmarkTreeSnapshot();
    const bookmarkCallsBefore = s.bookmarkAccess.count;
    const focusCalls = [];
    const stubLiveSync = {
        isInternalTab: () => false,
        async syncWindowToSession() {},
        async unmountLogicalIds() { return { unmountedIds: [], failedIds: [] }; },
        async focusOrMountLogicalTab(windowId, logicalId) { focusCalls.push({ windowId, logicalId }); return { logicalId }; }
    };
    const restoreService = new SessionService({
        chrome: s.observedChrome,
        repository: s.repository,
        liveSync: stubLiveSync,
        bookmarkShadow: s.bookmarkShadow,
        storage: chrome.storage.local
    });
    await restoreService.init();
    const mockWindows = new Map([
        [901, { id: 901, type: 'normal', state: 'normal' }],
        [902, { id: 902, type: 'normal', state: 'normal' }]
    ]);
    const events = [];
    let createCount = 0;
    let nextMockId = 950;
    const failRuntime = {
        getAll: async () => [...mockWindows.values()].map(win => ({ ...win })),
        create: async data => {
            createCount += 1;
            events.push(['create', data]);
            if (createCount === 2) throw new Error('injected mock restore failure');
            const id = nextMockId++;
            mockWindows.set(id, { id, type: 'normal', state: data.state || 'normal' });
            events.push(['created', id]);
            return { id, type: 'normal', state: data.state || 'normal', tabs: [] };
        },
        remove: async id => {
            events.push(['remove', id]);
            if (!mockWindows.has(id)) throw new Error(`No mock window with id ${id}`);
            mockWindows.delete(id);
        },
        update: async (id, info) => {
            events.push(['update', id, info]);
            const win = mockWindows.get(id);
            if (win && info?.state) win.state = info.state;
            return win ? { ...win } : null;
        }
    };
    restoreService.windowRuntime = failRuntime;
    const storageBefore = await chrome.storage.local.get(['windowToSession']);
    const bindingsBefore = { ...restoreService.windowToSession };
    let failureMessage = null;
    try {
        await restoreService.restoreWorkspace({
            id: 'restore-failure-snapshot',
            sessions: [
                { sessionId: sessionBId, windowId: 901 },
                { sessionId: sessionAId, windowId: 902 }
            ]
        });
    } catch (error) {
        failureMessage = String((error && error.message) || error);
    }
    const storageAfter = await chrome.storage.local.get(['windowToSession']);
    const afterTree = await s.bookmarkTreeSnapshot();
    let missingMessage = null;
    let missingCode = null;
    const createdBeforeMissing = events.length;
    try {
        await restoreService.restoreWorkspace({
            id: 'restore-missing-session',
            sessions: [{ sessionId: 'missing-session', windowId: 901 }]
        });
    } catch (error) {
        missingMessage = String((error && error.message) || error);
        missingCode = error && error.code ? error.code : null;
    }
    return {
        failureMessage,
        oldWindowsSurvive: mockWindows.has(901) && mockWindows.has(902),
        mockWindowIds: [...mockWindows.keys()],
        events,
        createAttempts: events.filter(event => event[0] === 'create').length,
        oldWindowRemoveAttempts: events.filter(event => event[0] === 'remove' && (event[1] === 901 || event[1] === 902)).length,
        createdReplacementId: events.find(event => event[0] === 'created')?.[1] ?? null,
        createdReplacementRemoved: events.some(event => event[0] === 'remove' && event[1] === events.find(item => item[0] === 'created')?.[1]),
        focusCallCount: focusCalls.length,
        storageWindowToSessionUnchanged: JSON.stringify(storageBefore.windowToSession || {}) === JSON.stringify(storageAfter.windowToSession || {}),
        storageStillHasRealBinding: Boolean(storageAfter.windowToSession && storageAfter.windowToSession[String(winId)] === sessionBId),
        bindingsRestored: JSON.stringify(bindingsBefore) === JSON.stringify(restoreService.windowToSession),
        missingMessage,
        missingCode,
        missingValidationCreatedNoWindows: events.length === createdBeforeMissing,
        bookmarkAccessDelta: s.bookmarkAccess.count - bookmarkCallsBefore,
        bookmarkTreeUnchanged: JSON.stringify(beforeTree) === JSON.stringify(afterTree)
    };
}"""


FLOW_UNMOUNT_FAILURE_SCRIPT = r"""async ({ baseUrl }) => {
    const s = window.__svc;
    const { sessionBId } = s.state;
    const beforeTree = await s.bookmarkTreeSnapshot();
    const bookmarkCallsBefore = s.bookmarkAccess.count;
    const sessionFail = await s.service.createSession({ name: 'Unmount Failure Session' });
    const failureWin = await chrome.windows.create({ url: `${baseUrl}/page/Source-Unmount-Fail`, focused: false });
    const failureWinId = failureWin.id;
    for (let attempt = 0; attempt < 120; attempt += 1) {
        const tabs = await chrome.tabs.query({ windowId: failureWinId });
        if (tabs.length >= 1 && /^Source-Unmount-Fail/.test(tabs[0].title || '')) break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    await s.service.bindWindowToSession(failureWinId, sessionFail.sessionId);
    const originalUnmount = s.liveSync.unmountLogicalIds.bind(s.liveSync);
    let switchError = null;
    try {
        s.liveSync.unmountLogicalIds = async () => { throw new Error('injected unmount failure'); };
        await s.service.switchSession(failureWinId, sessionBId);
    } catch (error) {
        switchError = String((error && error.message) || error);
    } finally {
        s.liveSync.unmountLogicalIds = originalUnmount;
    }
    const tabsAfter = await chrome.tabs.query({ windowId: failureWinId });
    let windowStillOpen = true;
    try { await chrome.windows.get(failureWinId); } catch { windowStillOpen = false; }
    const storageAfter = await chrome.storage.local.get(['windowToSession']);
    const expectedBridgeUrl = chrome.runtime.getURL('mru/popup.html?bridge=workspace');
    const result = {
        switchError,
        windowStillOpen,
        tabUrls: tabsAfter.map(tab => tab.pendingUrl || tab.url),
        hasBridgeTab: tabsAfter.some(tab => {
            const url = tab.pendingUrl || tab.url;
            return url === expectedBridgeUrl || url === 'about:blank';
        }),
        protectedInternalSize: s.service.protectedBridgeTabIds.size,
        protectedLiveSyncSize: s.liveSync.protected.size,
        mappedSessionId: storageAfter.windowToSession ? storageAfter.windowToSession[String(failureWinId)] : null,
        expectedSessionId: sessionFail.sessionId,
        sourceTabStillPresent: tabsAfter.some(tab => /Source-Unmount-Fail/.test(tab.title || '')),
        bookmarkAccessDelta: s.bookmarkAccess.count - bookmarkCallsBefore,
        bookmarkTreeUnchanged: JSON.stringify(beforeTree) === JSON.stringify(await s.bookmarkTreeSnapshot())
    };
    try { await chrome.windows.remove(failureWinId); } catch { /* best-effort cleanup */ }
    return result;
}"""

FLOW_CROSS_SESSION_MOVE_SCRIPT = r"""async () => {
    const s = window.__svc;
    const { sessionBId, sourceLogicalIds } = s.state;
    const logicalId = sourceLogicalIds[0];
    s.sentMessages.length = 0;
    const receipt = await s.repository.moveNodes([logicalId], sessionBId, { endOfContainer: true });
    await receipt.materialized;
    return { logicalId, sent: s.sentMessages.slice() };
}"""


class SourcePageHandler(SimpleHTTPRequestHandler):
    """Serves static local HTML pages used as real native tab targets."""

    def log_message(self, fmt, *args):  # noqa: A003 - keep test output quiet
        return

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        parsed = urlparse(self.path)
        if parsed.path.startswith("/page/"):
            title = unquote(parsed.path[len("/page/"):]) or "Page"
            escaped = title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            body = f"<!doctype html><html><head><meta charset='utf-8'><title>{escaped}</title></head><body>{escaped}</body></html>".encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()


def find_chromium_executable(explicit=None):
    """Resolve the installed Chromium executable, preferring the pinned ms-playwright chromium-1243 layout."""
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
        for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


def prepare_extension_copy(extension_dir):
    """Create an isolated extension copy with a minimal worker and injected harness/client pages; the repository src folder is untouched."""
    shutil.copytree(REPO_ROOT / "src", extension_dir, dirs_exist_ok=True)
    (extension_dir / "session-service-test.html").write_text(TEST_PAGE, encoding="utf-8")
    (extension_dir / "session-service-test.js").write_text(TEST_MODULE, encoding="utf-8")
    (extension_dir / "session-service-client.html").write_text(CLIENT_PAGE, encoding="utf-8")
    (extension_dir / "session-service-client.js").write_text(CLIENT_SCRIPT, encoding="utf-8")
    (extension_dir / "session-service-test-worker.js").write_text(WORKER_SCRIPT, encoding="utf-8")
    manifest_path = extension_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["background"] = {"service_worker": "session-service-test-worker.js", "type": "module"}
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")


def wait_for(predicate, timeout=8.0, interval=0.05, message="Timed out waiting for condition"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    raise RuntimeError(message)


def open_extension_page(context, url, ready_expression, error_expression=None):
    page = context.new_page()
    page.goto(url, wait_until="load")
    wait_for(lambda: page.evaluate(ready_expression), timeout=15.0, message=f"Timed out waiting for {url}")
    if error_expression:
        error = page.evaluate(error_expression)
        if error:
            raise RuntimeError(f"Harness page failed to load: {error}")
    return page


def run_browser_flow(args, artifacts_dir, profile_dir, extension_dir, evidence):
    local_app_data = Path(os.environ.get("LOCALAPPDATA", ""))
    del local_app_data
    handler = SourcePageHandler
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    server_thread = Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    executable = find_chromium_executable(args.browser_executable)
    evidence["browserExecutable"] = executable
    database_name = f"it-session-service-{int(time.time())}-{os.getpid()}-{os.urandom(3).hex()}"
    evidence["databaseName"] = database_name
    page_logs = []

    try:
        with sync_playwright() as playwright:
            launch_options = {
                "channel": "chromium",
                "headless": not args.headed,
                "viewport": {"width": 1200, "height": 850},
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension_dir}", f"--load-extension={extension_dir}"]
            }
            if executable:
                launch_options["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile_dir), **launch_options)
            try:
                context.set_default_timeout(30000)
                worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
                extension_id = urlparse(worker.url).netloc
                evidence["extensionId"] = extension_id
                evidence["userAgent"] = worker.evaluate("navigator.userAgent")

                driver = open_extension_page(
                    context,
                    f"chrome-extension://{extension_id}/session-service-test.html",
                    "() => window.__sessionTestReady === true",
                    "() => window.__sessionTestError || null"
                )
                driver.on("console", lambda message: page_logs.append({"page": "driver", "type": message.type, "text": message.text}))
                driver.on("pageerror", lambda error: page_logs.append({"page": "driver", "type": "pageerror", "text": str(error)}))

                setup = driver.evaluate(SETUP_SCRIPT, {"dbName": database_name, "baseUrl": base_url})
                assert setup["ready"] is True and setup["bookmarkAccess"] == 0, setup
                evidence["flows"] = {}

                # Flow 1: createSession/bindWindowToSession/renameSession through real chrome.storage.local and zero bookmark access.
                lifecycle = driver.evaluate(FLOW_LIFECYCLE_SCRIPT, {"baseUrl": base_url})
                evidence["flows"]["lifecycle"] = lifecycle
                assert lifecycle["sessionIdIsUuid"] is True, lifecycle
                assert lifecycle["sessionIdIsNotBookmarkId"] is True, lifecycle
                assert lifecycle["boundLastWindowId"] == lifecycle["winId"], lifecycle
                assert lifecycle["repoLastBoundWindowId"] == lifecycle["winId"], lifecycle
                assert lifecycle["mappingValue"] == lifecycle["sessionAId"], lifecycle
                assert lifecycle["mappingKeyIsString"] is True, lifecycle
                assert lifecycle["renamedName"] == "Renamed Real Session A", lifecycle
                assert lifecycle["storedName"] == "Renamed Real Session A", lifecycle
                assert lifecycle["sourceTabCount"] == 2, lifecycle
                assert lifecycle["sourceLinkCount"] == 2, lifecycle
                assert lifecycle["liveSyncSyncCalls"] >= 1, lifecycle
                assert lifecycle["bookmarkAccessDelta"] == 0, lifecycle
                assert lifecycle["bookmarkTreeUnchanged"] is True, lifecycle
                assert lifecycle["shadowFlushCount"] >= 1, lifecycle

                # Flow 2: real switchSession on a real window containing only non-internal native tabs.
                switched = driver.evaluate(FLOW_SWITCH_SCRIPT, {"baseUrl": base_url})
                evidence["flows"]["switchSession"] = switched
                assert switched["switched"]["sessionId"] == switched["mappedSessionId"], switched
                assert switched["mappedSessionId"] == lifecycle["sessionBId"], switched
                assert switched["lastBoundWindowId"] == lifecycle["winId"], switched
                assert switched["windowStillOpen"] is True, switched
                assert switched["switched"]["mountedLogicalId"] == lifecycle["b2LogicalId"], switched
                assert switched["switched"]["bridgeClosed"] is True, switched
                assert switched["bridgeCreateSample"] is not None, switched
                assert switched["bridgeRemoveSample"] is not None, switched
                assert switched["zeroTabEventsAfter"] == [], switched
                assert switched["minSampleCount"] is not None and switched["minSampleCount"] >= 1, switched
                assert any(url == f"{base_url}/page/Target-B2" for url in switched["finalTabUrls"]), switched
                assert all(url != "about:blank" for url in switched["finalTabUrls"]), switched
                assert any(link["windowId"] == lifecycle["winId"] and link["logicalId"] == lifecycle["b2LogicalId"] for link in switched["b2Links"]), switched
                assert any(url == f"{base_url}/page/Updated-Source" for url in switched["sourceNodeUrls"]), switched
                assert any(title == "Updated-Source" for title in switched["sourceNodeTitles"]), switched
                assert switched["bookmarkAccessDelta"] == 0, switched
                assert switched["bookmarkTreeUnchanged"] is True, switched

                # Flow 3: bind a second real window to session A and verify real chrome.runtime message routing between client pages.
                other = driver.evaluate(FLOW_BIND_OTHER_SCRIPT, {"baseUrl": base_url})
                evidence["flows"]["otherWindow"] = other
                assert other["storageMap"][str(other["winOtherId"])] == lifecycle["sessionAId"], other

                client_a = open_extension_page(context, f"chrome-extension://{extension_id}/session-service-client.html", "() => Array.isArray(window.__clientMessages)")
                client_b = open_extension_page(context, f"chrome-extension://{extension_id}/session-service-client.html", "() => Array.isArray(window.__clientMessages)")
                client_a.on("pageerror", lambda error: page_logs.append({"page": "client-a", "type": "pageerror", "text": str(error)}))
                client_b.on("pageerror", lambda error: page_logs.append({"page": "client-b", "type": "pageerror", "text": str(error)}))
                client_a.evaluate("(windowId) => { window.__clientWindowId = windowId; window.__clientMessages.length = 0; window.__filteredMessages.length = 0; }", lifecycle["winId"])
                client_b.evaluate("(windowId) => { window.__clientWindowId = windowId; window.__clientMessages.length = 0; window.__filteredMessages.length = 0; }", other["winOtherId"])

                delta = driver.evaluate(FLOW_TRIGGER_DELTA_SCRIPT)
                evidence["flows"]["deltaSend"] = delta
                assert delta["sentCount"] == 1, delta
                sent_message = delta["sent"][0]
                assert sent_message["type"] == "LOGICAL_NODES_CHANGED", sent_message
                assert sent_message["windowId"] == lifecycle["winId"], sent_message
                assert sent_message["sessionId"] == lifecycle["sessionBId"], sent_message
                assert len(sent_message["upserts"]) == 1, sent_message
                assert sent_message["upserts"][0]["logicalId"] == lifecycle["b2LogicalId"], sent_message
                assert sent_message["upserts"][0]["title"] == "Target B2 Updated", sent_message
                assert "logicalTabs" not in sent_message, sent_message

                def client_state(page):
                    return page.evaluate("() => ({ raw: window.__clientMessages, filtered: window.__filteredMessages })")

                wait_for(
                    lambda: any(message.get("type") == "LOGICAL_NODES_CHANGED" and message.get("windowId") == lifecycle["winId"] for message in client_state(client_a)["filtered"]),
                    timeout=8.0,
                    message="Bound window client did not receive LOGICAL_NODES_CHANGED over chrome.runtime"
                )
                # Give the broadcast message a moment to reach the unrelated client page before asserting filtering.
                time.sleep(0.25)
                client_a_state = client_state(client_a)
                client_b_state = client_state(client_b)
                evidence["flows"]["runtimeRouting"] = {"clientA": client_a_state, "clientB": client_b_state}
                assert any(message.get("type") == "LOGICAL_NODES_CHANGED" and message.get("sessionId") == lifecycle["sessionBId"] for message in client_a_state["filtered"]), client_a_state
                assert all(message.get("windowId") == lifecycle["winId"] for message in client_a_state["filtered"]), client_a_state
                assert client_b_state["filtered"] == [], client_b_state
                assert any(message.get("type") == "LOGICAL_NODES_CHANGED" and message.get("windowId") == lifecycle["winId"] for message in client_b_state["raw"]), client_b_state
                bound_delta = next(message for message in client_a_state["filtered"] if message.get("type") == "LOGICAL_NODES_CHANGED")
                assert len(bound_delta["upserts"]) == 1, bound_delta
                assert bound_delta["upserts"][0]["logicalId"] == lifecycle["b2LogicalId"], bound_delta

                # Flow 4: bounded query protocol over real IndexedDB.
                queries = driver.evaluate(FLOW_QUERY_SCRIPT)
                evidence["flows"]["queries"] = queries
                assert queries["page"]["containerId"] == lifecycle["sessionBId"], queries
                assert queries["page"]["itemCount"] == 25, queries
                assert queries["page"]["childCount"] == 41, queries
                assert queries["page"]["hasMoreBefore"] is False, queries
                assert queries["page"]["hasMoreAfter"] is True, queries
                assert queries["anchorPage"]["itemCount"] == 1, queries
                assert queries["anchorPage"]["includesAnchor"] is True, queries
                assert queries["anchorPage"]["childCount"] == 1, queries
                assert queries["items"]["count"] == 10, queries
                assert queries["items"]["itemIds"] == queries["items"]["requestedIds"], queries
                assert len(queries["sessions"]["sessions"]) == 2, queries
                assert all("logicalTabs" not in session for session in queries["sessions"]["sessions"]), queries
                assert "https://" not in json.dumps(queries["sessions"]), queries
                assert queries["meta"]["sessionId"] == lifecycle["sessionBId"], queries
                assert queries["meta"]["lastActiveLogicalId"] == lifecycle["b2LogicalId"], queries
                assert queries["meta"]["logicalTabCount"] == 41, queries
                assert queries["meta"]["rootItemCount"] == 41, queries
                assert queries["metaOther"]["sessionId"] == lifecycle["sessionAId"], queries
                assert queries["metaHasActiveNativeTabId"] is True, queries
                assert queries["metaActiveNativeTabId"] == queries["expectedActiveNativeTabId"], queries
                assert queries["metaOtherHasActiveNativeTabId"] is True, queries
                assert queries["metaOtherActiveNativeTabId"] == queries["expectedMetaOtherActiveNativeTabId"], queries
                assert queries["unknown"] is None, queries

                # Flow 5: restoreWorkspace failure safety with mock window runtime hooks.
                restore = driver.evaluate(FLOW_RESTORE_FAILURE_SCRIPT)
                evidence["flows"]["restoreFailure"] = restore
                assert "injected mock restore failure" in (restore["failureMessage"] or ""), restore
                assert restore["oldWindowsSurvive"] is True, restore
                assert restore["oldWindowRemoveAttempts"] == 0, restore
                assert restore["createAttempts"] == 2, restore
                assert restore["createdReplacementRemoved"] is True, restore
                assert restore["storageWindowToSessionUnchanged"] is True, restore
                assert restore["storageStillHasRealBinding"] is True, restore
                assert restore["bindingsRestored"] is True, restore
                assert restore["missingCode"] == "SESSION_NOT_FOUND", restore
                assert restore["missingValidationCreatedNoWindows"] is True, restore
                assert restore["bookmarkAccessDelta"] == 0, restore
                assert restore["bookmarkTreeUnchanged"] is True, restore

                # Flow 6: unmount failure cleanup leaves no unprotected bridge and no stale protection.
                unmount_failure = driver.evaluate(FLOW_UNMOUNT_FAILURE_SCRIPT, {"baseUrl": base_url})
                evidence["flows"]["unmountFailure"] = unmount_failure
                assert "injected unmount failure" in (unmount_failure["switchError"] or ""), unmount_failure
                assert unmount_failure["windowStillOpen"] is True, unmount_failure
                assert unmount_failure["sourceTabStillPresent"] is True, unmount_failure
                assert unmount_failure["hasBridgeTab"] is False, unmount_failure
                assert unmount_failure["protectedInternalSize"] == 0, unmount_failure
                assert unmount_failure["protectedLiveSyncSize"] == 0, unmount_failure
                assert unmount_failure["mappedSessionId"] == unmount_failure["expectedSessionId"], unmount_failure
                assert unmount_failure["bookmarkAccessDelta"] == 0, unmount_failure
                assert unmount_failure["bookmarkTreeUnchanged"] is True, unmount_failure

                # Flow 7: cross-session move emits a removal delta to old-session window and moved/upsert delta to new-session window over real runtime messaging.
                client_a.evaluate("() => { window.__clientMessages.length = 0; window.__filteredMessages.length = 0; }")
                client_b.evaluate("() => { window.__clientMessages.length = 0; window.__filteredMessages.length = 0; }")
                cross_move = driver.evaluate(FLOW_CROSS_SESSION_MOVE_SCRIPT)
                evidence["flows"]["crossSessionMove"] = cross_move
                moved_logical_id = cross_move["logicalId"]
                old_window_message = next((
                    message for message in cross_move["sent"]
                    if message.get("type") == "LOGICAL_NODES_CHANGED"
                    and message.get("windowId") == other["winOtherId"]
                    and message.get("sessionId") == lifecycle["sessionAId"]
                    and any(entry.get("logicalId") == moved_logical_id for entry in message.get("deleted", []))
                ), None)
                assert old_window_message is not None, cross_move
                assert old_window_message.get("crossSessionMoveOut") is True, old_window_message
                assert old_window_message["moved"] == [] and old_window_message["upserts"] == [], old_window_message
                new_window_message = next((
                    message for message in cross_move["sent"]
                    if message.get("type") == "LOGICAL_NODES_CHANGED"
                    and message.get("windowId") == lifecycle["winId"]
                    and message.get("sessionId") == lifecycle["sessionBId"]
                    and (
                        any(entry.get("logicalId") == moved_logical_id for entry in message.get("moved", []))
                        or any(entry.get("logicalId") == moved_logical_id for entry in message.get("upserts", []))
                    )
                ), None)
                assert new_window_message is not None, cross_move
                wait_for(
                    lambda: any(
                        message.get("type") == "LOGICAL_NODES_CHANGED"
                        and message.get("windowId") == other["winOtherId"]
                        and message.get("sessionId") == lifecycle["sessionAId"]
                        and any(entry.get("logicalId") == moved_logical_id for entry in message.get("deleted", []))
                        for message in client_state(client_b)["filtered"]
                    ),
                    timeout=8.0,
                    message="Old-session client did not receive cross-session move removal delta"
                )
                wait_for(
                    lambda: any(
                        message.get("type") == "LOGICAL_NODES_CHANGED"
                        and message.get("windowId") == lifecycle["winId"]
                        and message.get("sessionId") == lifecycle["sessionBId"]
                        and (
                            any(entry.get("logicalId") == moved_logical_id for entry in message.get("moved", []))
                            or any(entry.get("logicalId") == moved_logical_id for entry in message.get("upserts", []))
                        )
                        for message in client_state(client_a)["filtered"]
                    ),
                    timeout=8.0,
                    message="New-session client did not receive cross-session move delta"
                )
                evidence["flows"]["crossSessionMoveClients"] = {
                    "clientA": client_state(client_a),
                    "clientB": client_state(client_b)
                }
                assert all(message.get("windowId") == other["winOtherId"] for message in client_state(client_b)["filtered"]), client_state(client_b)

                assert not [entry for entry in page_logs if entry.get("type") == "pageerror"], page_logs

                # Final bookmark safety: raw tree snapshot unchanged from setup baseline outside service access.
                final_bookmark_state = driver.evaluate(
                    """async () => {
                        const s = window.__svc;
                        const tree = await s.bookmarkTreeSnapshot();
                        return {
                            accessCount: s.bookmarkAccess.count,
                            tree,
                            treeUnchangedFromBaseline: JSON.stringify(tree) === JSON.stringify(s.initialBookmarkTree)
                        };
                    }"""
                )
                assert final_bookmark_state["accessCount"] == 0, final_bookmark_state
                assert final_bookmark_state["treeUnchangedFromBaseline"] is True, final_bookmark_state
                evidence["bookmarkAccessCount"] = final_bookmark_state["accessCount"]
                evidence["bookmarkTreeNodes"] = len(final_bookmark_state["tree"])
            finally:
                context.close()
    finally:
        server.shutdown()
        server.server_close()
        evidence["pageLogs"] = page_logs


def write_evidence(artifacts_dir, evidence):
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    path = artifacts_dir / "verify_session_service.json"
    path.write_text(json.dumps(evidence, indent=2, sort_keys=True), encoding="utf-8")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser-executable", default=None, help="Explicit Chromium executable path")
    parser.add_argument("--headed", action="store_true", help="Run Chromium headed")
    parser.add_argument("--artifacts-dir", default=None, help="Parent directory for the temporary artifact directory")
    parser.add_argument("--keep-profile", action="store_true", help="Retain the disposable profile and extension copy")
    args = parser.parse_args()

    TEMP_OPENCODE.mkdir(parents=True, exist_ok=True)
    stamp = f"{int(time.time())}-{os.getpid()}"
    if args.artifacts_dir:
        parent = Path(args.artifacts_dir)
        parent.mkdir(parents=True, exist_ok=True)
        artifacts_dir = Path(tempfile.mkdtemp(prefix=f"verify-session-service-{stamp}-", dir=str(parent)))
    else:
        artifacts_dir = Path(tempfile.mkdtemp(prefix=f"verify-session-service-{stamp}-", dir=str(TEMP_OPENCODE)))
    profile_dir = Path(tempfile.mkdtemp(prefix=f"verify-session-profile-{stamp}-", dir=str(TEMP_OPENCODE)))
    extension_dir = Path(tempfile.mkdtemp(prefix=f"verify-session-extension-{stamp}-", dir=str(TEMP_OPENCODE)))
    prepare_extension_copy(extension_dir)

    evidence = {
        "script": str(Path(__file__).resolve()),
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "artifactsDir": str(artifacts_dir),
        "profileDir": str(profile_dir),
        "extensionCopy": str(extension_dir),
        "flows": {}
    }
    started = time.monotonic()
    profile_cleaned = False
    extension_cleaned = False
    failure = None
    try:
        run_browser_flow(args, artifacts_dir, profile_dir, extension_dir, evidence)
        evidence["status"] = "passed"
    except Exception:
        failure = traceback.format_exc()
        evidence["error"] = failure
        evidence["status"] = "failed"
    finally:
        if not args.keep_profile:
            try:
                shutil.rmtree(profile_dir)
                profile_cleaned = True
            except OSError as error:
                evidence["profileCleanupError"] = str(error)
            try:
                shutil.rmtree(extension_dir)
                extension_cleaned = True
            except OSError as error:
                evidence["extensionCleanupError"] = str(error)
        evidence["profileCleaned"] = profile_cleaned
        evidence["extensionCleaned"] = extension_cleaned
        evidence["durationMs"] = round((time.monotonic() - started) * 1000, 2)
        artifact_path = write_evidence(artifacts_dir, evidence)
    if failure is not None:
        print(f"FAILED; evidence written to {artifact_path}")
        raise RuntimeError(failure)
    print("PASS: real Chromium SessionService storage/binding, switchSession bridge safety, runtime event routing, bounded queries, restore failure safety, and zero bookmark access")
    print(f"Evidence: {artifact_path}")
    print(f"Profile: {profile_dir} (cleaned={profile_cleaned})")
    print(f"Extension copy: {extension_dir} (cleaned={extension_cleaned})")


if __name__ == "__main__":
    main()

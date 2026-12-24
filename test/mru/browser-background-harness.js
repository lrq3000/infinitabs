// Real-Chromium service-worker harness for the MRU logical-identity browser regression.
// The test copies this file into the temporary extension root and points the temporary manifest's service worker at it
// so the shipped core modules and src/mru/wiring.js run in an actual MV3 worker with real IndexedDB and Chrome APIs,
// without requiring the (separately owned) production background.js cutover to be present on this branch.
import { LogicalStore } from './core/logical-store.js';
import { MutationPipeline } from './core/mutation-pipeline.js';
import { LogicalRepository } from './core/logical-repository.js';
import { SessionService } from './core/session-service.js';
import { SessionEventBridge } from './core/session-event-bridge.js';
import { LogicalSearch } from './core/logical-search.js';
import { createMruChromeAdapter } from './mru/wiring.js';

const bookmarkAccess = [];
let bookmarksInstrumented = false;
try {
    const original = chrome.bookmarks;
    if (original) {
        const wrapped = new Proxy(original, {
            get(target, prop, receiver) {
                bookmarkAccess.push(String(prop));
                return Reflect.get(target, prop, receiver);
            }
        });
        Object.defineProperty(chrome, 'bookmarks', { value: wrapped, configurable: true, writable: true });
        bookmarksInstrumented = true;
    }
} catch {
    bookmarksInstrumented = false;
}

const store = new LogicalStore({});
const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
const repository = new LogicalRepository({
    store,
    pipeline,
    cacheSize: 256,
    createUuid: () => crypto.randomUUID(),
    clock: () => Date.now()
});
const sessionService = new SessionService({ chrome, repository, storage: chrome.storage.local });
const eventBridge = new SessionEventBridge({
    repository,
    getWindowToSession: () => sessionService.windowToSession,
    sendMessage: message => {
        try {
            const result = chrome.runtime.sendMessage(message);
            return result && typeof result.catch === 'function' ? result.catch(() => {}) : Promise.resolve();
        } catch {
            return Promise.resolve();
        }
    },
    maxPageSize: 200,
    chrome
});
sessionService.setEventBridge(eventBridge);
const logicalSearch = new LogicalSearch({ repository });
let mru = null;

const seedStorageKey = 'mruTestSeed';

async function attachLive(nativeTab, logicalId) {
    const receipt = await repository.attachLive({
        nativeTabId: nativeTab.id,
        windowId: nativeTab.windowId,
        groupId: nativeTab.groupId ?? -1,
        index: nativeTab.index ?? 0,
        url: nativeTab.url ?? '',
        title: nativeTab.title ?? ''
    }, logicalId);
    await receipt.materialized;
}

async function bindWindow(windowId, sessionId) {
    if (sessionService.getWindowSession(windowId) === sessionId) return;
    await sessionService.bindWindowToSession(windowId, sessionId, { syncLive: false, scheduleShadow: false });
}

async function mountLogical(windowId, logicalId) {
    const node = await repository.getNode(logicalId);
    if (!node || node.kind !== 'tab') return { action: 'skipped', reason: 'not-a-tab', logicalId };
    const links = await repository.getLiveLinksForLogical(logicalId);
    for (const link of links) {
        try {
            const native = await chrome.tabs.get(link.nativeTabId);
            if (native) {
                await chrome.tabs.update(link.nativeTabId, { active: true });
                try { await chrome.windows.update(native.windowId, { focused: true }); } catch { /* Focus is best effort. */ }
                return { action: 'focused', tabId: link.nativeTabId, logicalId };
            }
        } catch {
            const detachReceipt = await repository.detachLive(link.nativeTabId, { expectedLogicalId: logicalId });
            await detachReceipt.materialized;
        }
    }
    const created = await chrome.tabs.create({ windowId, url: node.url, active: true });
    await attachLive(created, logicalId);
    try { await chrome.windows.update(windowId, { focused: true }); } catch { /* Focus is best effort. */ }
    return { action: 'mounted', tabId: created.id, logicalId };
}

async function unmountLogical(logicalIds) {
    const unmountedIds = [];
    const failedIds = [];
    for (const logicalId of logicalIds) {
        let links = [];
        try { links = await repository.getLiveLinksForLogical(logicalId); }
        catch { failedIds.push(logicalId); continue; }
        for (const link of links) {
            try { await chrome.tabs.remove(link.nativeTabId); }
            catch { /* The native tab may already be gone. */ }
            const detachReceipt = await repository.detachLive(link.nativeTabId, { expectedLogicalId: logicalId });
            await detachReceipt.materialized;
        }
        if (links.length) unmountedIds.push(logicalId);
    }
    return { unmountedIds, failedIds };
}

const bridge = {
    focusOrMountLogicalTab: (windowId, logicalId) => mountLogical(windowId, logicalId),
    unmountLogicalIds: logicalIds => unmountLogical(logicalIds)
};

let readyPromise = null;
const runtime = {
    ready() {
        if (!readyPromise) {
            readyPromise = (async () => {
                await repository.init();
                await sessionService.init();
                await restoreFixtureBindings();
                eventBridge.start();
            })().catch(error => { readyPromise = null; throw error; });
        }
        return readyPromise;
    }
};

async function restoreFixtureBindings() {
    const stored = (await chrome.storage.local.get(seedStorageKey))?.[seedStorageKey];
    if (!stored?.nodes?.length) return;
    let tabs = [];
    try { tabs = await chrome.tabs.query({}); } catch { tabs = []; }
    const nativeIds = new Set(tabs.map(tab => tab.id));
    const claimedTabs = new Set();
    // Chrome does not restore fixture pages across process restart; detach every persisted live link whose native tab is gone so no stale native attachment remains.
    if (repository.liveByNativeTabId && typeof repository.liveByNativeTabId.keys === 'function') {
        for (const nativeTabId of [...repository.liveByNativeTabId.keys()]) {
            if (nativeIds.has(nativeTabId)) { claimedTabs.add(nativeTabId); continue; }
            const link = await repository.store.read('liveLinks', nativeTabId).catch(() => null);
            const logicalId = link?.logicalId || repository.liveByNativeTabId.get(nativeTabId);
            if (!logicalId) continue;
            const detachReceipt = await repository.detachLive(nativeTabId, { expectedLogicalId: logicalId });
            await detachReceipt.materialized;
        }
    }
    for (const seed of stored.nodes) {
        const links = await repository.getLiveLinksForLogical(seed.logicalId);
        for (const link of links) {
            if (nativeIds.has(link.nativeTabId)) claimedTabs.add(link.nativeTabId);
            else {
                const detachReceipt = await repository.detachLive(link.nativeTabId, { expectedLogicalId: seed.logicalId });
                await detachReceipt.materialized;
            }
        }
    }
    for (const seed of stored.nodes) {
        // Fixture seeds deleted or restored during earlier steps may no longer exist; live links persisted in IndexedDB already cover restored replacements.
        const node = await repository.getNode(seed.logicalId);
        if (!node) continue;
        const existing = await repository.getLiveLinksForLogical(seed.logicalId);
        if (existing.some(link => nativeIds.has(link.nativeTabId))) {
            const link = existing.find(item => nativeIds.has(item.nativeTabId));
            await bindWindow(link.windowId, seed.sessionId);
            continue;
        }
        const tab = tabs.find(candidate => !claimedTabs.has(candidate.id) && candidate.url === seed.url && /^https?:/i.test(candidate.url));
        if (!tab) continue;
        claimedTabs.add(tab.id);
        await attachLive(tab, seed.logicalId);
        await bindWindow(tab.windowId, seed.sessionId);
    }
}

mru = createMruChromeAdapter({
    chrome,
    repository,
    liveSync: bridge,
    sessionService,
    windowToSessionRef: () => sessionService.windowToSession,
    getWindowSessionId: windowId => sessionService.getWindowSession(windowId),
    focusOrMount: (windowId, logicalId) => bridge.focusOrMountLogicalTab(windowId, logicalId),
    bindSession: (windowId, sessionId) => sessionService.bindWindowToSession(windowId, sessionId, { syncLive: false, scheduleShadow: false }),
    initialize: () => runtime.ready(),
    logger: console
});
// Register window-focus and command listeners synchronously so MV3 wake events keep working.
mru.start();
// Mirror the production background window-removal glue so a closed switcher clears worker-owned popup ownership.
chrome.windows.onRemoved?.addListener(windowId => { mru.windowRemoved(windowId); });
chrome.tabs.onActivated?.addListener(activeInfo => {
    runtime.ready().then(() => mru.ready()).then(() => mru.run(mru.observeCurrent(activeInfo.windowId))).catch(() => {});
});

async function testState() {
    await runtime.ready();
    await mru.ready();
    const visits = mru.recencyStore.entries().map(record => ({ logicalId: record.logicalId, lastViewedAt: record.lastViewedAt, sequence: record.sequence }));
    const recovery = await mru.recoveryStore.list();
    return {
        windowToSession: { ...sessionService.windowToSession },
        sessions: await repository.listSessions(),
        visits,
        recovery: recovery.map(record => ({ recoveryId: record.recoveryId, logicalId: record.logicalId ?? null, restoredLogicalId: record.restoredLogicalId ?? null, title: record.title, url: record.url, sourceSessionId: record.sourceSessionId, lastViewedAt: record.lastViewedAt, deletedAt: record.deletedAt })),
        bookmarks: { instrumented: bookmarksInstrumented, calls: [...bookmarkAccess] },
        catalog: [...mru.service.catalog.values()].map(item => ({ logicalId: item.logicalId, sessionId: item.sessionId, liveTabIds: [...(item.liveTabIds || [])], title: item.title, url: item.url }))
    };
}

async function buildSessionState(windowId) {
    // Bounded fixture projection for the sidebar's normal tree; real sidebar components consume the same legacy response shape.
    const sessionId = sessionService.getWindowSession(windowId);
    if (!sessionId) return null;
    const meta = await repository.getSession(sessionId);
    if (!meta) return null;
    const page = await repository.getContainerPage(sessionId, { limit: 500 });
    const activeTabs = await chrome.tabs.query({ windowId, active: true }).catch(() => []);
    const activeLogicalId = activeTabs[0] ? repository.liveByNativeTabId?.get?.(activeTabs[0].id) ?? null : null;
    const logicalTabs = [];
    const groups = {};
    let index = 0;
    for (const item of page.items || []) {
        if (item.kind === 'group') {
            groups[item.logicalId] = {
                groupId: item.logicalId, title: `${item.name ?? ''} [${item.color ?? 'grey'}]`, color: item.color ?? 'grey', indexInSession: index++
            };
            continue;
        }
        const liveSet = repository.liveByLogicalId?.get?.(item.logicalId);
        logicalTabs.push({
            logicalId: item.logicalId,
            sessionId,
            title: item.title ?? '',
            url: item.url ?? '',
            liveTabIds: liveSet && typeof liveSet[Symbol.iterator] === 'function' ? [...liveSet] : [],
            groupId: item.containerId && item.containerId !== sessionId ? item.containerId : null,
            indexInSession: index++,
            lastSavedUrl: item.url ?? '',
            bookmarkId: null
        });
    }
    return { sessionId, name: meta.name, lastActiveLogicalTabId: activeLogicalId, logicalTabs, groups };
}

async function broadcastStateForSession(sessionId) {
    for (const [windowKey, boundSessionId] of Object.entries(sessionService.windowToSession)) {
        if (boundSessionId !== sessionId) continue;
        const windowId = Number(windowKey);
        const session = await buildSessionState(windowId);
        if (!session) continue;
        try { await chrome.runtime.sendMessage({ type: 'STATE_UPDATED', windowId, session }); } catch { /* No sidebar page may be listening yet. */ }
    }
}

async function seedFixture(message) {
    await runtime.ready();
    const urls = message.urls || {};
    const windowId = Number(message.windowId);
    const windows = await chrome.windows.getAll({ populate: true });
    const tabs = await chrome.tabs.query({});
    const sourceSessionReceipt = await repository.createSession({ name: 'Source' });
    await sourceSessionReceipt.materialized;
    const savedSessionReceipt = await repository.createSession({ name: 'Saved' });
    await savedSessionReceipt.materialized;
    const sourceSessionId = sourceSessionReceipt.value.sessionId;
    const savedSessionId = savedSessionReceipt.value.sessionId;
    const logicalIds = {};
    const liveTabIds = {};
    const nodes = [];
    for (const name of ['A', 'B', 'C']) {
        const url = urls[name];
        if (!url) continue;
        const title = message.titles?.[name] || `PR40 active tab ${name}`;
        const receipt = await repository.createTab({ sessionId: sourceSessionId, containerId: sourceSessionId, url, title, anchorLogicalId: null, relation: 'after' });
        await receipt.materialized;
        const node = receipt.value;
        logicalIds[name] = node.logicalId;
        nodes.push({ name, logicalId: node.logicalId, sessionId: sourceSessionId, url, title });
        const nativeTab = tabs.find(tab => tab.url === url) || tabs.find(tab => tab.url?.startsWith(url.split('?')[0] + '?') && tab.url.endsWith('?' + name));
        if (nativeTab) {
            await attachLive(nativeTab, node.logicalId);
            liveTabIds[name] = nativeTab.id;
        }
    }
    for (const name of ['D', 'E', 'F']) {
        const url = urls[name];
        if (!url) continue;
        const title = message.titles?.[name] || `Saved ${name}`;
        const receipt = await repository.createTab({ sessionId: savedSessionId, containerId: savedSessionId, url, title, anchorLogicalId: null, relation: 'after' });
        await receipt.materialized;
        logicalIds[name] = receipt.value.logicalId;
        nodes.push({ name, logicalId: receipt.value.logicalId, sessionId: savedSessionId, url, title });
    }
    if (Number.isFinite(windowId)) await bindWindow(windowId, sourceSessionId);
    await chrome.storage.local.set({ [seedStorageKey]: { nodes, sessions: { source: sourceSessionId, saved: savedSessionId } } });
    await mru.ready();
    await mru.refreshWorkingSetCatalog();
    if (logicalIds.A && Number.isFinite(windowId)) await mru.observeLogicalVisit(logicalIds.A, windowId);
    await broadcastStateForSession(sourceSessionId);
    return { logicalIds, liveTabIds, sessionIds: { source: sourceSessionId, saved: savedSessionId }, windows: windows.map(win => win.id) };
}

const decorateNode = item => {
    const liveSet = repository.liveByLogicalId?.get?.(item?.logicalId);
    const liveTabIds = liveSet && typeof liveSet[Symbol.iterator] === 'function'
        ? [...liveSet].filter(Number.isInteger).sort((a, b) => a - b)
        : [];
    return { ...item, liveTabIds };
};

async function handleMessage(message) {
    if (!message || typeof message.type !== 'string') return undefined;
    if (message.type.startsWith('MRU_')) {
        await runtime.ready();
        return mru.handleMessage(message);
    }
    if (['GET_SESSION_META', 'GET_CONTAINER_PAGE', 'GET_LOGICAL_ITEMS', 'GET_SESSIONS_LIST'].includes(message.type)) {
        await runtime.ready();
        const result = await eventBridge.handleMessage(message);
        if (message.type === 'GET_CONTAINER_PAGE' && result && Array.isArray(result.items)) {
            return { ...result, items: result.items.map(decorateNode) };
        }
        if (message.type === 'GET_LOGICAL_ITEMS' && result && Array.isArray(result.items)) {
            return { ...result, items: result.items.map(decorateNode) };
        }
        return result;
    }
    if (message.type === 'SEARCH_LOGICAL_NODES') {
        await runtime.ready();
        return logicalSearch.search(message);
    }
    switch (message.type) {
        case 'GET_SESSION_LIST': {
            await runtime.ready();
            return { sessions: await repository.listSessions() };
        }
        case 'GET_CURRENT_SESSION_STATE': {
            await runtime.ready();
            return { session: await buildSessionState(Number(message.windowId)) };
        }
        case 'RENAME_SESSION': {
            await runtime.ready();
            const receipt = await repository.updateSessionMeta(message.sessionId, { name: message.newName });
            if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
            await broadcastStateForSession(message.sessionId);
            return { success: true };
        }
        case 'GET_WORKSPACE_HISTORY': return { history: [], favorites: [] };
        case 'CHECK_CRASH_STATUS': return { crashed: false };
        case 'TEST_SEED': return seedFixture(message);
        case 'TEST_BIND': {
            await runtime.ready();
            await bindWindow(Number(message.windowId), message.sessionId);
            await mru.ready();
            await mru.refreshWorkingSetCatalog();
            return { windowToSession: { ...sessionService.windowToSession } };
        }
        case 'TEST_STATE': return testState();
        case 'TEST_NODE': {
            await runtime.ready();
            const node = await repository.getNode(message.logicalId);
            const links = node ? await repository.getLiveLinksForLogical(message.logicalId) : [];
            return { node, liveTabIds: links.map(link => link.nativeTabId) };
        }
        case 'TEST_CONTAINER_PAGE': {
            await runtime.ready();
            return repository.getContainerPage(message.containerId, { limit: message.limit || 200 });
        }
        case 'TEST_UPDATE_TAB': {
            await runtime.ready();
            const patch = {};
            if (message.url !== undefined) patch.url = message.url;
            if (message.title !== undefined) patch.title = message.title;
            const receipt = await repository.updateTabMetadata(message.logicalId, patch);
            await receipt.materialized;
            const node = await repository.getNode(message.logicalId);
            if (node) await broadcastStateForSession(node.sessionId);
            await mru.ready();
            await mru.refreshWorkingSetCatalog();
            mru.broadcast({ type: 'MRU_UPDATED' });
            return { node };
        }
        case 'TEST_MOVE_TAB': {
            await runtime.ready();
            const receipt = await repository.moveNodes([message.logicalId], message.targetContainerId, { endOfContainer: true });
            await receipt.materialized;
            await mru.ready();
            await mru.refreshWorkingSetCatalog();
            mru.broadcast({ type: 'MRU_UPDATED' });
            return { node: await repository.getNode(message.logicalId) };
        }
        case 'TEST_MOUNT': {
            await runtime.ready();
            const result = await bridge.focusOrMountLogicalTab(message.windowId, message.logicalId);
            await mru.observeLogicalVisit(message.logicalId, message.windowId);
            return result;
        }
        case 'TEST_OBSERVE_VISIT': {
            await runtime.ready();
            await mru.observeLogicalVisit(message.logicalId, message.windowId ?? null);
            return { visits: mru.recencyStore.entries().map(record => record.logicalId) };
        }
        case 'TEST_LIVE_TABS': {
            await runtime.ready();
            const tabs = await chrome.tabs.query({});
            return {
                tabs: tabs.map(tab => ({ id: tab.id, windowId: tab.windowId, url: tab.url, active: tab.active, title: tab.title })),
                windows: (await chrome.windows.getAll({ populate: false })).map(win => ({ id: win.id, type: win.type, focused: win.focused }))
            };
        }
        case 'TEST_RECONNECT': {
            await runtime.ready();
            const state = await testState();
            return state;
        }
        case 'TEST_WAIT_IDLE': {
            await runtime.ready();
            await mru.ready();
            for (let round = 0; round < 100 && (mru.activations.size || mru.sessionActivations.size); round++) {
                await Promise.allSettled([...mru.activations.values(), ...mru.sessionActivations.values()]);
                await Promise.resolve();
            }
            await mru.commandQueue;
            return { idle: mru.activations.size === 0 && mru.sessionActivations.size === 0 };
        }
        default:
            return undefined;
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message).then(result => sendResponse(result)).catch(error => {
        sendResponse({ error: error?.message || String(error) });
    });
    return true;
});

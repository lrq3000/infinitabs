import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserFixture } from '../mru/browser-fixture.mjs';
import { MemoryStorage } from '../mru/storage-fixture.mjs';
import { createMruChromeAdapter } from '../../src/mru/wiring.js';

const KNOWN_BOOKMARK_METHODS = ['get', 'getChildren', 'getSubTree', 'create', 'update', 'move', 'remove', 'search', 'getTree', 'getRecent'];

function installBookmarkSpy() {
    const calls = [];
    const events = {};
    const event = name => ({ addListener: fn => { (events[name] ??= []).push(fn); } });
    const bookmarks = new Proxy({}, {
        get: (_target, prop) => {
            calls.push(['get', String(prop)]);
            if (String(prop).startsWith('on')) return event(String(prop));
            throw new Error(`chrome.bookmarks.${String(prop)} accessed unexpectedly`);
        },
        set: (_target, prop) => { calls.push(['set', String(prop)]); throw new Error('chrome.bookmarks written unexpectedly'); },
        has: (_target, prop) => { calls.push(['has', String(prop)]); throw new Error('chrome.bookmarks probed unexpectedly'); },
        ownKeys: () => { calls.push(['ownKeys']); throw new Error('chrome.bookmarks enumerated unexpectedly'); }
    });
    return { bookmarks, calls, events, assertZeroCalls(label = 'MRU') {
        assert.deepEqual(calls, [], `${label} must make zero chrome.bookmarks calls; saw ${JSON.stringify(calls)}`);
        for (const name of KNOWN_BOOKMARK_METHODS) assert.equal(calls.some(([, method]) => method === name), false);
        assert.deepEqual(Object.keys(events), [], 'MRU must not subscribe to bookmark events');
    } };
}

test('MRU records views, queries bounded visits, focuses mounted targets, mounts unmounted targets and restores deleted logical tabs without any bookmark call', async () => {
    const browser = await BrowserFixture.create();
    // Smart Bookmark Shadow is explicitly disabled for this flow; MRU never consults bookmarks regardless.
    await browser.chrome.storage.local.set({ bookmarkShadow: { enabled: false } });
    const mru = createMruChromeAdapter(browser.options());
    mru.start();
    await mru.ready();
    assert.equal(typeof mru.captureLogicalDeletion, 'function');
    assert.equal(typeof mru.observeLogicalVisit, 'function');
    await mru.observeCurrent(1);
    await mru.observeLogicalVisit('logical-b', 1);
    const initial = await mru.handleMessage({ type: 'MRU_QUERY', sourceWindowId: 1 });
    assert.deepEqual(initial.items.map(item => item.key), ['tab:logical-a', 'tab:logical-b']);
    await mru.handleMessage({ type: 'MRU_SET_LIVE_ONLY', sourceWindowId: 1, value: true });
    const liveOnly = await mru.handleMessage({ type: 'MRU_QUERY', sourceWindowId: 1 });
    assert.deepEqual(liveOnly.items.map(item => item.key), ['tab:logical-a'], 'Live Only keeps only items with live attachments');
    await mru.handleMessage({ type: 'MRU_SET_LIVE_ONLY', sourceWindowId: 1, value: false });
    const focused = await mru.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: 'tab:logical-c' });
    assert.equal(focused.success, true);
    assert.equal(browser.tabs.size, 2, 'focusing a mounted logical tab never duplicates a native tab');
    assert.equal(browser.tabs.get(22).active, true);
    assert.equal(browser.windows.get(2).focused, true);
    const mounted = await mru.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: 'tab:logical-b' });
    assert.equal(mounted.success, true);
    assert.equal(browser.tabs.size, 3, 'mounting an unmounted logical tab creates one native tab');
    assert.equal((await browser.repository.getLiveLinksForLogical('logical-b')).length, 1);
    await mru.handleMessage({ type: 'MRU_RECOVERY_CONFIGURE', enabled: true });
    const deleted = await mru.handleMessage({ type: 'MRU_DELETE', sourceWindowId: 1, sourceSessionId: 'session-s', key: 'tab:logical-b' });
    assert.deepEqual(deleted, { success: true });
    assert.equal(await browser.repository.getNode('logical-b'), null);
    const recovery = await mru.recoveryStore.list();
    assert.equal(recovery.length, 1);
    assert.equal(recovery[0].url, 'https://b.test');
    assert.equal(recovery[0].sourceSessionId, 'session-s');
    assert.equal(recovery[0].logicalId, 'logical-b');
    const afterDelete = await mru.handleMessage({ type: 'MRU_QUERY', sourceWindowId: 1 });
    assert.equal(afterDelete.items.some(item => item.key === 'tab:logical-b'), false);
    const deletedItem = afterDelete.items.find(item => item.key === `deleted:${recovery[0].recoveryId}`);
    assert.ok(deletedItem?.deleted, 'opted-in recovery entry is visible as a deleted row');
    assert.deepEqual(mru.recencyStore.entries().map(entry => entry.logicalId).includes('logical-b'), false);
    const restored = await mru.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${recovery[0].recoveryId}` });
    assert.equal(restored.success, true);
    const root = await browser.nodesInContainer('session-s');
    const restoredNode = root.at(-1);
    assert.equal(root.at(-2).logicalId, 'logical-a');
    assert.equal(restoredNode.title, 'B');
    assert.equal(restoredNode.url, 'https://b.test');
    assert.equal(restoredNode.containerId, 'session-s');
    assert.notEqual(restoredNode.logicalId, 'logical-b', 'recovery creates a fresh logical identity');
    assert.deepEqual(await mru.recoveryStore.list(), []);
    assert.ok([...browser.tabs.values()].some(tab => tab.url === 'https://b.test' && tab.active));
    assert.deepEqual(browser.bookmarkCalls, [], `zero bookmark calls expected, got ${JSON.stringify(browser.bookmarkCalls)}`);
});

test('working-set catalog resolves session names only for referenced sessions and falls back to listSessions only without getSession', async () => {
    const browser = await BrowserFixture.create();
    const getSessionRequests = [];
    const listSessionsCalls = [];
    const originalGetSession = browser.repository.getSession.bind(browser.repository);
    const originalListSessions = browser.repository.listSessions.bind(browser.repository);
    browser.repository.getSession = async sessionId => {
        getSessionRequests.push(sessionId);
        return originalGetSession(sessionId);
    };
    browser.repository.listSessions = async () => {
        listSessionsCalls.push('list');
        return originalListSessions();
    };
    const adapter = createMruChromeAdapter(browser.options());
    await adapter.ready();
    assert.deepEqual([...getSessionRequests].sort(), ['session-other', 'session-s']);
    assert.equal(getSessionRequests.includes('session-closed'), false, 'unrelated saved sessions must not be loaded');
    assert.equal(listSessionsCalls.length, 0, 'listSessions must not run while getSession is available');
    assert.equal(adapter.service.catalog.get(browser.logicalIds.a).sessionName, 'Source');
    assert.equal(adapter.service.catalog.get(browser.logicalIds.c).sessionName, 'Other');
    assert.equal(adapter.service.catalog.has(browser.logicalIds.d), false, 'unreferenced saved session tab is outside the working set');

    // Fallback path: only when getSession is unavailable may the bounded catalog ask for the session list.
    browser.repository.getSession = undefined;
    const fallback = createMruChromeAdapter(browser.options());
    await fallback.ready();
    assert.equal(listSessionsCalls.length, 1);
    assert.equal(fallback.service.catalog.get(browser.logicalIds.a).sessionName, 'Source');
    assert.equal(fallback.service.catalog.get(browser.logicalIds.c).sessionName, 'Other');
    assert.equal(fallback.service.catalog.has(browser.logicalIds.d), false);
});

test('legacy bookmark-keyed visits migrate once through shadowLinks and never duplicate or retain stale keys after restart', async () => {
    const browser = await BrowserFixture.create();
    await browser.driver.runTransaction(['shadowLinks'], 'readwrite', tx => {
        tx.put('shadowLinks', { bookmarkId: '101', logicalId: 'logical-a', kind: 'tab' });
        tx.put('shadowLinks', { bookmarkId: 303, logicalId: 'logical-c', kind: 'tab' });
    });
    await browser.chrome.storage.local.set({
        'mru.v1.visit.101': { bookmarkId: 101, lastViewedAt: 10, sequence: 1 },
        'mru.v1.visit.303': { bookmarkId: '303', lastViewedAt: 30, sequence: 2 },
        'mru.v1.visit.404': { bookmarkId: 404, lastViewedAt: 99, sequence: 3 }
    });
    const warnings = [];
    const logger = { warn: (...args) => warnings.push(args.join(' ')) };
    const first = createMruChromeAdapter(browser.options({ logger }));
    first.start(); await first.ready();
    assert.deepEqual(first.recencyStore.entries().map(entry => entry.logicalId).sort(), ['logical-a', 'logical-c']);
    const values = browser.chrome.storage.local.values;
    for (const key of ['101', '303', '404']) assert.equal(values[`mru.v1.visit.${key}`], undefined, `legacy key ${key} must be removed`);
    assert.equal(values['mru.v1.visit.logical-a'].logicalId, 'logical-a');
    assert.equal(values['mru.v1.visit.logical-a'].bookmarkId, undefined);
    assert.equal(values['mru.v1.visit.logical-c'].logicalId, 'logical-c');
    assert.equal(first.recencyStore.migration.dropped, 1);
    assert.ok(warnings.some(message => /dropped 1 legacy bookmark-keyed visit/i.test(message)));
    const snapshot = structuredClone(values);
    const second = createMruChromeAdapter(browser.options({ logger }));
    await second.ready();
    assert.deepEqual(second.recencyStore.entries().map(entry => entry.logicalId).sort(), ['logical-a', 'logical-c']);
    assert.equal(second.recencyStore.migration.migrated, 0, 'a restart must not migrate again');
    assert.deepEqual(browser.chrome.storage.local.values, snapshot, 'restart leaves converted storage unchanged');
    assert.deepEqual(browser.bookmarkCalls, []);
});

test('bounded working-set catalog never loads 100,000 unvisited logical items and keeps valid omitted visits', async () => {
    const total = 100000;
    const nodes = new Map();
    const addNode = (logicalId, index) => {
        nodes.set(logicalId, { logicalId, sessionId: 'session-huge', kind: 'tab', containerId: 'session-huge', label: index, revision: 1, url: `https://fixture.test/${logicalId}`, title: `Fixture ${logicalId}`, createdAt: 1, updatedAt: 1 });
    };
    for (let index = 0; index < total; index++) addNode(`node-${index}`, index);
    const liveLogicalIds = Array.from({ length: 20 }, (_, index) => `live-${index}`);
    const visitLogicalIds = Array.from({ length: 50 }, (_, index) => `visit-${index}`);
    for (const id of [...liveLogicalIds, ...visitLogicalIds]) if (!nodes.has(id)) addNode(id, nodes.size);
    const deletedVisitId = 'visit-deleted';
    const omittedButValidVisitId = visitLogicalIds[7];
    const liveByLogicalId = new Map();
    const liveByNativeTabId = new Map();
    for (let index = 0; index < liveLogicalIds.length; index++) {
        const logicalId = liveLogicalIds[index];
        const nativeTabId = 1000 + index;
        liveByLogicalId.set(logicalId, new Set([nativeTabId]));
        liveByNativeTabId.set(nativeTabId, logicalId);
    }
    const requestedIds = [];
    const batchSizes = [];
    const getNodeCalls = [];
    const getSessionRequests = [];
    const listSessionsCalls = [];
    let getSessionCalls = 0;
    let listSessionsCallsCount = 0;
    const bookmarkSpy = installBookmarkSpy();
    const repository = {
        liveByLogicalId,
        liveByNativeTabId,
        async getNodesByIds(ids) {
            batchSizes.push(ids.length);
            assert.ok(ids.length <= 500, `getNodesByIds batch ${ids.length} exceeds 500`);
            requestedIds.push(...ids);
            const result = [];
            for (const id of ids) {
                if (id === omittedButValidVisitId) continue; // Simulate a valid visited node temporarily absent from this bounded fetch.
                const node = nodes.get(id);
                if (node) result.push(structuredClone(node));
            }
            return result;
        },
        async getNode(logicalId) {
            getNodeCalls.push(logicalId);
            return nodes.has(logicalId) ? structuredClone(nodes.get(logicalId)) : null;
        },
        async listSessions() {
            listSessionsCallsCount += 1;
            listSessionsCalls.push('unexpected');
            return [{ sessionId: 'session-huge', name: 'Huge Session', lastActiveLogicalId: null, logicalTabCount: total }];
        },
        async getSession(sessionId) {
            getSessionCalls += 1;
            getSessionRequests.push(sessionId);
            const session = sessionId === 'session-huge' ? { sessionId: 'session-huge', name: 'Huge Session', logicalTabCount: total } : null;
            assert.equal('logicalTabs' in (session || {}), false, 'getSession must not return N logical tab arrays');
            return session;
        },
        async getLiveLinksForLogical(logicalId) {
            const ids = [...(liveByLogicalId.get(logicalId) || [])];
            return ids.map(nativeTabId => ({ nativeTabId, logicalId, windowId: 1 }));
        },
        async getLiveLinksForWindow(windowId) {
            if (windowId !== 1) return [];
            const links = [];
            for (const [nativeTabId, logicalId] of liveByNativeTabId) links.push({ nativeTabId, logicalId, windowId: 1 });
            return links;
        }
    };
    const storage = new MemoryStorage();
    for (let index = 0; index < visitLogicalIds.length; index++) {
        const logicalId = visitLogicalIds[index];
        storage.values[`mru.v1.visit.${logicalId}`] = { logicalId, lastViewedAt: 1000 + index, sequence: index + 1 };
    }
    storage.values[`mru.v1.visit.${deletedVisitId}`] = { logicalId: deletedVisitId, lastViewedAt: 2000, sequence: 51 };
    const event = () => ({ addListener: () => {} });
    const chrome = {
        runtime: { id: 'fixture', getURL: path => `chrome-extension://fixture/${path}`, sendMessage: async () => {} },
        storage: { local: storage, session: new MemoryStorage() },
        bookmarks: bookmarkSpy.bookmarks,
        windows: {
            getAll: async () => [{ id: 1, type: 'normal', focused: true, incognito: false, tabs: [{ id: 1000, windowId: 1, active: true, url: 'https://fixture.test/live-0' }] }],
            get: async id => ({ id, type: 'normal', focused: true, incognito: false }),
            getLastFocused: async () => ({ id: 1, focused: true }),
            update: async () => {},
            onFocusChanged: event()
        },
        tabs: {
            get: async id => ({ id, windowId: 1, url: 'https://fixture.test/live-0' }),
            query: async () => [{ id: 1000, windowId: 1, active: true, url: 'https://fixture.test/live-0' }],
            update: async () => {},
            remove: async () => {}
        },
        commands: { onCommand: event(), getAll: async () => [] }
    };
    const adapter = createMruChromeAdapter({
        chrome,
        repository,
        windowToSessionRef: () => ({ 1: 'session-huge' }),
        getWindowSessionId: windowId => windowId === 1 ? 'session-huge' : null,
        logger: { warn: () => {} }
    });
    adapter.start();
    await adapter.ready();
    assert.ok(requestedIds.length <= 200, `requested ${requestedIds.length} logical IDs for 50 visits and 20 live items`);
    assert.ok(batchSizes.every(size => size <= 500 && size > 0), JSON.stringify(batchSizes));
    const allowed = new Set([...visitLogicalIds, deletedVisitId, ...liveLogicalIds]);
    assert.deepEqual(requestedIds.filter(id => !allowed.has(id)), [], 'only visits and the live working set may be requested');
    assert.equal(requestedIds.some(id => id.startsWith('node-')), false, 'unvisited items must never be fetched');
    assert.ok(getNodeCalls.every(id => id === omittedButValidVisitId || id === deletedVisitId), JSON.stringify(getNodeCalls));
    assert.ok(getNodeCalls.length <= 4, `getNode fallback must stay bounded to missing visits: ${getNodeCalls.length}`);
    assert.equal(getSessionCalls, 1, 'only the referenced working-set session is resolved');
    assert.deepEqual(getSessionRequests, ['session-huge']);
    assert.equal(listSessionsCallsCount, 0, 'a full session list must not be loaded when getSession is available');
    assert.equal(listSessionsCalls.length, 0);
    const entries = adapter.recencyStore.entries().map(entry => entry.logicalId);
    assert.equal(entries.includes(omittedButValidVisitId), true, 'a valid visit absent from a bounded fetch must not be forgotten');
    assert.equal(entries.includes(deletedVisitId), false, 'a visit whose canonical node returns null is forgotten');
    assert.equal(adapter.service.catalog.has(omittedButValidVisitId), true);
    for (const id of liveLogicalIds) assert.equal(adapter.service.catalog.has(id), true);
    assert.equal(adapter.service.catalog.has('node-99999'), false);
    assert.ok(adapter.service.catalog.size <= 70);
    bookmarkSpy.assertZeroCalls('bounded MRU catalog');
});

test('recovery restore appends a new UUID logical tab at session root end, records restoredLogicalId, and never preserves a former group', async () => {
    const browser = await BrowserFixture.create();
    const adapter = createMruChromeAdapter(browser.options());
    await adapter.ready();
    assert.equal((await adapter.handleMessage({ type: 'MRU_RECOVERY_STATUS' })).enabled, false);
    // A tab originally placed inside a group folder.
    const groupReceipt = await browser.repository.createGroup({ sessionId: 'session-s', containerId: 'session-s', name: 'Former group', color: 'blue', anchorLogicalId: null, relation: 'after' });
    await groupReceipt.materialized;
    const group = groupReceipt.value;
    const groupedReceipt = await browser.repository.createTab({ sessionId: 'session-s', containerId: group.logicalId, url: 'https://grouped.test', title: 'Grouped', anchorLogicalId: null, relation: 'after' });
    await groupedReceipt.materialized;
    const grouped = groupedReceipt.value;
    await adapter.observeLogicalVisit(grouped.logicalId, 1);
    // Capture is refused while recovery is disabled, even though the snapshots contain a valid tab.
    await adapter.captureLogicalDeletion([{ logicalId: grouped.logicalId, title: grouped.title, url: grouped.url, sessionId: 'session-s' }]);
    assert.deepEqual(await adapter.recoveryStore.list(), []);
    await adapter.handleMessage({ type: 'MRU_RECOVERY_CONFIGURE', enabled: true });
    await adapter.captureLogicalDeletion([{ logicalId: grouped.logicalId, title: grouped.title, url: grouped.url, sessionId: 'session-s' }]);
    const [record] = await adapter.recoveryStore.list();
    assert.equal(record.logicalId, grouped.logicalId);
    assert.equal(record.restoredLogicalId, null);
    await browser.deleteNodes([grouped.logicalId]);
    assert.equal(await browser.repository.getNode(grouped.logicalId), null);
    await adapter.refreshWorkingSetCatalog();
    assert.equal(adapter.recencyStore.entries().some(entry => entry.logicalId === grouped.logicalId), false);
    const rootBefore = (await browser.nodesInContainer('session-s')).map(node => node.logicalId);
    const originalMount = adapter.focusOrMount;
    adapter.focusOrMount = async () => { throw new Error('mount deferred'); };
    await assert.rejects(adapter.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${record.recoveryId}` }), /mount deferred/);
    const [pending] = await adapter.recoveryStore.list();
    const rootAfterCreate = await browser.nodesInContainer('session-s');
    const restored = rootAfterCreate.at(-1);
    assert.equal(restored.kind, 'tab');
    assert.equal(restored.title, 'Grouped');
    assert.equal(restored.url, 'https://grouped.test');
    assert.equal(restored.sessionId, 'session-s');
    assert.equal(restored.containerId, 'session-s', 'restored tab appends to the session root, never its former group');
    assert.notEqual(restored.containerId, group.logicalId);
    assert.notEqual(restored.logicalId, grouped.logicalId, 'restore must allocate a fresh UUID identity');
    assert.deepEqual(rootAfterCreate.slice(0, -1).map(node => node.logicalId), rootBefore, 'restore appends at root end without reordering existing items');
    assert.equal(pending.restoredLogicalId, restored.logicalId, 'restoredLogicalId is journaled before mounting');
    const groupPage = await browser.repository.getContainerPage(group.logicalId, { limit: 10 });
    assert.equal(groupPage.items.length, 0, 'former group placement is not restored');
    adapter.focusOrMount = originalMount;
    assert.equal((await adapter.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${record.recoveryId}` })).success, true);
    assert.deepEqual(await adapter.recoveryStore.list(), []);
    const finalRoot = await browser.nodesInContainer('session-s');
    assert.equal(finalRoot.filter(node => node.title === 'Grouped').length, 1, 'retrying after journaled identity never duplicates the restored tab');
    assert.equal(finalRoot.at(-1).logicalId, restored.logicalId);
    assert.ok([...browser.tabs.values()].some(tab => tab.url === 'https://grouped.test' && tab.active));
    assert.deepEqual(browser.bookmarkCalls, []);
});

test('deleted logical nodes never appear in surviving MRU query results and observeLogicalVisit never recreates their recency', async () => {
    const browser = await BrowserFixture.create();
    const adapter = createMruChromeAdapter(browser.options());
    adapter.start(); await adapter.ready();
    await adapter.observeLogicalVisit('logical-a', 1);
    await adapter.observeLogicalVisit('logical-b', 1);
    assert.equal(adapter.recencyStore.entries().some(entry => entry.logicalId === 'logical-b'), true);
    await browser.deleteNodes(['logical-b']);
    await adapter.refreshWorkingSetCatalog();
    assert.equal(adapter.service.catalog.has('logical-b'), false);
    assert.equal(adapter.recencyStore.entries().some(entry => entry.logicalId === 'logical-b'), false);
    const result = await adapter.handleMessage({ type: 'MRU_QUERY', sourceWindowId: 1 });
    assert.equal(result.items.some(item => item.key === 'tab:logical-b' || item.logicalId === 'logical-b'), false);
    await adapter.observeLogicalVisit('logical-b', 1);
    await adapter.onTabVisited('logical-b', 1);
    assert.equal(adapter.recencyStore.entries().some(entry => entry.logicalId === 'logical-b'), false);
    assert.equal(adapter.service.catalog.has('logical-b'), false);
    assert.equal(browser.chrome.storage.local.values['mru.v1.visit.logical-b'], undefined);
    assert.deepEqual(browser.bookmarkCalls, []);
});

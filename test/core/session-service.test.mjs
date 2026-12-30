import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { SessionService } from '../../src/core/session-service.js';

// Stateful Chrome mock: windows/tabs/storage behave like MV3 promise APIs, tabs.remove on the last tab records a zero-tab violation and closes the window like Chrome, and chrome.bookmarks is a Proxy that throws on any access.
class StatefulChrome {
    constructor() {
        this.windows = new Map();
        this.tabs = new Map();
        this.nextWindowId = 100;
        this.nextTabId = 1000;
        this.storageData = {};
        this.storageGetCalls = [];
        this.storageSetCalls = [];
        this.tabsCreated = [];
        this.tabsRemoved = [];
        this.windowCreateCalls = [];
        this.windowRemoveCalls = [];
        this.zeroTabEvents = [];
        this.bookmarkAccessCount = 0;

        this.storage = {
            get: async keys => {
                const list = Array.isArray(keys) ? keys : [keys];
                this.storageGetCalls.push([...list]);
                const result = {};
                for (const key of list) {
                    if (Object.prototype.hasOwnProperty.call(this.storageData, key)) result[key] = structuredClone(this.storageData[key]);
                }
                return result;
            },
            set: async items => {
                this.storageSetCalls.push(structuredClone(items));
                for (const [key, value] of Object.entries(items)) this.storageData[key] = structuredClone(value);
            }
        };

        const bookmarks = new Proxy({}, {
            get: (_target, prop) => {
                this.bookmarkAccessCount += 1;
                throw new Error(`chrome.bookmarks.${String(prop)} accessed`);
            },
            set: (_target, prop) => {
                this.bookmarkAccessCount += 1;
                throw new Error(`chrome.bookmarks.${String(prop)} written`);
            },
            has: () => {
                this.bookmarkAccessCount += 1;
                throw new Error('chrome.bookmarks probed');
            },
            ownKeys: () => {
                this.bookmarkAccessCount += 1;
                throw new Error('chrome.bookmarks enumerated');
            },
            getOwnPropertyDescriptor: () => {
                this.bookmarkAccessCount += 1;
                throw new Error('chrome.bookmarks descriptor accessed');
            }
        });

        const cloneTab = tab => ({ ...tab });
        const cloneWindow = win => ({ id: win.id, type: win.type, state: win.state });

        this.api = {
            bookmarks,
            runtime: { getURL: path => `chrome-extension://test-extension/${path}` },
            storage: { local: this.storage },
            tabs: {
                query: async (queryInfo = {}) => {
                    const result = [];
                    for (const tab of this.tabs.values()) {
                        if (queryInfo.windowId !== undefined && tab.windowId !== queryInfo.windowId) continue;
                        if (queryInfo.active !== undefined && tab.active !== queryInfo.active) continue;
                        result.push(cloneTab(tab));
                    }
                    result.sort((left, right) => left.windowId - right.windowId || left.index - right.index || left.id - right.id);
                    return result;
                },
                get: async tabId => {
                    const tab = this.tabs.get(tabId);
                    if (!tab) throw new Error(`No tab with id ${tabId}`);
                    return cloneTab(tab);
                },
                update: async (tabId, props = {}) => {
                    const tab = this.tabs.get(tabId);
                    if (!tab) throw new Error(`No tab with id ${tabId}`);
                    if (props.active === true) {
                        const win = this.windows.get(tab.windowId);
                        if (win) {
                            for (const otherId of win.tabs) {
                                const other = this.tabs.get(otherId);
                                if (other) other.active = otherId === tabId;
                            }
                        }
                    }
                    if (props.url !== undefined) tab.url = props.url;
                    return cloneTab(tab);
                },
                create: async props => {
                    const windowId = props?.windowId ?? [...this.windows.keys()][0];
                    const win = this.windows.get(windowId);
                    if (!win) throw new Error(`No window with id ${windowId}`);
                    const tabId = this.nextTabId++;
                    const tab = {
                        id: tabId,
                        windowId,
                        url: props?.url ?? 'about:blank',
                        title: '',
                        active: Boolean(props?.active),
                        index: win.tabs.size,
                        groupId: -1
                    };
                    if (tab.active) {
                        for (const otherId of win.tabs) {
                            const other = this.tabs.get(otherId);
                            if (other) other.active = false;
                        }
                    }
                    this.tabs.set(tabId, tab);
                    win.tabs.add(tabId);
                    this.tabsCreated.push({ ...tab });
                    return cloneTab(tab);
                },
                remove: async tabId => {
                    const tab = this.tabs.get(tabId);
                    if (!tab) throw new Error(`No tab with id ${tabId}`);
                    const win = this.windows.get(tab.windowId);
                    this.tabs.delete(tabId);
                    if (win) {
                        win.tabs.delete(tabId);
                        if (win.tabs.size === 0) {
                            // Chrome destroys a window whose last tab is removed; tests assert this never happens during session switches.
                            this.zeroTabEvents.push({ windowId: win.id, tabId });
                            this.windows.delete(win.id);
                        }
                    }
                    this.tabsRemoved.push(tabId);
                }
            },
            windows: {
                getAll: async () => [...this.windows.values()].map(cloneWindow),
                create: async data => {
                    const createData = structuredClone(data ?? {});
                    this.windowCreateCalls.push(createData);
                    const windowId = this.nextWindowId++;
                    const win = { id: windowId, type: 'normal', state: createData.state ?? 'normal', tabs: new Set() };
                    this.windows.set(windowId, win);
                    const initialTab = this.addTab(windowId, { url: createData.url ?? 'chrome://newtab/', title: '', active: true });
                    return { id: windowId, type: 'normal', state: win.state, tabs: [initialTab] };
                },
                remove: async windowId => {
                    const win = this.windows.get(windowId);
                    if (!win) throw new Error(`No window with id ${windowId}`);
                    for (const tabId of [...win.tabs]) this.tabs.delete(tabId);
                    this.windows.delete(windowId);
                    this.windowRemoveCalls.push(windowId);
                },
                update: async (windowId, info) => {
                    const win = this.windows.get(windowId);
                    if (!win) throw new Error(`No window with id ${windowId}`);
                    if (info?.state) win.state = info.state;
                    return cloneWindow(win);
                }
            }
        };
    }

    addWindow({ id = null, type = 'normal', state = 'normal', tabs = [] } = {}) {
        const windowId = id ?? this.nextWindowId++;
        this.nextWindowId = Math.max(this.nextWindowId, windowId + 1);
        const win = { id: windowId, type, state, tabs: new Set() };
        this.windows.set(windowId, win);
        const createdTabs = [];
        for (const tabInput of tabs) createdTabs.push(this.addTab(windowId, tabInput));
        return { id: windowId, type, state, tabs: createdTabs };
    }

    addTab(windowId, { id = null, url = 'about:blank', pendingUrl = undefined, title = '', active = false, groupId = -1 } = {}) {
        const win = this.windows.get(windowId);
        if (!win) throw new Error(`No window with id ${windowId}`);
        const tabId = id ?? this.nextTabId++;
        this.nextTabId = Math.max(this.nextTabId, tabId + 1);
        const tab = { id: tabId, windowId, url, title, active: Boolean(active), index: win.tabs.size, groupId };
        if (pendingUrl !== undefined) tab.pendingUrl = pendingUrl;
        if (tab.active) {
            for (const otherId of win.tabs) {
                const other = this.tabs.get(otherId);
                if (other) other.active = false;
            }
        }
        this.tabs.set(tabId, tab);
        win.tabs.add(tabId);
        return { ...tab };
    }

    getLiveTab(tabId) {
        return this.tabs.get(tabId);
    }

    getTabs(windowId) {
        const win = this.windows.get(windowId);
        if (!win) return [];
        return [...win.tabs].map(tabId => ({ ...this.tabs.get(tabId) }));
    }

    getBookmarkAccessCount() {
        return this.bookmarkAccessCount;
    }
}

const createFakeTimers = () => ({
    nextId: 1,
    scheduled: new Map(),
    delays: [],
    setTimeout(fn, delay) {
        const id = this.nextId++;
        this.scheduled.set(id, fn);
        this.delays.push(delay);
        return { id, unref() { return this; } };
    },
    clearTimeout(handle) {
        if (handle && typeof handle === 'object') this.scheduled.delete(handle.id);
    },
    async runAll() {
        const callbacks = [...this.scheduled.values()];
        this.scheduled.clear();
        for (const callback of callbacks) await callback();
    }
});

const defaultIsInternalTab = tab => {
    const url = tab?.pendingUrl || tab?.url || '';
    return /^(?:chrome-extension:\/\/|chrome:\/\/|edge:\/\/)/i.test(url);
};

// Test liveSync adapter: imports unmapped non-internal tabs, detaches/removes logical attachments, and mounts/focuses logical tabs through the Chrome mock.
class MockLiveSync {
    constructor({ chrome, repository, importUnmapped = true, isInternalTab = defaultIsInternalTab, onUnmount = null, onFocus = null } = {}) {
        this.chrome = chrome;
        this.repository = repository;
        this.importUnmapped = importUnmapped;
        this.isInternalTabImpl = isInternalTab;
        this.onUnmount = onUnmount;
        this.onFocus = onFocus;
        this.calls = { sync: [], unmount: [], focus: [] };
        this.protectedTabIds = new Set();
        this.mountedTabs = [];
        this.unmountedNativeTabs = [];
    }

    isInternalTab(tab) {
        return this.isInternalTabImpl(tab);
    }

    addProtectedTabId(tabId) {
        this.protectedTabIds.add(tabId);
    }

    removeProtectedTabId(tabId) {
        this.protectedTabIds.delete(tabId);
    }

    async syncWindowToSession(windowId, sessionId, options = {}) {
        this.calls.sync.push({ windowId, sessionId, options: structuredClone(options ?? {}) });
        if (!this.importUnmapped) return;
        const excluded = new Set(options?.excludeNativeTabIds ?? []);
        const tabs = await this.chrome.tabs.query({ windowId });
        const links = await this.repository.getLiveLinksForWindow(windowId);
        const mapped = new Map(links.map(link => [link.nativeTabId, link.logicalId]));
        for (const tab of tabs) {
            if (this.isInternalTab(tab) || excluded.has(tab.id) || this.protectedTabIds.has(tab.id) || mapped.has(tab.id)) continue;
            const url = tab.pendingUrl || tab.url || 'about:blank';
            const title = tab.title || '';
            const receipt = await this.repository.createTab({ sessionId, containerId: sessionId, url, title });
            await receipt.materialized;
            const attach = await this.repository.attachLive({
                nativeTabId: tab.id,
                windowId,
                nativeGroupId: tab.groupId ?? -1,
                lastKnownIndex: tab.index ?? 0,
                lastKnownUrl: url,
                lastKnownTitle: title
            }, receipt.value.logicalId);
            await attach.materialized;
        }
    }

    async unmountLogicalIds(logicalIds) {
        this.calls.unmount.push([...logicalIds]);
        if (this.onUnmount) await this.onUnmount(logicalIds);
        const unmountedIds = [];
        const failedIds = [];
        for (const logicalId of logicalIds) {
            const links = await this.repository.getLiveLinksForLogical(logicalId);
            let failed = false;
            for (const link of links) {
                this.unmountedNativeTabs.push(link.nativeTabId);
                try {
                    let exists = true;
                    try {
                        await this.chrome.tabs.get(link.nativeTabId);
                    } catch {
                        exists = false;
                    }
                    if (exists) await this.chrome.tabs.remove(link.nativeTabId);
                } catch {
                    failed = true;
                }
                const detach = await this.repository.detachLive(link.nativeTabId, { expectedLogicalId: logicalId });
                await detach.materialized;
            }
            if (failed) failedIds.push(logicalId);
            else unmountedIds.push(logicalId);
        }
        return { unmountedIds, failedIds };
    }

    async focusOrMountLogicalTab(windowId, logicalId, options = {}) {
        this.calls.focus.push({ windowId, logicalId, options: structuredClone(options ?? {}) });
        if (this.onFocus) await this.onFocus(windowId, logicalId);
        const links = await this.repository.getLiveLinksForLogical(logicalId);
        for (const link of links) {
            if (link.windowId !== windowId) continue;
            try {
                await this.chrome.tabs.update(link.nativeTabId, { active: true });
                // Mirror the real LiveTabSync result shape so SessionService target-window verification is exercised.
                return { action: 'focused', tabId: link.nativeTabId, logicalId, windowId };
            } catch {
                // Fall through to mount a fresh native tab when the old attachment disappeared.
            }
        }
        const node = await this.repository.getNode(logicalId);
        const tab = await this.chrome.tabs.create({ windowId, url: node?.url || 'about:blank', active: true });
        const attach = await this.repository.attachLive({
            nativeTabId: tab.id,
            windowId,
            nativeGroupId: -1,
            lastKnownIndex: tab.index ?? 0,
            lastKnownUrl: tab.url,
            lastKnownTitle: node?.title ?? ''
        }, logicalId);
        await attach.materialized;
        this.mountedTabs.push({ windowId, logicalId, nativeTabId: tab.id });
        return { action: 'mounted', tabId: tab.id, logicalId, windowId };
    }
}

const createShadow = () => ({
    scheduleFlushCount: 0,
    flushNowCount: 0,
    scheduleFlush() {
        this.scheduleFlushCount += 1;
    },
    async flushNow() {
        this.flushNowCount += 1;
    }
});

const createBridgeStub = () => ({
    boundCalls: [],
    listCalls: 0,
    historyCalls: 0,
    async sessionBound(windowId, sessionId) {
        this.boundCalls.push([windowId, sessionId]);
    },
    async notifySessionListChanged() {
        this.listCalls += 1;
    },
    async notifyHistoryUpdated() {
        this.historyCalls += 1;
    }
});

const createHarness = async ({
    initialStorage = null,
    liveSyncOptions = {},
    bookmarkShadow = null,
    windowRuntime = null,
    timers = createFakeTimers()
} = {}) => {
    const driver = new MemoryLogicalDriver();
    let counter = 0;
    const repo = new LogicalRepository({
        store: driver,
        createUuid: () => `logical-${++counter}`,
        clock: () => 1700000000000 + (++counter)
    });
    await repo.init();
    const chromeMock = new StatefulChrome();
    if (initialStorage) chromeMock.storageData = structuredClone(initialStorage);
    const liveSync = new MockLiveSync({ chrome: chromeMock.api, repository: repo, ...liveSyncOptions });
    const service = new SessionService({
        chrome: chromeMock.api,
        repository: repo,
        liveSync,
        bookmarkShadow,
        windowRuntime,
        storage: chromeMock.api.storage.local,
        createUuid: () => `svc-uuid-${++counter}`,
        clock: () => 1700000001000 + (++counter),
        timers
    });
    await service.init();
    return { driver, repo, chromeMock, chrome: chromeMock.api, liveSync, service, timers };
};

const createSession = async (harness, name) => harness.service.createSession({ name });

const createTabs = async (repo, sessionId, specs, containerId = sessionId) => {
    const nodes = [];
    for (const spec of specs) {
        const receipt = await repo.createTab({ sessionId, containerId, url: spec.url, title: spec.title });
        await receipt.materialized;
        nodes.push(receipt.value);
    }
    return nodes;
};

test('createSession, bindWindowToSession, and renameSession persist repository and storage without bookmarks', async () => {
    const shadow = createShadow();
    const harness = await createHarness({ bookmarkShadow: shadow });
    const bridge = createBridgeStub();
    harness.service.setEventBridge(bridge);
    const { chromeMock, service, repo, liveSync } = harness;
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://work.test/', title: 'Work' }] });

    const session = await createSession(harness, '  Work Session  ');
    assert.equal(session.name, 'Work Session');
    assert.ok(shadow.scheduleFlushCount >= 1);
    assert.equal(bridge.listCalls, 1);
    const defaultSession = await createSession(harness);
    assert.equal(defaultSession.name, 'New Session');

    const bound = await service.bindWindowToSession(win.id, session.sessionId);
    assert.equal(bound.lastBoundWindowId, win.id);
    assert.equal(service.getWindowSession(win.id), session.sessionId);
    assert.equal(await service.getWindowSessionAsync(win.id), session.sessionId);
    assert.deepEqual(chromeMock.storageData.windowToSession, { [String(win.id)]: session.sessionId });
    assert.ok(Object.keys(chromeMock.storageData.windowToSession).every(key => typeof key === 'string'));
    assert.equal(liveSync.calls.sync.length, 1);
    assert.equal(liveSync.calls.sync[0].windowId, win.id);
    assert.equal(liveSync.calls.sync[0].sessionId, session.sessionId);
    assert.deepEqual(bridge.boundCalls, [[win.id, session.sessionId]]);
    assert.equal((await repo.getSession(session.sessionId)).lastBoundWindowId, win.id);
    assert.ok(shadow.scheduleFlushCount >= 2);
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);

    const renamed = await service.renameSession(session.sessionId, '  Renamed  ');
    assert.equal(renamed.name, 'Renamed');
    assert.equal((await repo.getSession(session.sessionId)).name, 'Renamed');
    assert.ok(bridge.listCalls >= 2);
    await assert.rejects(() => service.renameSession(session.sessionId, '   '), /empty|non-empty/i);

    const sessions = await service.listSessions();
    assert.ok(sessions.some(entry => entry.sessionId === session.sessionId && entry.name === 'Renamed'));
    await assert.rejects(
        () => service.bindWindowToSession(win.id, 'missing-session'),
        error => error.code === 'SESSION_NOT_FOUND'
    );
    assert.equal(service.getWindowSession(win.id), session.sessionId);
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);

    const snapshot = service.getStorageSnapshot();
    assert.deepEqual(snapshot.workspaceHistory, []);
    assert.deepEqual(snapshot.favoriteWorkspaces, []);
    assert.equal(snapshot.historySize, 50);
    assert.equal(snapshot.lastKnownWorkspace, null);
});

test('createSession with second-argument windowId binds and init loads persisted state with bounded history', async () => {
    const initialStorage = {
        windowToSession: { '5': 's-one', '7': 's-two' },
        workspaceHistory: [{ id: 'h1' }, { id: 'h2' }, { id: 'h3' }],
        favoriteWorkspaces: [{ id: 'f1', name: 'Favorite' }],
        lastKnownWorkspace: { id: 'lw', sessions: [] },
        historySize: 2
    };
    const harness = await createHarness({ initialStorage });
    const { chromeMock, service, timers } = harness;
    assert.equal(service.getWindowSession(5), 's-one');
    assert.equal(service.getWindowSession('7'), 's-two');
    assert.equal(service.historySize, 2);
    assert.equal(service.workspaceHistory.length, 2);
    assert.equal(service.lastKnownWorkspace.id, 'lw');
    assert.equal(service.favoriteWorkspaces.length, 1);

    const snapshot = service.getCurrentWorkspaceSnapshot();
    assert.equal(snapshot.windowCount, 2);
    assert.equal(snapshot.sessionCount, 2);
    assert.deepEqual(snapshot.sessions, [
        { sessionId: 's-one', windowId: 5 },
        { sessionId: 's-two', windowId: 7 }
    ]);
    assert.ok(typeof snapshot.id === 'string' && snapshot.id.length > 0);
    assert.ok(Number.isFinite(snapshot.timestamp));

    const win = chromeMock.addWindow({ tabs: [] });
    const created = await service.createSession({ name: 'Bound' }, { windowId: win.id, syncLive: false });
    assert.equal(service.getWindowSession(win.id), created.sessionId);
    assert.equal(chromeMock.storageData.windowToSession[String(win.id)], created.sessionId);

    await service.handleNativeWindowClosed(5);
    assert.equal(service.getWindowSession(5), null);
    assert.equal(chromeMock.storageData.windowToSession['5'], undefined);
    assert.equal(timers.delays.at(-1), 1000);

    service.scheduleWorkspaceUpdate(25);
    assert.equal(timers.delays.at(-1), 25);
    assert.equal(timers.scheduled.size, 1);
    service.scheduleWorkspaceUpdate(40);
    assert.equal(timers.scheduled.size, 1);
    assert.equal(timers.delays.at(-1), 40);
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);
});

test('action-time metadata commits before switchSession and switching performs zero primary metadata catch-up', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync, driver } = harness;
    assert.equal(typeof service.saveTabsBeforeUnloading, 'undefined', 'close-time metadata catch-up helper must not exist');
    const sessionA = await createSession(harness, 'Source A');
    const sessionB = await createSession(harness, 'Target B');
    const win = chromeMock.addWindow({
        tabs: [
            { url: 'https://old-a.test/', title: 'Old A' },
            { url: 'https://old-b.test/', title: 'Old B' }
        ]
    });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    const sourceLinks = await repo.getLiveLinksForWindow(win.id);
    assert.equal(sourceLinks.length, 2);
    const linkA = sourceLinks.find(link => link.lastKnownUrl === 'https://old-a.test/');
    assert.ok(linkA);

    // A native tabs.onUpdated action commits its complete node + liveLinks + outbox update before resolving.
    const action = await repo.updateTabMetadata(linkA.logicalId, { url: 'https://new-a.test/', title: 'New A' });
    assert.equal(action.value.url, 'https://new-a.test/');
    assert.equal((await driver.read('nodes', linkA.logicalId)).url, 'https://new-a.test/');
    assert.equal((await driver.read('nodes', linkA.logicalId)).title, 'New A');
    const storedLink = await driver.read('liveLinks', linkA.nativeTabId);
    assert.equal(storedLink.lastKnownUrl, 'https://new-a.test/');
    assert.equal(storedLink.lastPersistedUrl, 'https://new-a.test/');

    let metadataCalls = 0;
    const originalUpdate = repo.updateTabMetadata.bind(repo);
    repo.updateTabMetadata = async (...args) => {
        metadataCalls += 1;
        return originalUpdate(...args);
    };
    const logStart = driver.transactionLog.length;
    const result = await service.switchSession(win.id, sessionB.sessionId);
    repo.updateTabMetadata = originalUpdate;

    assert.equal(result.sessionId, sessionB.sessionId);
    assert.deepEqual(result.unmountedLogicalIds.slice().sort(), sourceLinks.map(link => link.logicalId).sort());
    assert.equal(metadataCalls, 0, 'switchSession must not issue any metadata catch-up write');
    const switchTransactions = driver.transactionLog.slice(logStart).filter(info => info.mode === 'readwrite');
    assert.equal(switchTransactions.some(info => info.operations.some(op => op.store === 'nodes' && (op.op === 'put' || op.op === 'delete'))), false, 'switch must not rewrite primary nodes');
    assert.equal(switchTransactions.some(info => info.operations.some(op => op.store === 'exportOutbox')), false, 'switch must not add outbox catch-up rows');
    assert.equal(switchTransactions.some(info => info.operations.some(op => op.store === 'liveLinks' && op.op === 'put')), false, 'switch detaches live links only without persistence markers');
    assert.equal((await driver.read('nodes', linkA.logicalId)).url, 'https://new-a.test/');
    assert.equal((await driver.read('nodes', linkA.logicalId)).title, 'New A');
    const linksAfter = await driver.readAll('liveLinks');
    assert.equal(linksAfter.length, 0);
    assert.equal((await repo.getSession(sessionB.sessionId)).lastBoundWindowId, win.id, 'session-binding change commits as its own action');
    assert.equal(liveSync.calls.sync.length, 1, 'no extra import sync runs during the switch');
    assert.equal(chromeMock.getBookmarkAccessCount(), 0, 'switch performs zero bookmark API calls');
});

test('switchSession classifies workspace bridge URLs as internal without importing or closing them into logical state', async () => {
    const harness = await createHarness({
        liveSyncOptions: {
            importUnmapped: false,
            isInternalTab: () => false
        }
    });
    const { chromeMock, service, repo, liveSync, driver } = harness;
    const sessionA = await createSession(harness, 'Internal Bridge Source');
    const sessionB = await createSession(harness, 'Internal Bridge Target');
    const win = chromeMock.addWindow({ tabs: [{ id: 41, url: 'https://bridge-source.test/', title: 'Bridge Source' }] });
    const [sourceNode] = await createTabs(repo, sessionA.sessionId, [{ url: 'https://bridge-source.test/', title: 'Bridge Source' }]);
    const attachSource = await repo.attachLive({
        nativeTabId: 41,
        windowId: win.id,
        nativeGroupId: -1,
        lastKnownIndex: 0,
        lastKnownUrl: 'https://bridge-source.test/',
        lastKnownTitle: 'Bridge Source'
    }, sourceNode.logicalId);
    await attachSource.materialized;
    await service.bindWindowToSession(win.id, sessionA.sessionId, { syncLive: false });
    const [targetNode] = await createTabs(repo, sessionB.sessionId, [{ url: 'https://bridge-target.test/', title: 'Bridge Target' }]);
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');
    const witnessTab = chromeMock.addTab(win.id, { id: 42, url: bridgeUrl, title: 'Workspace Bridge' });
    assert.equal(service.protectedBridgeTabIds.has(witnessTab.id), false);
    assert.equal(liveSync.protectedTabIds.has(witnessTab.id), false);
    assert.equal(liveSync.isInternalTab(witnessTab), false);

    const result = await service.switchSession(win.id, sessionB.sessionId);
    assert.equal(result.sessionId, sessionB.sessionId);
    assert.deepEqual(result.unmountedLogicalIds, [sourceNode.logicalId]);
    assert.equal(result.mountedLogicalId, targetNode.logicalId);
    assert.equal(liveSync.calls.unmount.length, 1);
    assert.deepEqual(liveSync.calls.unmount[0], [sourceNode.logicalId]);
    assert.equal(liveSync.calls.sync.length, 0, 'switchSession must not import the workspace bridge URL');
    assert.ok(!(await driver.readAll('nodes')).some(node => node.url === bridgeUrl));
    assert.ok(!(await driver.readAll('nodes')).some(node => node.url.includes('bridge=workspace')));
    assert.ok(!(await driver.readAll('liveLinks')).some(link => link.nativeTabId === witnessTab.id));
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);
});

test('switchSession serializes per-window switches, protects a bridge tab, mounts lastActive/first-group item, and binds target', async () => {
    let releaseUnmount;
    const unmountGate = new Promise(resolve => { releaseUnmount = resolve; });
    let gateUsed = false;
    let committedBeforeUnmount = null;
    const harness = await createHarness({
        bookmarkShadow: createShadow(),
        liveSyncOptions: {
            onUnmount: async () => {
                if (gateUsed) return;
                gateUsed = true;
                const sourceNodes = await harness.repo.store.readAll('nodes');
                committedBeforeUnmount = sourceNodes.some(node => node.url === 'https://updated-source.test/' && node.title === 'Updated Source');
                await unmountGate;
            }
        }
    });
    const { chromeMock, service, repo, liveSync, timers } = harness;
    void timers;

    const sessionA = await createSession(harness, 'Session A');
    const sessionB = await createSession(harness, 'Session B');
    const sessionC = await createSession(harness, 'Session C');
    const win = chromeMock.addWindow({
        tabs: [
            { url: 'https://source-a.test/', title: 'Source A' },
            { url: 'https://source-b.test/', title: 'Source B' }
        ]
    });
    const sourceTabs = chromeMock.getTabs(win.id);
    const bridgeStub = createBridgeStub();
    service.setEventBridge(bridgeStub);
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    const sourceLinks = await repo.getLiveLinksForWindow(win.id);
    assert.equal(sourceLinks.length, 2);
    const sourceLogicalIds = sourceLinks.map(link => link.logicalId).sort();
    // Simulate the native onUpdated action-time commit before the switch; switching must not perform catch-up.
    const updatedSourceLink = sourceLinks.find(link => link.lastKnownUrl === 'https://source-a.test/');
    await repo.updateTabMetadata(updatedSourceLink.logicalId, { url: 'https://updated-source.test/', title: 'Updated Source' });
    chromeMock.getLiveTab(sourceTabs[0].id).pendingUrl = 'https://updated-source.test/';
    chromeMock.getLiveTab(sourceTabs[0].id).title = 'Updated Source';

    // Session B: lastActive is B2; root also contains a group B-group with child B1.
    const groupBReceipt = await repo.createGroup({ sessionId: sessionB.sessionId, containerId: sessionB.sessionId, name: 'B Group', color: 'blue' });
    await groupBReceipt.materialized;
    const b1 = (await repo.createTab({ sessionId: sessionB.sessionId, containerId: groupBReceipt.value.logicalId, url: 'https://b1.test/', title: 'B1' }));
    await b1.materialized;
    const b2 = (await repo.createTab({ sessionId: sessionB.sessionId, containerId: sessionB.sessionId, url: 'https://b2.test/', title: 'B2' }));
    await b2.materialized;
    const activeReceipt = await repo.setLastActiveLogical(sessionB.sessionId, b2.value.logicalId);
    await activeReceipt.materialized;
    // Session C: first root item is a group containing C1 and no lastActive, proving first-group descent.
    const groupCReceipt = await repo.createGroup({ sessionId: sessionC.sessionId, containerId: sessionC.sessionId, name: 'C Group', color: 'green' });
    await groupCReceipt.materialized;
    const c1 = await repo.createTab({ sessionId: sessionC.sessionId, containerId: groupCReceipt.value.logicalId, url: 'https://c1.test/', title: 'C1' });
    await c1.materialized;
    const c2 = await repo.createTab({ sessionId: sessionC.sessionId, containerId: groupCReceipt.value.logicalId, url: 'https://c2.test/', title: 'C2' });
    await c2.materialized;

    const shadowBefore = service.bookmarkShadow.scheduleFlushCount;
    const switchPromise = service.switchSession(win.id, sessionB.sessionId);
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(
        () => service.switchSession(win.id, sessionC.sessionId),
        error => error.code === 'SESSION_SWITCH_IN_PROGRESS'
    );
    releaseUnmount();
    const result = await switchPromise;

    assert.equal(committedBeforeUnmount, true, 'event-time metadata must already be committed before unmountLogicalIds');
    assert.equal(result.previousSessionId, sessionA.sessionId);
    assert.equal(result.sessionId, sessionB.sessionId);
    assert.equal(result.mountedLogicalId, b2.value.logicalId);
    assert.equal(result.bridgeClosed, true);
    assert.deepEqual(result.unmountedLogicalIds.slice().sort(), sourceLogicalIds);
    assert.equal(service.switchingWindows.size, 0);
    assert.equal(service.getWindowSession(win.id), sessionB.sessionId);
    assert.deepEqual(chromeMock.storageData.windowToSession, { [String(win.id)]: sessionB.sessionId });
    assert.equal((await repo.getSession(sessionB.sessionId)).lastBoundWindowId, win.id);
    assert.deepEqual(bridgeStub.boundCalls.at(-1), [win.id, sessionB.sessionId]);
    assert.ok(service.bookmarkShadow.scheduleFlushCount > shadowBefore);

    // Bridge protected before unmount: created internal extension URL active tab, never imported, closed after target mount.
    const bridgeCreate = chromeMock.tabsCreated.find(tab => tab.id === result.bridgeTabId);
    assert.ok(bridgeCreate, 'temporary bridge tab was created');
    assert.equal(bridgeCreate.url, chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace'));
    assert.equal(defaultIsInternalTab(bridgeCreate), true);
    assert.equal(liveSync.protectedTabIds.size, 0);
    assert.ok(!(await harness.driver.readAll('nodes')).some(node => node.url === bridgeCreate.url));
    assert.equal(chromeMock.zeroTabEvents.length, 0, 'simulated window must never drop to zero tabs');
    assert.equal(chromeMock.windows.has(win.id), true);
    const finalTabs = chromeMock.getTabs(win.id);
    assert.ok(finalTabs.some(tab => tab.url === 'https://b2.test/'));
    assert.ok(!finalTabs.some(tab => tab.id === result.bridgeTabId));
    assert.ok(chromeMock.tabsRemoved.includes(result.bridgeTabId));
    // Source logical records survive with updated metadata.
    const storedSource = await harness.driver.readAll('nodes');
    assert.ok(storedSource.some(node => node.url === 'https://updated-source.test/' && node.title === 'Updated Source'));
    assert.equal(liveSync.calls.focus.at(-1).logicalId, b2.value.logicalId);
    assert.equal(liveSync.calls.unmount.length, 1);

    // Same-session switch mounts lastActive without unmounting or bridging.
    const createdBeforeSame = chromeMock.tabsCreated.length;
    const sameResult = await service.switchSession(win.id, sessionB.sessionId);
    assert.equal(sameResult.unchanged, true);
    assert.equal(sameResult.mountedLogicalId, b2.value.logicalId);
    assert.equal(sameResult.unmountedLogicalIds.length, 0);
    assert.equal(liveSync.calls.unmount.length, 1);
    assert.equal(chromeMock.tabsCreated.length, createdBeforeSame);

    // Switch B -> C resolves first root group down to first child tab C1.
    releaseUnmount();
    const toC = await service.switchSession(win.id, sessionC.sessionId);
    assert.equal(toC.mountedLogicalId, c1.value.logicalId);
    assert.equal(toC.sessionId, sessionC.sessionId);
    assert.equal(service.getWindowSession(win.id), sessionC.sessionId);
    assert.equal(chromeMock.zeroTabEvents.length, 0);

    // Missing target rejects without touching the window or binding.
    const createdBeforeMissing = chromeMock.tabsCreated.length;
    const removedBeforeMissing = chromeMock.tabsRemoved.length;
    await assert.rejects(
        () => service.switchSession(win.id, 'missing-session'),
        error => error.code === 'SESSION_NOT_FOUND'
    );
    assert.equal(chromeMock.tabsCreated.length, createdBeforeMissing);
    assert.equal(chromeMock.tabsRemoved.length, removedBeforeMissing);
    assert.equal(service.getWindowSession(win.id), sessionC.sessionId);
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);
});

test('switchSession mountTarget=false leaves the protected bridge without closing target or source safety', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'A');
    const sessionB = await createSession(harness, 'B');
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://a.test/', title: 'A' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    const bTab = await repo.createTab({ sessionId: sessionB.sessionId, containerId: sessionB.sessionId, url: 'https://b.test/', title: 'B' });
    await bTab.materialized;
    const focusBefore = liveSync.calls.focus.length;
    const result = await service.switchSession(win.id, sessionB.sessionId, { mountTarget: false });
    assert.equal(result.mountedLogicalId, null);
    assert.equal(result.bridgeClosed, false);
    assert.equal(liveSync.calls.focus.length, focusBefore);
    assert.equal(service.getWindowSession(win.id), sessionB.sessionId);
    assert.equal(chromeMock.zeroTabEvents.length, 0);
    const remainingBridge = chromeMock.getTabs(win.id).find(tab => tab.id === result.bridgeTabId);
    assert.ok(remainingBridge);
    assert.equal(remainingBridge.url, chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace'));
    assert.ok(service.protectedBridgeTabIds.has(result.bridgeTabId));
    assert.ok(liveSync.protectedTabIds.has(result.bridgeTabId));
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);
});

test('isWorkspaceTrivial uses counters and at most two single-item node reads without full node scans', async () => {
    const harness = await createHarness();
    const { service, repo, chromeMock } = harness;
    void chromeMock;
    const sessionEmpty = await createSession(harness, 'Empty');
    const sessionBlank = await createSession(harness, 'Blank');
    const sessionNonBlank = await createSession(harness, 'NonBlank');
    const sessionGroupBlank = await createSession(harness, 'GroupBlank');
    const sessionGroupNonBlank = await createSession(harness, 'GroupNonBlank');
    const sessionMany = await createSession(harness, 'Many');

    const blankTab = await repo.createTab({ sessionId: sessionBlank.sessionId, containerId: sessionBlank.sessionId, url: 'chrome://newtab/', title: 'New Tab' });
    await blankTab.materialized;
    const nonBlankTab = await repo.createTab({ sessionId: sessionNonBlank.sessionId, containerId: sessionNonBlank.sessionId, url: 'https://example.test/', title: 'Example' });
    await nonBlankTab.materialized;
    const groupBlankReceipt = await repo.createGroup({ sessionId: sessionGroupBlank.sessionId, containerId: sessionGroupBlank.sessionId, name: 'Group', color: 'blue' });
    await groupBlankReceipt.materialized;
    const groupBlankTab = await repo.createTab({ sessionId: sessionGroupBlank.sessionId, containerId: groupBlankReceipt.value.logicalId, url: 'about:blank', title: 'Blank' });
    await groupBlankTab.materialized;
    const groupNonBlankReceipt = await repo.createGroup({ sessionId: sessionGroupNonBlank.sessionId, containerId: sessionGroupNonBlank.sessionId, name: 'Group', color: 'blue' });
    await groupNonBlankReceipt.materialized;
    const groupNonBlankTab = await repo.createTab({ sessionId: sessionGroupNonBlank.sessionId, containerId: groupNonBlankReceipt.value.logicalId, url: 'https://child.test/', title: 'Child' });
    await groupNonBlankTab.materialized;
    await createTabs(repo, sessionMany.sessionId, [
        { url: 'https://one.test/', title: 'One' },
        { url: 'https://two.test/', title: 'Two' }
    ]);

    const stats = { getNode: 0, getContainerPage: 0, readAllNodes: 0, queryCalls: [], queryLimits: [] };
    const originalGetNode = repo.getNode.bind(repo);
    repo.getNode = async logicalId => {
        stats.getNode += 1;
        return originalGetNode(logicalId);
    };
    const originalGetContainerPage = repo.getContainerPage.bind(repo);
    repo.getContainerPage = async (...args) => {
        stats.getContainerPage += 1;
        return originalGetContainerPage(...args);
    };
    const originalReadAll = repo.store.readAll.bind(repo.store);
    repo.store.readAll = async storeName => {
        if (storeName === 'nodes') stats.readAllNodes += 1;
        return originalReadAll(storeName);
    };
    const originalQuery = repo.store.queryContainerPage.bind(repo.store);
    repo.store.queryContainerPage = async (containerId, options = {}) => {
        stats.queryCalls.push({ containerId, limit: options.limit });
        stats.queryLimits.push(options.limit);
        return originalQuery(containerId, options);
    };

    const resetStats = () => {
        stats.getNode = 0;
        stats.getContainerPage = 0;
        stats.readAllNodes = 0;
        stats.queryCalls = [];
        stats.queryLimits = [];
    };

    assert.equal(await service.isWorkspaceTrivial(null), true);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [] }), true);

    resetStats();
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: sessionEmpty.sessionId }] }), true);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: sessionBlank.sessionId }] }), true);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: sessionNonBlank.sessionId }] }), false);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: sessionGroupBlank.sessionId }] }), true);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: sessionGroupNonBlank.sessionId }] }), false);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: sessionMany.sessionId }] }), false);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: 'missing-session' }] }), true);
    assert.equal(stats.getNode, 0);
    assert.equal(stats.getContainerPage, 0);
    assert.equal(stats.readAllNodes, 0);
    assert.ok(stats.queryCalls.length <= 8, 'each single-session check reads at most two container items');
    assert.ok(stats.queryLimits.every(limit => limit === 1));

    resetStats();
    assert.equal(await service.isWorkspaceTrivial({
        sessions: [{ sessionId: sessionBlank.sessionId }, { sessionId: sessionNonBlank.sessionId }]
    }), false);
    assert.equal(stats.getNode, 0);
    assert.equal(stats.getContainerPage, 0);
    assert.equal(stats.readAllNodes, 0);
    assert.equal(stats.queryCalls.length, 0);
});

test('restoreWorkspace validates via repository, mounts replacements, closes old windows only after success, and rolls back on failure', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync, timers } = harness;
    const sessionA = await createSession(harness, 'Restore A');
    const sessionB = await createSession(harness, 'Restore B');
    const [tabA1, tabA2] = await createTabs(repo, sessionA.sessionId, [
        { url: 'https://ra1.test/', title: 'RA1' },
        { url: 'https://ra2.test/', title: 'RA2' }
    ]);
    const [tabB1] = await createTabs(repo, sessionB.sessionId, [
        { url: 'https://rb1.test/', title: 'RB1' }
    ]);
    const activeA = await repo.setLastActiveLogical(sessionA.sessionId, tabA2.logicalId);
    await activeA.materialized;
    const oldWinA = chromeMock.addWindow({ id: 101, tabs: [] });
    const oldWinB = chromeMock.addWindow({ id: 102, tabs: [] });
    await service.bindWindowToSession(oldWinA.id, sessionA.sessionId, { syncLive: false });
    await service.bindWindowToSession(oldWinB.id, sessionB.sessionId, { syncLive: false });

    const makeRuntime = ({ failOnCreateAt = null } = {}) => {
        const events = [];
        let createCount = 0;
        const runtime = {
            getAll: async () => chromeMock.api.windows.getAll(),
            create: async data => {
                createCount += 1;
                events.push(['create', data]);
                if (failOnCreateAt !== null && createCount === failOnCreateAt) throw new Error('injected create failure');
                const win = await chromeMock.api.windows.create(data);
                events.push(['createdId', win.id]);
                // Simulate Chrome occasionally not applying maximized at creation time so restore explicitly requests it.
                return { ...win, state: data.state === 'maximized' ? 'normal' : win.state };
            },
            remove: async id => {
                events.push(['remove', id]);
                await chromeMock.api.windows.remove(id);
            },
            update: async (id, info) => {
                events.push(['update', id, info]);
                return chromeMock.api.windows.update(id, info);
            }
        };
        return { runtime, events, get windows() { return chromeMock.windows; } };
    };

    const successRuntime = makeRuntime();
    service.windowRuntime = successRuntime.runtime;
    service.historySize = 2;
    service.workspaceHistory = [{ id: 'old-1' }, { id: 'old-2' }];
    const snapshot = {
        id: 'snapshot-1',
        timestamp: 10,
        sessions: [
            { sessionId: sessionA.sessionId, windowId: 101, state: 'normal', left: 5, top: 6, width: 800, height: 600 },
            { sessionId: sessionB.sessionId, windowId: 102, state: 'maximized' }
        ]
    };
    const result = await service.restoreWorkspace(snapshot);
    assert.equal(result.restored.length, 2);
    assert.equal(result.rolledBack, false);
    assert.deepEqual(result.closedWindowIds.sort((a, b) => a - b), [101, 102]);
    assert.equal(successRuntime.windows.has(101), false);
    assert.equal(successRuntime.windows.has(102), false);
    const restoredA = result.restored.find(entry => entry.sessionId === sessionA.sessionId);
    const restoredB = result.restored.find(entry => entry.sessionId === sessionB.sessionId);
    assert.ok(restoredA && restoredB);
    assert.equal(restoredA.mountedLogicalId, tabA2.logicalId);
    assert.equal(restoredB.mountedLogicalId, tabB1.logicalId);
    assert.equal(service.getWindowSession(restoredA.windowId), sessionA.sessionId);
    assert.equal(service.getWindowSession(restoredB.windowId), sessionB.sessionId);
    assert.equal(service.getWindowSession(101), null);
    assert.equal(service.getWindowSession(102), null);
    assert.equal(chromeMock.storageData.windowToSession[String(restoredA.windowId)], sessionA.sessionId);
    assert.equal(chromeMock.storageData.windowToSession[String(restoredB.windowId)], sessionB.sessionId);
    // All creates precede all old-window removes, and focusOrMount occurred before old closes.
    const firstRemoveIndex = successRuntime.events.findIndex(event => event[0] === 'remove');
    const lastCreateIndex = successRuntime.events.map(event => event[0]).lastIndexOf('create');
    assert.ok(lastCreateIndex < firstRemoveIndex, 'old windows must only close after all replacements were created');
    assert.equal(liveSync.calls.focus.filter(call => call.windowId === restoredA.windowId || call.windowId === restoredB.windowId).length, 2);
    const createAData = successRuntime.events.filter(event => event[0] === 'create')[0][1];
    assert.deepEqual(createAData, { state: 'normal', left: 5, top: 6, width: 800, height: 600 });
    assert.ok(successRuntime.events.some(event => event[0] === 'update' && event[1] === restoredB.windowId && event[2].state === 'maximized'));
    assert.equal(service.lastKnownWorkspace.id, 'snapshot-1');
    assert.equal(service.lastKnownWorkspace.isTrivial, false);
    assert.equal(service.workspaceHistory.length, 2);
    assert.ok(service.workspaceHistory.at(-1).id === 'snapshot-1');
    assert.equal(chromeMock.storageData.lastKnownWorkspace.id, 'snapshot-1');
    assert.ok(timers.scheduled.size >= 1);

    // Failure during replacement (second create throws): current old windows stay open, first replacement is rolled back, storage map stays intact.
    const currentOriginA = restoredA.windowId;
    const currentOriginB = restoredB.windowId;
    const failRuntime = makeRuntime({ failOnCreateAt: 2 });
    service.windowRuntime = failRuntime.runtime;
    const bindingsBeforeFailure = structuredClone(service.windowToSession);
    const storedBeforeFailure = structuredClone(chromeMock.storageData.windowToSession);
    const focusCallsBeforeFailure = liveSync.calls.focus.length;
    await assert.rejects(
        () => service.restoreWorkspace({
            id: 'snapshot-fail',
            sessions: [
                { sessionId: sessionA.sessionId, windowId: currentOriginA },
                { sessionId: sessionB.sessionId, windowId: currentOriginB }
            ]
        }),
        /injected create failure/
    );
    assert.equal(failRuntime.windows.has(currentOriginA), true);
    assert.equal(failRuntime.windows.has(currentOriginB), true);
    assert.ok(!failRuntime.events.some(event => event[0] === 'remove' && (event[1] === currentOriginA || event[1] === currentOriginB)));
    const createdReplacementEvent = failRuntime.events.find(event => event[0] === 'createdId');
    assert.ok(createdReplacementEvent, 'first replacement window was created before failure');
    const createdReplacementId = createdReplacementEvent[1];
    assert.equal(failRuntime.events.filter(event => event[0] === 'create').length, 2);
    assert.ok(failRuntime.events.some(event => event[0] === 'remove' && event[1] === createdReplacementId), 'created replacement rolled back');
    assert.equal(failRuntime.windows.has(createdReplacementId), false);
    assert.deepEqual(service.windowToSession, bindingsBeforeFailure);
    assert.deepEqual(chromeMock.storageData.windowToSession, storedBeforeFailure);
    assert.equal(liveSync.calls.focus.length, focusCallsBeforeFailure + 1);
    assert.equal(service.restoringWorkspace, false);

    // Missing session validation happens before any window creation and leaves old windows open.
    const missingRuntime = makeRuntime();
    service.windowRuntime = missingRuntime.runtime;
    await assert.rejects(
        () => service.restoreWorkspace({
            id: 'snapshot-missing',
            sessions: [
                { sessionId: sessionA.sessionId, windowId: currentOriginA },
                { sessionId: 'missing-session', windowId: currentOriginB }
            ]
        }),
        error => error.code === 'SESSION_NOT_FOUND'
    );
    assert.equal(missingRuntime.events.length, 0);
    assert.equal(missingRuntime.windows.has(currentOriginA), true);
    assert.equal(missingRuntime.windows.has(currentOriginB), true);

    // skipMissingSessions restores only valid sessions and reports the skipped id.
    const skipRuntime = makeRuntime();
    service.windowRuntime = skipRuntime.runtime;
    const skipResult = await service.restoreWorkspace({
        id: 'snapshot-skip',
        sessions: [
            { sessionId: sessionA.sessionId, windowId: currentOriginA },
            { sessionId: 'missing-session', windowId: currentOriginB }
        ]
    }, { skipMissingSessions: true });
    assert.deepEqual(skipResult.skippedSessionIds, ['missing-session']);
    assert.equal(skipResult.restored.length, 1);
    assert.equal(skipResult.restored[0].sessionId, sessionA.sessionId);
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);

    // saveFavoriteWorkspace stores a named favorite at the top and persists it.
    const favorite = await service.saveFavoriteWorkspace('  My Workspace  ');
    assert.equal(favorite.name, 'My Workspace');
    assert.equal(service.favoriteWorkspaces[0].name, 'My Workspace');
    assert.equal(chromeMock.storageData.favoriteWorkspaces[0].name, 'My Workspace');
    await assert.rejects(() => service.saveFavoriteWorkspace('   '), /empty/i);
});

test('restoreWorkspace requests mountInWindow and only reports mountedLogicalId for target-window attachment results', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Mount Guard A');
    const sessionB = await createSession(harness, 'Mount Guard B');
    const [tabA] = await createTabs(repo, sessionA.sessionId, [{ url: 'https://mount-guard-a1.test/', title: 'Mount Guard A1' }]);
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://mount-guard-a2.test/', title: 'Mount Guard A2' }]);
    const [tabB] = await createTabs(repo, sessionB.sessionId, [{ url: 'https://mount-guard-b.test/', title: 'Mount Guard B' }]);
    // lastActiveLogicalId makes the mount candidate deterministic for each session.
    const activeA = await repo.setLastActiveLogical(sessionA.sessionId, tabA.logicalId);
    await activeA.materialized;
    const activeB = await repo.setLastActiveLogical(sessionB.sessionId, tabB.logicalId);
    await activeB.materialized;
    const oldWinA = chromeMock.addWindow({ id: 801, tabs: [] });
    const oldWinB = chromeMock.addWindow({ id: 802, tabs: [] });
    await service.bindWindowToSession(oldWinA.id, sessionA.sessionId, { syncLive: false });
    await service.bindWindowToSession(oldWinB.id, sessionB.sessionId, { syncLive: false });
    service.windowRuntime = {
        getAll: async () => chromeMock.api.windows.getAll(),
        create: async data => chromeMock.api.windows.create(data),
        remove: async id => chromeMock.api.windows.remove(id),
        update: async (id, info) => chromeMock.api.windows.update(id, info)
    };

    const calls = [];
    liveSync.focusOrMountLogicalTab = async (windowId, logicalId, options = {}) => {
        calls.push({ windowId, logicalId, options: structuredClone(options) });
        if (logicalId === tabA.logicalId) {
            // A focus result located in a different window proves the original old window was focused, not the replacement.
            return { action: 'focused', tabId: 9901, logicalId, windowId: 801 };
        }
        return { action: 'skipped', reason: 'not-found', logicalId };
    };
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => { warnings.push(args); };
    let result;
    try {
        result = await service.restoreWorkspace({
            id: 'mount-guard',
            sessions: [
                { sessionId: sessionA.sessionId, windowId: 801 },
                { sessionId: sessionB.sessionId, windowId: 802 }
            ]
        });
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(warnings.length, 2, 'non-attached mount results must be reported as warnings');
    assert.equal(result.restored.length, 2);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.options.mountInWindow === true), 'restore must request mountInWindow for replacement windows');
    const restoredA = result.restored.find(entry => entry.sessionId === sessionA.sessionId);
    const restoredB = result.restored.find(entry => entry.sessionId === sessionB.sessionId);
    assert.ok(restoredA && restoredB);
    assert.equal(restoredA.windowId, calls.find(call => call.logicalId === tabA.logicalId).windowId);
    assert.equal(calls.find(call => call.logicalId === tabB.logicalId).options.mountInWindow, true);
    assert.equal(restoredA.mountedLogicalId, null, 'focus result in another window must not be reported as mounted in the replacement');
    assert.equal(restoredB.mountedLogicalId, null, 'skipped mount result must not be reported as mounted');
    // Non-attached mounts do not abort restore; replacement windows stay usable with their initial tab.
    assert.equal(chromeMock.getTabs(restoredA.windowId).length, 1);
    assert.equal(chromeMock.getTabs(restoredB.windowId).length, 1);
    assert.equal(service.restoringWorkspace, false);
});

test('switchSession closes and releases the protected bridge when unmountLogicalIds rejects while source tabs remain', async () => {
    const harness = await createHarness({
        liveSyncOptions: {
            onUnmount: async () => { throw new Error('boom'); }
        }
    });
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Source A');
    const sessionB = await createSession(harness, 'Target B');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://target-u.test/', title: 'Target U' }]);
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://source-u.test/', title: 'Source U' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    const storageBefore = structuredClone(chromeMock.storageData.windowToSession);
    const bindingBefore = structuredClone(service.windowToSession);

    await assert.rejects(() => service.switchSession(win.id, sessionB.sessionId), /boom/);

    assert.equal(service.getWindowSession(win.id), sessionA.sessionId);
    assert.deepEqual(service.windowToSession, bindingBefore);
    assert.deepEqual(chromeMock.storageData.windowToSession, storageBefore);
    assert.equal(service.protectedBridgeTabIds.size, 0);
    assert.equal(liveSync.protectedTabIds.size, 0);
    const finalTabs = chromeMock.getTabs(win.id);
    assert.equal(finalTabs.length, 1);
    assert.equal(finalTabs[0].url, 'https://source-u.test/');
    assert.ok(!finalTabs.some(tab => defaultIsInternalTab(tab) && tab.url.includes('bridge=workspace')));
    assert.equal(chromeMock.zeroTabEvents.length, 0);
    assert.equal((await repo.getSession(sessionB.sessionId)).lastBoundWindowId, null);
});

test('switchSession keeps the protected bridge tracked and restores source binding when focus fails after source unmount', async () => {
    let focusAttempts = 0;
    const harness = await createHarness({
        liveSyncOptions: {
            onFocus: async () => {
                focusAttempts += 1;
                if (focusAttempts === 1) throw new Error('focus boom');
            }
        }
    });
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Source Focus');
    const sessionB = await createSession(harness, 'Target Focus');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://target-f.test/', title: 'Target F' }]);
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://source-f.test/', title: 'Source F' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    const storageBefore = structuredClone(chromeMock.storageData.windowToSession);

    await assert.rejects(() => service.switchSession(win.id, sessionB.sessionId), /focus boom/);

    const finalTabs = chromeMock.getTabs(win.id);
    assert.equal(finalTabs.length, 1, 'bridge must keep the window alive after source tabs were unmounted');
    const bridgeTab = finalTabs[0];
    assert.equal(bridgeTab.url, chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace'));
    assert.equal(defaultIsInternalTab(bridgeTab), true);
    assert.equal(service.protectedBridgeTabIds.size, 1);
    assert.ok(service.protectedBridgeTabIds.has(bridgeTab.id));
    assert.equal(liveSync.protectedTabIds.size, 1);
    assert.ok(liveSync.protectedTabIds.has(bridgeTab.id));
    assert.equal(chromeMock.windows.has(win.id), true);
    assert.equal(service.getWindowSession(win.id), sessionA.sessionId);
    assert.deepEqual(service.windowToSession, storageBefore);
    assert.deepEqual(chromeMock.storageData.windowToSession, storageBefore);
    assert.equal((await repo.getSession(sessionB.sessionId)).lastBoundWindowId, null);
    assert.equal((await repo.getSession(sessionA.sessionId)).lastBoundWindowId, win.id);
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession retry reuses and closes protected bridge 101 left by a failed mount', async () => {
    let focusAttempts = 0;
    const harness = await createHarness({
        liveSyncOptions: {
            onFocus: async () => {
                focusAttempts += 1;
                if (focusAttempts === 1) throw new Error('first mount failed');
            }
        }
    });
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Retry Source');
    const sessionB = await createSession(harness, 'Retry Target');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://retry-target.test/', title: 'Retry Target' }]);
    const win = chromeMock.addWindow({ id: 1, tabs: [{ id: 100, url: 'https://retry-source.test/', title: 'Retry Source' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    chromeMock.nextTabId = 101;

    await assert.rejects(() => service.switchSession(1, sessionB.sessionId), /first mount failed/);

    const afterFailureTabs = chromeMock.getTabs(1);
    assert.equal(afterFailureTabs.length, 1);
    assert.equal(afterFailureTabs[0].id, 101);
    assert.equal(afterFailureTabs[0].url, chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace'));
    assert.equal(service.getWindowSession(1), sessionA.sessionId);
    assert.ok(service.protectedBridgeTabIds.has(101));
    assert.ok(liveSync.protectedTabIds.has(101));

    const retry = await service.switchSession(1, sessionB.sessionId);
    assert.equal(retry.sessionId, sessionB.sessionId);
    assert.equal(retry.bridgeClosed, true);
    assert.equal(retry.bridgeTabId, 101);
    const finalTabs = chromeMock.getTabs(1);
    assert.equal(finalTabs.length, 1);
    assert.ok(finalTabs.some(tab => tab.url === 'https://retry-target.test/'));
    assert.ok(!finalTabs.some(tab => tab.id === 101));
    assert.equal(service.protectedBridgeTabIds.size, 0);
    assert.ok(!liveSync.protectedTabIds.has(101));
    assert.equal(chromeMock.zeroTabEvents.length, 0);
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);
});

test('switchSession keeps a live protected bridge moved to another window when tabs.get succeeds', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Healthy Moved Source');
    const sessionB = await createSession(harness, 'Healthy Moved Target');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://healthy-moved-target.test/', title: 'Healthy Moved Target' }]);
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');
    chromeMock.addWindow({ id: 1, tabs: [{ id: 100, url: 'https://healthy-moved-source.test/', title: 'Healthy Moved Source' }] });
    // Protected bridge 101 moved to another live window: it is absent from window 1 but tabs.get confirms it is alive.
    chromeMock.addWindow({ id: 2, tabs: [{ id: 101, url: bridgeUrl, title: 'Healthy Protected Bridge 101' }] });
    await service.bindWindowToSession(1, sessionA.sessionId);
    service.protectedBridgeTabIds.add(101);
    liveSync.protectedTabIds.add(101);
    const removedProtectedIds = [];
    const originalRemoveProtectedTabId = liveSync.removeProtectedTabId.bind(liveSync);
    liveSync.removeProtectedTabId = tabId => {
        removedProtectedIds.push(tabId);
        return originalRemoveProtectedTabId(tabId);
    };

    const result = await service.switchSession(1, sessionB.sessionId, { mountTarget: false });

    assert.equal(result.sessionId, sessionB.sessionId);
    assert.equal(service.protectedBridgeTabIds.has(101), true);
    assert.equal(liveSync.protectedTabIds.has(101), true);
    assert.equal(removedProtectedIds.includes(101), false, 'healthy moved bridge 101 must not be released');
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession keeps a live protected bridge moved to another window when tabs.get rejects but global tabs.query confirms it', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Moved Bridge Source');
    const sessionB = await createSession(harness, 'Moved Bridge Target');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://moved-bridge-target.test/', title: 'Moved Bridge Target' }]);
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');
    chromeMock.addWindow({ id: 1, tabs: [{ id: 100, url: 'https://moved-bridge-source.test/', title: 'Moved Bridge Source' }] });
    // Reviewer witness: bridge 101 is alive in window 2, so window 1's snapshot omits it while the global query still returns it.
    chromeMock.addWindow({ id: 2, tabs: [{ id: 101, url: bridgeUrl, title: 'Moved Protected Bridge 101' }] });
    await service.bindWindowToSession(1, sessionA.sessionId);
    service.protectedBridgeTabIds.add(101);
    liveSync.protectedTabIds.add(101);
    const originalGet = chromeMock.api.tabs.get;
    const originalQuery = chromeMock.api.tabs.query;
    let globalQueryAttempts = 0;
    chromeMock.api.tabs.get = async tabId => {
        if (tabId === 101) throw new Error('Injected transient tabs.get rejection for moved bridge 101');
        return originalGet(tabId);
    };
    chromeMock.api.tabs.query = async (queryInfo = {}) => {
        if (Object.keys(queryInfo).length === 0) globalQueryAttempts += 1;
        return originalQuery(queryInfo);
    };
    const removedProtectedIds = [];
    const originalRemoveProtectedTabId = liveSync.removeProtectedTabId.bind(liveSync);
    liveSync.removeProtectedTabId = tabId => {
        removedProtectedIds.push(tabId);
        return originalRemoveProtectedTabId(tabId);
    };

    const result = await service.switchSession(1, sessionB.sessionId, { mountTarget: false });

    assert.equal(result.sessionId, sessionB.sessionId);
    assert.equal(service.protectedBridgeTabIds.has(101), true, 'live bridge moved to another window must remain protected');
    assert.equal(liveSync.protectedTabIds.has(101), true, 'liveSync protection for moved bridge 101 must remain intact');
    assert.equal(removedProtectedIds.includes(101), false, 'live bridge 101 must never be released on a transient tabs.get rejection');
    assert.equal(globalQueryAttempts > 0, true, 'tabs.get rejection must be confirmed through one global tabs.query({}) check');
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession keeps protection when both tabs.get and global tabs.query reject during bridge liveness confirmation', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Uncertain Bridge Source');
    const sessionB = await createSession(harness, 'Uncertain Bridge Target');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://uncertain-bridge-target.test/', title: 'Uncertain Bridge Target' }]);
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');
    chromeMock.addWindow({ id: 1, tabs: [{ id: 100, url: 'https://uncertain-bridge-source.test/', title: 'Uncertain Bridge Source' }] });
    chromeMock.addWindow({ id: 2, tabs: [{ id: 101, url: bridgeUrl, title: 'Uncertain Protected Bridge 101' }] });
    await service.bindWindowToSession(1, sessionA.sessionId);
    service.protectedBridgeTabIds.add(101);
    liveSync.protectedTabIds.add(101);
    const originalGet = chromeMock.api.tabs.get;
    const originalQuery = chromeMock.api.tabs.query;
    let globalQueryAttempts = 0;
    chromeMock.api.tabs.get = async tabId => {
        if (tabId === 101) throw new Error('Injected tabs.get uncertainty for bridge 101');
        return originalGet(tabId);
    };
    chromeMock.api.tabs.query = async (queryInfo = {}) => {
        if (Object.keys(queryInfo).length === 0) {
            globalQueryAttempts += 1;
            throw new Error('Injected global tabs.query uncertainty');
        }
        return originalQuery(queryInfo);
    };
    const removedProtectedIds = [];
    const originalRemoveProtectedTabId = liveSync.removeProtectedTabId.bind(liveSync);
    liveSync.removeProtectedTabId = tabId => {
        removedProtectedIds.push(tabId);
        return originalRemoveProtectedTabId(tabId);
    };

    const result = await service.switchSession(1, sessionB.sessionId, { mountTarget: false });

    assert.equal(result.sessionId, sessionB.sessionId);
    assert.equal(service.protectedBridgeTabIds.has(101), true, 'unknown liveness must keep bridge protection');
    assert.equal(liveSync.protectedTabIds.has(101), true, 'unknown liveness must keep liveSync bridge protection');
    assert.equal(removedProtectedIds.includes(101), false, 'uncertain liveness must never release bridge protection');
    assert.equal(globalQueryAttempts > 0, true, 'the global tabs.query({}) fallback must be attempted after tabs.get rejects');
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession releases protection once when tabs.get rejects and global tabs.query confirms the bridge is absent', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Query Dead Source');
    const sessionB = await createSession(harness, 'Query Dead Target');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://query-dead-target.test/', title: 'Query Dead Target' }]);
    chromeMock.addWindow({ id: 1, tabs: [{ id: 100, url: 'https://query-dead-source.test/', title: 'Query Dead Source' }] });
    await service.bindWindowToSession(1, sessionA.sessionId);
    // Bridge 101 no longer exists in the mock's global tab set; tabs.get rejects and the global query confirms it is gone.
    service.protectedBridgeTabIds.add(101);
    liveSync.protectedTabIds.add(101);
    const originalGet = chromeMock.api.tabs.get;
    const originalQuery = chromeMock.api.tabs.query;
    let globalQueryAttempts = 0;
    chromeMock.api.tabs.get = async tabId => {
        if (tabId === 101) throw new Error('Injected tabs.get rejection for closed bridge 101');
        return originalGet(tabId);
    };
    chromeMock.api.tabs.query = async (queryInfo = {}) => {
        if (Object.keys(queryInfo).length === 0) globalQueryAttempts += 1;
        return originalQuery(queryInfo);
    };
    let removed101Calls = 0;
    const originalRemoveProtectedTabId = liveSync.removeProtectedTabId.bind(liveSync);
    liveSync.removeProtectedTabId = tabId => {
        if (tabId === 101) removed101Calls += 1;
        return originalRemoveProtectedTabId(tabId);
    };

    const result = await service.switchSession(1, sessionB.sessionId, { mountTarget: false });

    assert.equal(result.sessionId, sessionB.sessionId);
    assert.equal(globalQueryAttempts, 1, 'tabs.get rejection must be confirmed by a single global tabs.query({}) check');
    assert.equal(service.protectedBridgeTabIds.has(101), false);
    assert.equal(liveSync.protectedTabIds.has(101), false);
    assert.equal(removed101Calls, 1, 'confirmed absent bridge must be released exactly once');
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession prunes externally closed retained protected bridge IDs from both protection sets', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Dead Bridge A');
    const sessionB = await createSession(harness, 'Dead Bridge B');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://dead-bridge-target.test/', title: 'Dead Bridge Target' }]);
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');
    const win = chromeMock.addWindow({ id: 1, tabs: [{ id: 100, url: 'https://dead-bridge-source.test/', title: 'Dead Bridge Source' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    // Simulate a bridge retained by an earlier failed switch that the user then closed externally while source tab 100 kept the window alive.
    chromeMock.addTab(win.id, { id: 101, url: bridgeUrl, title: 'Retained Bridge 101' });
    service.protectedBridgeTabIds.add(101);
    liveSync.protectedTabIds.add(101);
    await chromeMock.api.tabs.remove(101);
    assert.ok(!chromeMock.getTabs(win.id).some(tab => tab.id === 101));
    assert.ok(service.protectedBridgeTabIds.has(101));
    assert.ok(liveSync.protectedTabIds.has(101));

    const result = await service.switchSession(1, sessionB.sessionId);

    assert.equal(result.sessionId, sessionB.sessionId);
    assert.equal(service.getWindowSession(1), sessionB.sessionId);
    assert.equal(service.protectedBridgeTabIds.has(101), false);
    assert.equal(liveSync.protectedTabIds.has(101), false);
    assert.equal(service.protectedBridgeTabIds.size, 0);
    assert.equal(liveSync.protectedTabIds.size, 0);
    const finalTabs = chromeMock.getTabs(1);
    assert.equal(finalTabs.length, 1);
    assert.ok(finalTabs.some(tab => tab.url === 'https://dead-bridge-target.test/'));
    assert.equal(chromeMock.zeroTabEvents.length, 0);
    assert.equal(chromeMock.getBookmarkAccessCount(), 0);
});

test('switchSession cleans a retained bridge after mountTarget=false on a later mounted switch, including same-session mount', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Retained A');
    const sessionB = await createSession(harness, 'Retained B');
    const sessionC = await createSession(harness, 'Retained C');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://retained-b.test/', title: 'Retained B' }]);
    await createTabs(repo, sessionC.sessionId, [{ url: 'https://retained-c.test/', title: 'Retained C' }]);
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');

    // Different-session retry: A -> B without mounting leaves the bridge, then B -> A mounts and removes it without creating another bridge.
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://retained-a.test/', title: 'Retained A' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    const firstSwitch = await service.switchSession(win.id, sessionB.sessionId, { mountTarget: false });
    assert.equal(firstSwitch.bridgeClosed, false);
    const retainedBridgeId = firstSwitch.bridgeTabId;
    const retainedTabs = chromeMock.getTabs(win.id);
    assert.equal(retainedTabs.length, 1);
    assert.equal(retainedTabs[0].id, retainedBridgeId);
    assert.ok(service.protectedBridgeTabIds.has(retainedBridgeId));
    assert.ok(liveSync.protectedTabIds.has(retainedBridgeId));

    const createdBeforeRetry = chromeMock.tabsCreated.length;
    const retry = await service.switchSession(win.id, sessionA.sessionId);
    assert.equal(retry.bridgeClosed, true);
    assert.equal(retry.bridgeTabId, retainedBridgeId);
    const retryCreated = chromeMock.tabsCreated.slice(createdBeforeRetry);
    assert.ok(!retryCreated.some(tab => tab.url === bridgeUrl), 'retry must reuse the retained bridge instead of creating another');
    const retriedTabs = chromeMock.getTabs(win.id);
    assert.equal(retriedTabs.length, 1);
    assert.ok(retriedTabs.some(tab => tab.url === 'https://retained-a.test/'));
    assert.ok(!retriedTabs.some(tab => tab.id === retainedBridgeId));
    assert.equal(service.protectedBridgeTabIds.size, 0);
    assert.equal(liveSync.protectedTabIds.size, 0);

    // Same-session mount: A -> C without mounting leaves the bridge, then switchSession(win, C) mounts C and cleans it.
    const sameWin = chromeMock.addWindow({ tabs: [{ url: 'https://same-source.test/', title: 'Same Source' }] });
    await service.bindWindowToSession(sameWin.id, sessionA.sessionId);
    const sameFirst = await service.switchSession(sameWin.id, sessionC.sessionId, { mountTarget: false });
    assert.equal(sameFirst.bridgeClosed, false);
    const sameRetainedBridgeId = sameFirst.bridgeTabId;
    const sameRetry = await service.switchSession(sameWin.id, sessionC.sessionId);
    assert.equal(sameRetry.unchanged, true);
    assert.equal(sameRetry.bridgeClosed, true);
    assert.equal(sameRetry.bridgeTabId, sameRetainedBridgeId);
    const sameFinalTabs = chromeMock.getTabs(sameWin.id);
    assert.equal(sameFinalTabs.length, 1);
    assert.ok(sameFinalTabs.some(tab => tab.url === 'https://retained-c.test/'));
    assert.ok(!sameFinalTabs.some(tab => tab.id === sameRetainedBridgeId));
    assert.equal(service.protectedBridgeTabIds.size, 0);
    assert.equal(liveSync.protectedTabIds.size, 0);
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession closes extra stale protected bridges when a tab remains and keeps one when bridges are the only tabs', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionTarget = await createSession(harness, 'Multiple Bridge Target');
    await createTabs(repo, sessionTarget.sessionId, [{ url: 'https://multiple-bridge-target.test/', title: 'Multiple Bridge Target' }]);
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');
    const win = chromeMock.addWindow({ id: 5, tabs: [] });
    chromeMock.addTab(win.id, { id: 101, url: bridgeUrl, title: 'Stale Bridge 101' });
    chromeMock.addTab(win.id, { id: 102, url: bridgeUrl, title: 'Stale Bridge 102' });
    service.protectedBridgeTabIds.add(101);
    service.protectedBridgeTabIds.add(102);
    liveSync.protectedTabIds.add(101);
    liveSync.protectedTabIds.add(102);

    const unopenedTarget = await service.switchSession(win.id, sessionTarget.sessionId, { mountTarget: false });
    assert.equal(unopenedTarget.bridgeClosed, false);
    const remainingTabs = chromeMock.getTabs(win.id);
    assert.equal(remainingTabs.length, 1, 'multiple stale bridges must be reduced to one survivor when no other tab exists');
    const survivingBridgeId = remainingTabs[0].id;
    const closedBridgeId = survivingBridgeId === 101 ? 102 : 101;
    assert.ok(service.protectedBridgeTabIds.has(survivingBridgeId));
    assert.ok(!service.protectedBridgeTabIds.has(closedBridgeId));
    assert.ok(liveSync.protectedTabIds.has(survivingBridgeId));
    assert.ok(!liveSync.protectedTabIds.has(closedBridgeId));

    const mounted = await service.switchSession(win.id, sessionTarget.sessionId);
    assert.equal(mounted.unchanged, true);
    assert.equal(mounted.bridgeClosed, true);
    assert.equal(mounted.bridgeTabId, survivingBridgeId);
    const finalTabs = chromeMock.getTabs(win.id);
    assert.equal(finalTabs.length, 1);
    assert.ok(finalTabs.some(tab => tab.url === 'https://multiple-bridge-target.test/'));
    assert.equal(service.protectedBridgeTabIds.size, 0);
    assert.equal(liveSync.protectedTabIds.size, 0);
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession from an unbound window closes old tabs directly without importing them into the target session', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync, driver } = harness;
    const sessionTarget = await createSession(harness, 'Bound Target');
    const targetTab = (await createTabs(repo, sessionTarget.sessionId, [{ url: 'https://target-unbound.test/', title: 'Target Unbound' }]))[0];
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://old.example/', title: 'Old Example' }] });
    const oldTabId = chromeMock.getTabs(win.id)[0].id;

    const result = await service.switchSession(win.id, sessionTarget.sessionId);

    assert.equal(service.getWindowSession(win.id), sessionTarget.sessionId);
    assert.equal(chromeMock.storageData.windowToSession[String(win.id)], sessionTarget.sessionId);
    const allNodes = await driver.readAll('nodes');
    assert.ok(!allNodes.some(node => node.url === 'https://old.example/'), 'old unbound window URL must not become a logical node');
    assert.ok(allNodes.some(node => node.logicalId === targetTab.logicalId));
    assert.ok(chromeMock.tabsRemoved.includes(oldTabId));
    const finalTabs = chromeMock.getTabs(win.id);
    assert.equal(finalTabs.length, 1);
    assert.ok(finalTabs.some(tab => tab.url === 'https://target-unbound.test/'));
    assert.ok(!finalTabs.some(tab => tab.url.includes('old.example')));
    assert.equal(chromeMock.zeroTabEvents.length, 0);
    assert.equal(liveSync.calls.sync.length, 0, 'unbound source must not call syncWindowToSession for target import');
    assert.equal(liveSync.calls.unmount.length, 0);
    assert.equal(result.bridgeClosed, true);
    assert.deepEqual(result.unmountedLogicalIds, []);

    // Empty target keeps the protected internal bridge as the surviving tab; old URL is still not imported.
    const emptySession = await createSession(harness, 'Empty Target');
    const emptyWin = chromeMock.addWindow({ tabs: [{ url: 'https://old-empty.example/', title: 'Old Empty' }] });
    const emptyOldTabId = chromeMock.getTabs(emptyWin.id)[0].id;
    const emptyResult = await service.switchSession(emptyWin.id, emptySession.sessionId);
    assert.equal(emptyResult.mountedLogicalId, null);
    assert.equal(emptyResult.bridgeClosed, false);
    assert.ok(chromeMock.tabsRemoved.includes(emptyOldTabId));
    const emptyTabs = chromeMock.getTabs(emptyWin.id);
    assert.equal(emptyTabs.length, 1);
    const emptyBridge = emptyTabs[0];
    assert.equal(emptyBridge.url, chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace'));
    assert.equal(defaultIsInternalTab(emptyBridge), true);
    assert.ok(service.protectedBridgeTabIds.has(emptyBridge.id));
    assert.ok(liveSync.protectedTabIds.has(emptyBridge.id));
    assert.equal(service.getWindowSession(emptyWin.id), emptySession.sessionId);
    assert.ok(!(await driver.readAll('nodes')).some(node => node.url === 'https://old-empty.example/'));
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession bridge URL is internal at tabs.onCreated receipt before addProtectedTabId and never imported', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync, driver } = harness;
    const sessionA = await createSession(harness, 'Race Source');
    const sessionB = await createSession(harness, 'Race Target');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://race-b.test/', title: 'Race B' }]);
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://race-a.test/', title: 'Race A' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);

    const events = [];
    const createdInfo = [];
    const originalAddProtected = liveSync.addProtectedTabId.bind(liveSync);
    liveSync.addProtectedTabId = tabId => {
        events.push(['protect', tabId]);
        originalAddProtected(tabId);
    };
    const originalCreate = chromeMock.api.tabs.create;
    chromeMock.api.tabs.create = async props => {
        const tab = await originalCreate(props);
        const url = tab.pendingUrl || tab.url || '';
        createdInfo.push({ id: tab.id, url });
        events.push(['onCreated', tab.id, url]);
        // Simulate LiveTabSync receiving tabs.onCreated synchronously before chrome.tabs.create resolves to SessionService and before addProtectedTabId runs.
        const isBridgeCandidate = url === 'about:blank' || url.includes('mru/popup.html?bridge=workspace');
        if (isBridgeCandidate && !defaultIsInternalTab(tab)) {
            const boundSessionId = service.getWindowSession(props.windowId);
            if (boundSessionId) {
                const receipt = await repo.createTab({ sessionId: boundSessionId, containerId: boundSessionId, url, title: '' });
                await receipt.materialized;
                const attach = await repo.attachLive({
                    nativeTabId: tab.id,
                    windowId: props.windowId,
                    nativeGroupId: -1,
                    lastKnownIndex: tab.index ?? 0,
                    lastKnownUrl: url,
                    lastKnownTitle: ''
                }, receipt.value.logicalId);
                await attach.materialized;
            }
        }
        return tab;
    };

    const result = await service.switchSession(win.id, sessionB.sessionId);
    const bridgeInfo = createdInfo.find(info => info.id === result.bridgeTabId);
    assert.ok(bridgeInfo);
    assert.equal(bridgeInfo.url, chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace'));
    assert.equal(defaultIsInternalTab(bridgeInfo), true, 'bridge URL must be classified internal at tabs.onCreated receipt');
    const onCreatedIndex = events.findIndex(event => event[0] === 'onCreated' && event[1] === result.bridgeTabId);
    const protectIndex = events.findIndex(event => event[0] === 'protect' && event[1] === result.bridgeTabId);
    assert.ok(onCreatedIndex >= 0);
    assert.ok(protectIndex > onCreatedIndex, 'simulated tabs.onCreated raced ahead of addProtectedTabId');
    const allNodes = await driver.readAll('nodes');
    assert.ok(!allNodes.some(node => node.url === bridgeInfo.url), 'internal bridge URL must never become a logical node');
    const allLinks = await driver.readAll('liveLinks');
    assert.ok(!allLinks.some(link => link.nativeTabId === result.bridgeTabId), 'bridge native tab must never have a liveLink');
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('restoreWorkspace rejects concurrent calls with WORKSPACE_RESTORE_IN_PROGRESS and only runs one restore', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const session = await createSession(harness, 'Concurrent');
    await createTabs(repo, session.sessionId, [{ url: 'https://concurrent.test/', title: 'Concurrent' }]);
    const oldWin = chromeMock.addWindow({ id: 301, tabs: [] });
    await service.bindWindowToSession(oldWin.id, session.sessionId, { syncLive: false });
    service.windowRuntime = {
        getAll: async () => {
            await new Promise(resolve => setTimeout(resolve, 10));
            return chromeMock.api.windows.getAll();
        },
        create: async data => {
            await new Promise(resolve => setTimeout(resolve, 10));
            return chromeMock.api.windows.create(data);
        },
        remove: async id => chromeMock.api.windows.remove(id),
        update: async (id, info) => chromeMock.api.windows.update(id, info)
    };
    const snapshot = { id: 'concurrent-snapshot', sessions: [{ sessionId: session.sessionId, windowId: oldWin.id }] };
    const first = service.restoreWorkspace(snapshot);
    assert.equal(service.restoringWorkspace, true, 'flag must be set synchronously before the first await');
    const second = service.restoreWorkspace(snapshot);
    const results = await Promise.allSettled([first, second]);
    const fulfilled = results.filter(entry => entry.status === 'fulfilled');
    const rejected = results.filter(entry => entry.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'WORKSPACE_RESTORE_IN_PROGRESS');
    assert.equal(chromeMock.windowCreateCalls.length, 1);
    assert.equal(chromeMock.windowRemoveCalls.filter(id => id === oldWin.id).length, 1);
    assert.equal(service.restoringWorkspace, false);
});

test('restoreWorkspace late close-phase failure drops closed old windows and restores metadata without closed replacement IDs', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Late A');
    const sessionB = await createSession(harness, 'Late B');
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://late-a.test/', title: 'Late A' }]);
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://late-b.test/', title: 'Late B' }]);
    const oldA = chromeMock.addWindow({ id: 201, tabs: [] });
    const oldB = chromeMock.addWindow({ id: 202, tabs: [] });
    await service.bindWindowToSession(oldA.id, sessionA.sessionId, { syncLive: false });
    await service.bindWindowToSession(oldB.id, sessionB.sessionId, { syncLive: false });
    const createdIds = [];
    service.windowRuntime = {
        getAll: async () => chromeMock.api.windows.getAll(),
        create: async data => {
            const win = await chromeMock.api.windows.create(data);
            createdIds.push(win.id);
            return win;
        },
        remove: async id => {
            if (id === 202) throw new Error('injected old window close failure');
            return chromeMock.api.windows.remove(id);
        },
        update: async (id, info) => chromeMock.api.windows.update(id, info)
    };
    await assert.rejects(
        () => service.restoreWorkspace({
            id: 'late-close-fail',
            sessions: [
                { sessionId: sessionA.sessionId, windowId: 201 },
                { sessionId: sessionB.sessionId, windowId: 202 }
            ]
        }),
        /injected old window close failure/
    );
    assert.equal(createdIds.length, 2);
    const replacementA = createdIds[0];
    const replacementB = createdIds[1];
    const closedIds = [201, replacementB];
    assert.equal(chromeMock.windows.has(201), false);
    assert.equal(chromeMock.windows.has(202), true);
    assert.equal(chromeMock.windows.has(replacementA), true);
    assert.equal(chromeMock.windows.has(replacementB), false);
    assert.deepEqual(service.windowToSession, {
        '202': sessionB.sessionId,
        [String(replacementA)]: sessionA.sessionId
    });
    assert.deepEqual(chromeMock.storageData.windowToSession, service.windowToSession);
    assert.equal(Object.prototype.hasOwnProperty.call(service.windowToSession, '201'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(service.windowToSession, String(replacementB)), false);
    const metaA = await repo.getSession(sessionA.sessionId);
    const metaB = await repo.getSession(sessionB.sessionId);
    assert.ok(!closedIds.includes(metaA.lastBoundWindowId));
    assert.ok(!closedIds.includes(metaB.lastBoundWindowId));
    assert.equal(metaB.lastBoundWindowId, 202);
    assert.equal(metaA.lastBoundWindowId, replacementA, 'kept replacement bound to session A must remain its lastBoundWindowId');
    assert.ok(!closedIds.includes(metaA.lastBoundWindowId));
    assert.equal(service.restoringWorkspace, false);
});

test('restoreWorkspace rollback excludes a kept replacement omitted by authoritative getAll from windowToSession and lastBoundWindowId', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Vanished Kept A');
    const sessionB = await createSession(harness, 'Vanished Kept B');
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://vanished-kept-a.test/', title: 'Vanished Kept A' }]);
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://vanished-kept-b.test/', title: 'Vanished Kept B' }]);
    const oldA = chromeMock.addWindow({ id: 601, tabs: [] });
    const oldB = chromeMock.addWindow({ id: 602, tabs: [] });
    await service.bindWindowToSession(oldA.id, sessionA.sessionId, { syncLive: false });
    await service.bindWindowToSession(oldB.id, sessionB.sessionId, { syncLive: false });
    const createdIds = [];
    service.windowRuntime = {
        getAll: async () => chromeMock.api.windows.getAll(),
        create: async data => {
            const win = await chromeMock.api.windows.create(data);
            createdIds.push(win.id);
            return win;
        },
        remove: async id => {
            if (id === 602) {
                // The replacement for session A disappears externally while the close phase is about to fail on old window B.
                if (createdIds[0] !== undefined) await chromeMock.api.windows.remove(createdIds[0]);
                throw new Error('injected old window B close failure');
            }
            return chromeMock.api.windows.remove(id);
        },
        update: async (id, info) => chromeMock.api.windows.update(id, info)
    };
    await assert.rejects(
        () => service.restoreWorkspace({
            id: 'vanished-kept-replacement',
            sessions: [
                { sessionId: sessionA.sessionId, windowId: 601 },
                { sessionId: sessionB.sessionId, windowId: 602 }
            ]
        }),
        /injected old window B close failure/
    );
    assert.equal(createdIds.length, 2);
    const replacementA = createdIds[0];
    const replacementB = createdIds[1];
    assert.equal(chromeMock.windows.has(601), false);
    assert.equal(chromeMock.windows.has(602), true);
    assert.equal(chromeMock.windows.has(replacementA), false, 'kept replacement A must be gone from the authoritative getAll snapshot');
    assert.equal(chromeMock.windows.has(replacementB), false);
    assert.deepEqual(service.windowToSession, { '602': sessionB.sessionId });
    assert.equal(Object.prototype.hasOwnProperty.call(service.windowToSession, String(replacementA)), false);
    assert.equal(service.getWindowSession(replacementA), null);
    assert.deepEqual(chromeMock.storageData.windowToSession, service.windowToSession);
    const metaA = await repo.getSession(sessionA.sessionId);
    const metaB = await repo.getSession(sessionB.sessionId);
    assert.notEqual(metaA.lastBoundWindowId, replacementA);
    assert.equal(metaA.lastBoundWindowId, null, 'session A has no surviving bound window after its kept replacement vanished');
    assert.equal(metaB.lastBoundWindowId, 602);
    assert.equal(service.restoringWorkspace, false);
});

test('restoreWorkspace rollback still treats a kept replacement as surviving when rollback getAll fails', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Fallback Kept A');
    const sessionB = await createSession(harness, 'Fallback Kept B');
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://fallback-kept-a.test/', title: 'Fallback Kept A' }]);
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://fallback-kept-b.test/', title: 'Fallback Kept B' }]);
    const oldA = chromeMock.addWindow({ id: 611, tabs: [] });
    const oldB = chromeMock.addWindow({ id: 612, tabs: [] });
    await service.bindWindowToSession(oldA.id, sessionA.sessionId, { syncLive: false });
    await service.bindWindowToSession(oldB.id, sessionB.sessionId, { syncLive: false });
    const createdIds = [];
    let getAllCalls = 0;
    service.windowRuntime = {
        getAll: async () => {
            getAllCalls += 1;
            // The initial restore snapshot succeeds; every later rollback snapshot throws so only cached pre-restore ids are available.
            if (getAllCalls > 1) throw new Error('injected rollback getAll failure');
            return chromeMock.api.windows.getAll();
        },
        create: async data => {
            const win = await chromeMock.api.windows.create(data);
            createdIds.push(win.id);
            return win;
        },
        remove: async id => {
            if (id === 612) throw new Error('injected old window B close failure');
            return chromeMock.api.windows.remove(id);
        },
        update: async (id, info) => chromeMock.api.windows.update(id, info)
    };
    await assert.rejects(
        () => service.restoreWorkspace({
            id: 'fallback-kept-replacement',
            sessions: [
                { sessionId: sessionA.sessionId, windowId: 611 },
                { sessionId: sessionB.sessionId, windowId: 612 }
            ]
        }),
        /injected old window B close failure/
    );
    assert.equal(createdIds.length, 2);
    const replacementA = createdIds[0];
    const replacementB = createdIds[1];
    assert.equal(chromeMock.windows.has(611), false);
    assert.equal(chromeMock.windows.has(612), true);
    assert.equal(chromeMock.windows.has(replacementA), true);
    assert.equal(chromeMock.windows.has(replacementB), false);
    assert.deepEqual(service.windowToSession, {
        '612': sessionB.sessionId,
        [String(replacementA)]: sessionA.sessionId
    });
    const metaA = await repo.getSession(sessionA.sessionId);
    const metaB = await repo.getSession(sessionB.sessionId);
    assert.equal(metaA.lastBoundWindowId, replacementA, 'fallback rollback must keep treating the replacement as surviving');
    assert.equal(metaB.lastBoundWindowId, 612);
    assert.equal(service.restoringWorkspace, false);
});

test('restoreWorkspace treats a window removal error after disappearance as a closed window and succeeds', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const session = await createSession(harness, 'Gone After Throw');
    await createTabs(repo, session.sessionId, [{ url: 'https://gone.test/', title: 'Gone' }]);
    const oldWin = chromeMock.addWindow({ id: 251, tabs: [] });
    await service.bindWindowToSession(oldWin.id, session.sessionId, { syncLive: false });
    service.windowRuntime = {
        getAll: async () => chromeMock.api.windows.getAll(),
        create: async data => chromeMock.api.windows.create(data),
        remove: async id => {
            if (id === 251) {
                await chromeMock.api.windows.remove(id);
                throw new Error('late removal acknowledgement failure');
            }
            return chromeMock.api.windows.remove(id);
        },
        update: async (id, info) => chromeMock.api.windows.update(id, info)
    };
    const result = await service.restoreWorkspace({
        id: 'gone-after-throw',
        sessions: [{ sessionId: session.sessionId, windowId: 251 }]
    });
    assert.equal(result.rolledBack, false);
    assert.deepEqual(result.closedWindowIds, [251]);
    assert.equal(chromeMock.windows.has(251), false);
    assert.equal(service.getWindowSession(251), null);
    assert.equal(chromeMock.storageData.windowToSession['251'], undefined);
    assert.equal(service.getWindowSession(result.restored[0].windowId), session.sessionId);
    assert.equal(service.restoringWorkspace, false);
});

test('bindWindowToSession restores memory and stored binding when storage.set or updateSessionMeta fails', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Bind A');
    const sessionB = await createSession(harness, 'Bind B');
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://bind-atomic.test/', title: 'Bind Atomic' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);

    const originalStorageSet = chromeMock.api.storage.local.set;
    let failStorageOnce = true;
    chromeMock.api.storage.local.set = async items => {
        if (failStorageOnce) {
            failStorageOnce = false;
            throw new Error('storage set failed');
        }
        return originalStorageSet(items);
    };
    await assert.rejects(() => service.bindWindowToSession(win.id, sessionB.sessionId, { syncLive: false }), /storage set failed/);
    chromeMock.api.storage.local.set = originalStorageSet;
    assert.equal(service.getWindowSession(win.id), sessionA.sessionId);
    assert.equal(chromeMock.storageData.windowToSession[String(win.id)], sessionA.sessionId);
    assert.equal((await repo.getSession(sessionB.sessionId)).lastBoundWindowId, null);

    const originalUpdateSessionMeta = repo.updateSessionMeta.bind(repo);
    let failMetaOnce = true;
    repo.updateSessionMeta = async (sessionId, patch) => {
        if (failMetaOnce && sessionId === sessionB.sessionId) {
            failMetaOnce = false;
            throw new Error('meta update failed');
        }
        return originalUpdateSessionMeta(sessionId, patch);
    };
    await assert.rejects(() => service.bindWindowToSession(win.id, sessionB.sessionId, { syncLive: false }), /meta update failed/);
    repo.updateSessionMeta = originalUpdateSessionMeta;
    assert.equal(service.getWindowSession(win.id), sessionA.sessionId);
    assert.equal(chromeMock.storageData.windowToSession[String(win.id)], sessionA.sessionId);
    assert.equal((await repo.getSession(sessionB.sessionId)).lastBoundWindowId, null);
    assert.equal((await repo.getSession(sessionA.sessionId)).lastBoundWindowId, win.id);
});

test('switchSession throws LIVE_SYNC_UNMOUNT_UNAVAILABLE before closing tabs or unbinding when unmountLogicalIds is missing', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'No Unmount A');
    const sessionB = await createSession(harness, 'No Unmount B');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://no-unmount-b.test/', title: 'No Unmount B' }]);
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://no-unmount-a.test/', title: 'No Unmount A' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    const createdBefore = chromeMock.tabsCreated.length;
    const removedBefore = chromeMock.tabsRemoved.length;
    liveSync.unmountLogicalIds = undefined;
    await assert.rejects(
        () => service.switchSession(win.id, sessionB.sessionId),
        error => error.code === 'LIVE_SYNC_UNMOUNT_UNAVAILABLE'
    );
    assert.equal(chromeMock.tabsCreated.length, createdBefore);
    assert.equal(chromeMock.tabsRemoved.length, removedBefore);
    assert.equal(service.getWindowSession(win.id), sessionA.sessionId);
    assert.ok(chromeMock.getTabs(win.id).some(tab => tab.url === 'https://no-unmount-a.test/'));
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('switchSession releases both protection sets when the bridge tab already vanished before close', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo, liveSync } = harness;
    const sessionA = await createSession(harness, 'Vanished A');
    const sessionB = await createSession(harness, 'Vanished B');
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://vanished-b.test/', title: 'Vanished B' }]);
    const win = chromeMock.addWindow({ tabs: [{ url: 'https://vanished-a.test/', title: 'Vanished A' }] });
    await service.bindWindowToSession(win.id, sessionA.sessionId);
    liveSync.onFocus = async () => {
        const bridgeTab = chromeMock.getTabs(win.id).find(tab => tab.url === 'about:blank'
            || (defaultIsInternalTab(tab) && tab.url.includes('bridge=workspace')));
        if (bridgeTab) {
            chromeMock.addTab(win.id, { url: 'https://survivor.test/', title: 'Survivor' });
            await chromeMock.api.tabs.remove(bridgeTab.id);
        }
    };
    const result = await service.switchSession(win.id, sessionB.sessionId);
    assert.equal(result.bridgeClosed, true);
    assert.equal(service.protectedBridgeTabIds.size, 0);
    assert.equal(liveSync.protectedTabIds.size, 0);
    assert.ok(!service.protectedBridgeTabIds.has(result.bridgeTabId));
    assert.ok(!liveSync.protectedTabIds.has(result.bridgeTabId));
    assert.equal(chromeMock.zeroTabEvents.length, 0);
});

test('applyLegacyMigrationState serializes live binding and workspace mutations made while its mutator awaits', async () => {
    const initialStorage = {
        windowToSession: { '1': 'legacy-work' },
        workspaceHistory: [],
        favoriteWorkspaces: [],
        lastKnownWorkspace: {
            id: 'legacy-last',
            sessions: [{ sessionId: 'legacy-work', windowId: 1 }],
            windowCount: 1,
            sessionCount: 1
        }
    };
    const harness = await createHarness({ initialStorage });
    const { chromeMock, service } = harness;
    const liveSession = await createSession(harness, 'Live Session');

    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseResolve;
    const release = new Promise(resolve => { releaseResolve = resolve; });
    const applyPromise = service.applyLegacyMigrationState(async draft => {
        enteredResolve();
        await release;
        draft.windowToSession['1'] = 'migrated-work';
        draft.lastKnownWorkspace = {
            ...draft.lastKnownWorkspace,
            sessions: [{ sessionId: 'migrated-work', windowId: 1 }]
        };
        return { changedKeys: ['windowToSession', 'lastKnownWorkspace'] };
    });
    await entered;

    const bindPromise = service.bindWindowToSession(2, liveSession.sessionId, { syncLive: false, scheduleShadow: false });
    const favoritePromise = service.saveFavoriteWorkspace('Live Favorite');
    releaseResolve();
    await Promise.all([applyPromise, bindPromise, favoritePromise]);

    assert.deepEqual(service.windowToSession, { '1': 'migrated-work', '2': liveSession.sessionId });
    assert.deepEqual(chromeMock.storageData.windowToSession, { '1': 'migrated-work', '2': liveSession.sessionId });
    assert.equal(service.lastKnownWorkspace.sessions[0].sessionId, 'migrated-work');
    assert.equal(chromeMock.storageData.lastKnownWorkspace.sessions[0].sessionId, 'migrated-work');
    assert.equal(service.favoriteWorkspaces[0].name, 'Live Favorite');
    assert.equal(chromeMock.storageData.favoriteWorkspaces[0].name, 'Live Favorite');
});

test('applyLegacyMigrationState paused storage write queues later live binding and workspace writes coherently', async () => {
    const initialStorage = {
        windowToSession: { '1': 'legacy-work' },
        workspaceHistory: [],
        favoriteWorkspaces: [],
        lastKnownWorkspace: null
    };
    const harness = await createHarness({ initialStorage });
    const { chromeMock, service } = harness;
    const liveSession = await createSession(harness, 'Live Paused Storage');

    const originalSet = chromeMock.storage.set;
    let pausedResolve;
    const paused = new Promise(resolve => { pausedResolve = resolve; });
    let releaseResolve;
    const release = new Promise(resolve => { releaseResolve = resolve; });
    let intercepted = false;
    chromeMock.storage.set = async items => {
        if (!intercepted && items?.windowToSession?.['1'] === 'migrated-work') {
            intercepted = true;
            pausedResolve();
            await release;
        }
        return originalSet(items);
    };
    const applyPromise = service.applyLegacyMigrationState(draft => {
        draft.windowToSession['1'] = 'migrated-work';
        return { changedKeys: ['windowToSession'] };
    });
    await paused;
    const bindPromise = service.bindWindowToSession(2, liveSession.sessionId, { syncLive: false, scheduleShadow: false });
    const favoritePromise = service.saveFavoriteWorkspace('Paused Favorite');
    releaseResolve();
    await Promise.all([applyPromise, bindPromise, favoritePromise]);

    assert.deepEqual(service.windowToSession, { '1': 'migrated-work', '2': liveSession.sessionId });
    assert.deepEqual(chromeMock.storageData.windowToSession, { '1': 'migrated-work', '2': liveSession.sessionId });
    assert.equal(service.favoriteWorkspaces[0].name, 'Paused Favorite');
    assert.equal(chromeMock.storageData.favoriteWorkspaces[0].name, 'Paused Favorite');
});

test('applyLegacyMigrationState leaves memory and storage unchanged when its storage write fails', async () => {
    const initialStorage = {
        windowToSession: { '1': 'legacy-work' },
        workspaceHistory: [],
        favoriteWorkspaces: [],
        lastKnownWorkspace: {
            id: 'legacy-last-failure',
            sessions: [{ sessionId: 'legacy-work', windowId: 1 }],
            windowCount: 1,
            sessionCount: 1
        }
    };
    const harness = await createHarness({ initialStorage });
    const { chromeMock, service } = harness;
    const originalSet = chromeMock.storage.set;
    let failOnce = true;
    chromeMock.storage.set = async items => {
        if (failOnce && items?.windowToSession?.['1'] === 'migrated-work') {
            failOnce = false;
            throw new Error('injected migration storage failure');
        }
        return originalSet(items);
    };
    await assert.rejects(
        () => service.applyLegacyMigrationState(draft => {
            draft.windowToSession['1'] = 'migrated-work';
            draft.lastKnownWorkspace = {
                ...draft.lastKnownWorkspace,
                sessions: [{ sessionId: 'migrated-work', windowId: 1 }]
            };
            return { changedKeys: ['windowToSession', 'lastKnownWorkspace'] };
        }),
        /injected migration storage failure/
    );
    assert.deepEqual(service.windowToSession, { '1': 'legacy-work' });
    assert.deepEqual(chromeMock.storageData.windowToSession, { '1': 'legacy-work' });
    assert.equal(service.lastKnownWorkspace.sessions[0].sessionId, 'legacy-work');
    assert.equal(chromeMock.storageData.lastKnownWorkspace.sessions[0].sessionId, 'legacy-work');
});

test('restoreWorkspace persists lastKnownWorkspace with actual replacement window IDs and only restored sessions', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Workspace Snapshot');
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://snapshot-ws.test/', title: 'Snapshot WS' }]);
    const oldWin = chromeMock.addWindow({ id: 401, tabs: [] });
    await service.bindWindowToSession(oldWin.id, sessionA.sessionId, { syncLive: false });
    const result = await service.restoreWorkspace({
        id: 'snapshot-ws',
        timestamp: 5,
        sessions: [
            { sessionId: sessionA.sessionId, windowId: 401, left: 11, top: 12, width: 800, height: 600 },
            { sessionId: 'missing-session', windowId: 402 }
        ]
    }, { skipMissingSessions: true });
    assert.deepEqual(result.skippedSessionIds, ['missing-session']);
    assert.equal(result.restored.length, 1);
    const replacementWindowId = result.restored[0].windowId;
    assert.notEqual(replacementWindowId, 401);
    assert.equal(service.lastKnownWorkspace.sessions.length, 1);
    assert.equal(service.lastKnownWorkspace.sessions[0].sessionId, sessionA.sessionId);
    assert.equal(service.lastKnownWorkspace.sessions[0].windowId, replacementWindowId);
    assert.equal(service.lastKnownWorkspace.sessions[0].left, 11);
    assert.equal(service.lastKnownWorkspace.windowCount, 1);
    assert.equal(service.lastKnownWorkspace.sessionCount, 1);
    assert.equal(chromeMock.storageData.lastKnownWorkspace.sessions[0].windowId, replacementWindowId);
    assert.equal(chromeMock.storageData.lastKnownWorkspace.sessions.some(entry => entry.sessionId === 'missing-session'), false);
});

test('restoreWorkspace reschedules a pending workspace update timer after failure rollback', async () => {
    const timers = createFakeTimers();
    const harness = await createHarness({ timers });
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Timer Failure');
    const oldWin = chromeMock.addWindow({ id: 501, tabs: [] });
    await service.bindWindowToSession(oldWin.id, sessionA.sessionId, { syncLive: false });
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://timer-fail.test/', title: 'Timer Fail' }]);
    service.scheduleWorkspaceUpdate(500);
    assert.equal(timers.scheduled.size, 1);
    const pendingHandle = service.workspaceUpdateTimer;
    service.windowRuntime = {
        getAll: async () => chromeMock.api.windows.getAll(),
        create: async () => { throw new Error('injected timer restore failure'); },
        remove: async id => chromeMock.api.windows.remove(id),
        update: async (id, info) => chromeMock.api.windows.update(id, info)
    };
    await assert.rejects(
        () => service.restoreWorkspace({ id: 'timer-fail', sessions: [{ sessionId: sessionA.sessionId, windowId: 501 }] }),
        /injected timer restore failure/
    );
    assert.ok(service.workspaceUpdateTimer !== null, 'pending workspace tracking timer must be rescheduled after rollback');
    assert.notEqual(service.workspaceUpdateTimer, pendingHandle);
    assert.equal(timers.scheduled.size, 1);
    assert.equal(timers.delays.at(-1), 1000);
    assert.equal(service.restoringWorkspace, false);
});

test('isWorkspaceTrivial descends nested groups and tolerates invalid session identifiers', async () => {
    const harness = await createHarness();
    const { service, repo } = harness;
    const session = await createSession(harness, 'Deep Group');
    const groupOne = await repo.createGroup({ sessionId: session.sessionId, containerId: session.sessionId, name: 'G1', color: 'blue' });
    await groupOne.materialized;
    const groupTwo = await repo.createGroup({ sessionId: session.sessionId, containerId: groupOne.value.logicalId, name: 'G2', color: 'red' });
    await groupTwo.materialized;
    const deepTab = await repo.createTab({ sessionId: session.sessionId, containerId: groupTwo.value.logicalId, url: 'https://deep-group.test/', title: 'Deep' });
    await deepTab.materialized;
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: session.sessionId }] }), false);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: { invalid: true } }] }), true);
    assert.equal(await service.isWorkspaceTrivial({ sessions: [{ sessionId: null }] }), true);
});

test('trackCurrentWorkspace snapshots and persists after a paused binding commits on the shared queue', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Track A');
    const sessionB = await createSession(harness, 'Track B');
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://track-a.test/', title: 'Track A' }]);
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://track-b.test/', title: 'Track B' }]);
    await service.bindWindowToSession(1, sessionA.sessionId, { syncLive: false, scheduleShadow: false });

    const originalSet = chromeMock.storage.set;
    let pausedResolve;
    const paused = new Promise(resolve => { pausedResolve = resolve; });
    let releaseResolve;
    const release = new Promise(resolve => { releaseResolve = resolve; });
    let intercepted = false;
    chromeMock.storage.set = async items => {
        if (!intercepted && items?.windowToSession?.['2'] === sessionB.sessionId) {
            intercepted = true;
            pausedResolve();
            await release;
        }
        return originalSet(items);
    };

    const bindPromise = service.bindWindowToSession(2, sessionB.sessionId, { syncLive: false, scheduleShadow: false });
    await paused;
    const trackPromise = service.trackCurrentWorkspace();
    releaseResolve();
    const [tracked] = await Promise.all([trackPromise, bindPromise]);

    assert.equal(intercepted, true);
    assert.ok(tracked, 'non-trivial workspace is tracked');
    assert.deepEqual(tracked.sessions.map(entry => entry.windowId), [1, 2], 'snapshot sees the binding committed on the serialized queue');
    assert.deepEqual(service.lastKnownWorkspace.sessions.map(entry => entry.windowId), [1, 2]);
    assert.deepEqual(chromeMock.storageData.lastKnownWorkspace.sessions.map(entry => entry.windowId), [1, 2]);
    assert.deepEqual(service.workspaceHistory.at(-1).sessions.map(entry => entry.windowId), [1, 2]);
});

test('saveFavoriteWorkspace snapshots the serialized draft after a paused binding commits', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Favorite A');
    const sessionB = await createSession(harness, 'Favorite B');
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://favorite-a.test/', title: 'Favorite A' }]);
    await service.bindWindowToSession(1, sessionA.sessionId, { syncLive: false, scheduleShadow: false });

    const originalSet = chromeMock.storage.set;
    let pausedResolve;
    const paused = new Promise(resolve => { pausedResolve = resolve; });
    let releaseResolve;
    const release = new Promise(resolve => { releaseResolve = resolve; });
    let intercepted = false;
    chromeMock.storage.set = async items => {
        if (!intercepted && items?.windowToSession?.['2'] === sessionB.sessionId) {
            intercepted = true;
            pausedResolve();
            await release;
        }
        return originalSet(items);
    };

    const bindPromise = service.bindWindowToSession(2, sessionB.sessionId, { syncLive: false, scheduleShadow: false });
    await paused;
    const favoritePromise = service.saveFavoriteWorkspace('Queued Favorite');
    releaseResolve();
    const [favorite] = await Promise.all([favoritePromise, bindPromise]);

    assert.equal(intercepted, true);
    assert.equal(favorite.name, 'Queued Favorite');
    assert.deepEqual(favorite.sessions.map(entry => entry.windowId), [1, 2], 'favorite snapshot includes the just-committed binding');
    assert.deepEqual(service.favoriteWorkspaces[0].sessions.map(entry => entry.windowId), [1, 2]);
    assert.deepEqual(chromeMock.storageData.favoriteWorkspaces[0].sessions.map(entry => entry.windowId), [1, 2]);
});

test('restoreWorkspace rollback merges only restore-owned window bindings and preserves a concurrent unrelated bind', async () => {
    const harness = await createHarness();
    const { chromeMock, service, repo } = harness;
    const sessionA = await createSession(harness, 'Rollback A');
    const sessionB = await createSession(harness, 'Rollback B');
    const sessionC = await createSession(harness, 'Rollback C');
    await createTabs(repo, sessionA.sessionId, [{ url: 'https://rollback-a.test/', title: 'Rollback A' }]);
    await createTabs(repo, sessionB.sessionId, [{ url: 'https://rollback-b.test/', title: 'Rollback B' }]);
    await createTabs(repo, sessionC.sessionId, [{ url: 'https://rollback-c.test/', title: 'Rollback C' }]);
    for (const windowId of [701, 702, 703]) chromeMock.addWindow({ id: windowId, tabs: [] });
    await service.bindWindowToSession(701, sessionA.sessionId, { syncLive: false, scheduleShadow: false });
    await service.bindWindowToSession(702, sessionB.sessionId, { syncLive: false, scheduleShadow: false });

    let concurrentBindPromise = null;
    service.windowRuntime = {
        getAll: async () => chromeMock.api.windows.getAll(),
        create: async data => chromeMock.api.windows.create(data),
        remove: async id => {
            if (id === 701) {
                // A concurrent bind on another window commits while restore is closing originals and before rollback persistence.
                // The old window stays open because removal fails, so rollback must restore both originals and remove replacements.
                concurrentBindPromise = service.bindWindowToSession(703, sessionC.sessionId, { syncLive: false, scheduleShadow: false });
                await concurrentBindPromise;
                throw new Error('injected restore rollback trigger');
            }
            return chromeMock.api.windows.remove(id);
        },
        update: async (id, info) => chromeMock.api.windows.update(id, info)
    };

    await assert.rejects(
        () => service.restoreWorkspace({
            id: 'rollback-concurrent-bind',
            sessions: [
                { sessionId: sessionA.sessionId, windowId: 701 },
                { sessionId: sessionB.sessionId, windowId: 702 }
            ]
        }),
        /injected restore rollback trigger/
    );
    assert.ok(concurrentBindPromise, 'restore reached the concurrent bind point');
    await concurrentBindPromise;

    assert.deepEqual(service.windowToSession, {
        '701': sessionA.sessionId,
        '702': sessionB.sessionId,
        '703': sessionC.sessionId
    });
    assert.deepEqual(chromeMock.storageData.windowToSession, {
        '701': sessionA.sessionId,
        '702': sessionB.sessionId,
        '703': sessionC.sessionId
    });
    assert.deepEqual(Object.keys(service.windowToSession).sort(), ['701', '702', '703'], 'rolled-back replacement bindings are removed without erasing unrelated windows');
    assert.equal((await repo.getSession(sessionC.sessionId)).lastBoundWindowId, 703);
});

test('workspace favorites and history tracking broadcast HISTORY_UPDATED when workspace selectors change', async () => {
    const harness = await createHarness();
    const bridge = createBridgeStub();
    harness.service.setEventBridge(bridge);
    const session = await createSession(harness, 'History Session');
    await createTabs(harness.repo, session.sessionId, [{ url: 'https://history.test/', title: 'History Tab' }]);
    const win = harness.chromeMock.addWindow({ tabs: [] });
    await harness.service.bindWindowToSession(win.id, session.sessionId, { syncLive: false, scheduleShadow: false });
    assert.equal(bridge.historyCalls, 0, 'window binding alone does not refresh workspace selector history');
    const favorite = await harness.service.saveFavoriteWorkspace('History Favorite');
    assert.equal(favorite.name, 'History Favorite');
    assert.equal(bridge.historyCalls, 1, 'saving a favorite notifies other windows');
    await harness.service.trackCurrentWorkspace();
    assert.ok(bridge.historyCalls >= 2, 'tracking workspace history notifies other windows');
});

test('HISTORY_UPDATED is suppressed when the committed workspace history/favorite write fails', async () => {
    const harness = await createHarness();
    const bridge = createBridgeStub();
    harness.service.setEventBridge(bridge);
    const originalStorageSet = harness.chromeMock.api.storage.local.set;
    let failStorageOnce = true;
    harness.chromeMock.api.storage.local.set = async items => {
        if (failStorageOnce) {
            failStorageOnce = false;
            throw new Error('history storage failed');
        }
        return originalStorageSet(items);
    };
    const beforeHistory = structuredClone(harness.service.workspaceHistory);
    const beforeFavorites = structuredClone(harness.service.favoriteWorkspaces);
    const beforeStoredHistory = structuredClone(harness.chromeMock.storageData.workspaceHistory);
    const beforeStoredFavorites = structuredClone(harness.chromeMock.storageData.favoriteWorkspaces);
    await assert.rejects(() => harness.service.mutatePersistedState(draft => {
        draft.workspaceHistory = [{ id: 'failed-history', sessions: [] }];
        draft.favoriteWorkspaces = [{ id: 'failed-favorite', name: 'Failed Favorite', sessions: [] }];
        return { changedKeys: ['workspaceHistory', 'favoriteWorkspaces'] };
    }), /history storage failed/);
    assert.equal(bridge.historyCalls, 0, 'failed storage write never broadcasts HISTORY_UPDATED');
    assert.deepEqual(harness.service.workspaceHistory, beforeHistory);
    assert.deepEqual(harness.service.favoriteWorkspaces, beforeFavorites);
    assert.deepEqual(harness.chromeMock.storageData.workspaceHistory, beforeStoredHistory);
    assert.deepEqual(harness.chromeMock.storageData.favoriteWorkspaces, beforeStoredFavorites);
    await harness.service.mutatePersistedState(draft => {
        draft.favoriteWorkspaces = [{ id: 'saved-favorite', name: 'Saved Favorite', sessions: [] }];
        return { changedKeys: ['favoriteWorkspaces'] };
    });
    assert.equal(bridge.historyCalls, 1, 'successful commit still broadcasts HISTORY_UPDATED once');
});

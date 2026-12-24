import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { LiveTabOwnership, LiveTabSync, defaultIsInternalTab } from '../../src/core/live-tab-sync.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

// ---------------------------------------------------------------------------
// Stateful Chrome-like test double with real tab events, groups and windows.
// chrome.bookmarks is a Proxy that throws on ANY property access so every
// LiveTabSync operation here is proven to avoid bookmark APIs completely.
// ---------------------------------------------------------------------------

class MockEvent {
    constructor({ removable = true } = {}) {
        this.listeners = new Set();
        this.ordered = [];
        if (!removable) {
            // Simulate minimal mocks that only record one callback and expose no removeListener.
            this.addListener = handler => {
                this.listeners.add(handler);
                this.ordered.push(handler);
            };
            return;
        }
        this.addListener = handler => {
            this.listeners.add(handler);
            this.ordered.push(handler);
        };
        this.removeListener = handler => {
            this.listeners.delete(handler);
        };
    }

    emit(...args) {
        for (const handler of [...this.listeners]) {
            handler(...args);
        }
    }

    get listenerCount() {
        return this.listeners.size;
    }
}

class MockChrome {
    constructor({ extensionId = 'test-extension' } = {}) {
        this.nextTabId = 1;
        this.nextGroupId = 100;
        this.tabsById = new Map();
        this.groupsById = new Map();
        this.windowsById = new Map();
        this.tabUpdates = [];
        this.windowUpdates = [];
        this.operationLog = [];
        this.createHook = null;
        this.queryGate = null;
        // When true, chrome.tabs.create resolves its native tab without delivering tabs.onCreated yet; tests use this
        // to model Chrome emitting onCreated independently of when the create promise settles.
        this.deferCreatedEmit = false;

        const throwBookmarks = new Proxy({}, {
            get(_target, property) {
                throw new Error(`chrome.bookmarks.${String(property)} must never be accessed by LiveTabSync`);
            }
        });
        this.bookmarks = throwBookmarks;

        this.runtime = {
            getURL: relativePath => `chrome-extension://${extensionId}/${String(relativePath ?? '').replace(/^\/+/, '')}`
        };

        this.windows = {
            update: async (windowId, properties) => {
                this.windowUpdates.push({ windowId, properties: { ...properties } });
                const window = this.windowsById.get(windowId);
                if (window) Object.assign(window, properties);
                return window ? { ...window } : { id: windowId, ...properties };
            }
        };

        this.tabs = {
            onCreated: new MockEvent(),
            onUpdated: new MockEvent(),
            onRemoved: new MockEvent(),
            onMoved: new MockEvent(),
            onDetached: new MockEvent(),
            onAttached: new MockEvent(),
            onActivated: new MockEvent(),
            query: async queryInfo => {
                if (this.queryGate) {
                    const gate = this.queryGate;
                    gate.entered?.();
                    await gate.promise;
                }
                return this.#sortedTabs()
                    .filter(tab => {
                        if (queryInfo?.windowId !== undefined && tab.windowId !== queryInfo.windowId) return false;
                        if (queryInfo?.active !== undefined && tab.active !== queryInfo.active) return false;
                        if (queryInfo?.index !== undefined && tab.index !== queryInfo.index) return false;
                        return true;
                    })
                    .map(tab => this.#snapshot(tab));
            },
            get: async tabId => {
                const tab = this.tabsById.get(tabId);
                if (!tab) throw new Error(`No tab with id: ${tabId}`);
                return this.#snapshot(tab);
            },
            create: async createProperties => {
                const tab = this.#insertTab({
                    windowId: createProperties.windowId ?? 1,
                    index: createProperties.index,
                    url: createProperties.url ?? '',
                    title: createProperties.title ?? this.#defaultTitleForUrl(createProperties.url ?? ''),
                    active: createProperties.active !== false
                });
                if (tab.active) {
                    this.#deactivateOthers(tab.windowId, tab.id);
                }
                const snapshot = this.#snapshot(tab);
                if (!this.deferCreatedEmit) {
                    this.tabs.onCreated.emit(snapshot);
                    if (tab.active) this.tabs.onActivated.emit({ tabId: tab.id, windowId: tab.windowId });
                }
                if (typeof this.createHook === 'function') await this.createHook(snapshot);
                return this.#snapshot(tab);
            },
            update: async (tabId, properties) => {
                const tab = this.tabsById.get(tabId);
                if (!tab) throw new Error(`No tab with id: ${tabId}`);
                this.tabUpdates.push({ tabId, properties: { ...properties } });
                const changed = {};
                for (const key of ['url', 'title', 'groupId', 'active', 'pendingUrl']) {
                    if (Object.prototype.hasOwnProperty.call(properties, key) && tab[key] !== properties[key]) {
                        tab[key] = properties[key];
                        changed[key] = properties[key];
                    }
                }
                if (properties.active === true) {
                    this.#deactivateOthers(tab.windowId, tab.id);
                    tab.active = true;
                    this.tabs.onActivated.emit({ tabId: tab.id, windowId: tab.windowId });
                }
                if (Object.prototype.hasOwnProperty.call(changed, 'url') || Object.prototype.hasOwnProperty.call(changed, 'title')) {
                    const changeInfo = {};
                    if (changed.url !== undefined) changeInfo.url = changed.url;
                    if (changed.title !== undefined) changeInfo.title = changed.title;
                    if (changed.pendingUrl !== undefined) changeInfo.url = changed.pendingUrl;
                    this.tabs.onUpdated.emit(tab.id, changeInfo, this.#snapshot(tab));
                }
                return this.#snapshot(tab);
            },
            remove: async ids => {
                const idList = Array.isArray(ids) ? ids : [ids];
                for (const tabId of idList) {
                    this.operationLog.push({ op: 'tabs.remove', tabId });
                    const tab = this.tabsById.get(tabId);
                    if (!tab) throw new Error(`No tab with id: ${tabId}`);
                    const windowId = tab.windowId;
                    this.tabsById.delete(tabId);
                    this.tabs.onRemoved.emit(tabId, { windowId, isWindowClosing: false });
                }
            },
            move: async (ids, moveInfo) => {
                const idList = Array.isArray(ids) ? ids : [ids];
                const moved = [];
                for (const tabId of idList) {
                    const tab = this.tabsById.get(tabId);
                    if (!tab) throw new Error(`No tab with id: ${tabId}`);
                    const sourceWindowId = tab.windowId;
                    const windowTabs = this.#windowTabsSorted(sourceWindowId);
                    const fromIndex = tab.index;
                    windowTabs.splice(windowTabs.findIndex(candidate => candidate.id === tabId), 1);
                    const targetWindowId = moveInfo.windowId ?? sourceWindowId;
                    const targetTabs = targetWindowId === sourceWindowId ? windowTabs : this.#windowTabsSorted(targetWindowId);
                    let targetIndex = moveInfo.index;
                    if (!Number.isInteger(targetIndex) || targetIndex < 0) targetIndex = targetTabs.length;
                    targetIndex = Math.max(0, Math.min(targetIndex, targetTabs.length));
                    tab.windowId = targetWindowId;
                    targetTabs.splice(targetIndex, 0, tab);
                    // Assign indices in the new array order; sorting by the old indices would undo the requested move.
                    targetTabs.forEach((candidate, position) => { candidate.index = position; });
                    this.operationLog.push({ op: 'tabs.move', tabId, index: targetIndex, sourceWindowId, targetWindowId });
                    // Real Chrome emits tabs.onMoved only for moves within one window; cross-window moves deliver
                    // onDetached followed by onAttached with the destination window.
                    if (targetWindowId === sourceWindowId) {
                        this.tabs.onMoved.emit(tabId, { windowId: targetWindowId, fromIndex, toIndex: targetIndex });
                    } else {
                        this.tabs.onDetached.emit(tabId, { oldWindowId: sourceWindowId, oldPosition: fromIndex });
                        this.tabs.onAttached.emit(tabId, { newWindowId: targetWindowId, newPosition: targetIndex });
                    }
                    moved.push(this.#snapshot(tab));
                }
                return Array.isArray(ids) ? moved : moved[0];
            },
            group: async options => {
                const tabIds = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds];
                const tabs = tabIds.map(tabId => {
                    const tab = this.tabsById.get(tabId);
                    if (!tab) throw new Error(`No tab with id: ${tabId}`);
                    return tab;
                });
                let groupId = options.groupId;
                const windowId = tabs[0].windowId;
                if (groupId === undefined || groupId === null || groupId === -1) {
                    groupId = this.nextGroupId++;
                    const group = { id: groupId, windowId, title: '', color: 'grey', collapsed: false };
                    this.groupsById.set(groupId, group);
                    this.tabGroups.onCreated.emit({ ...group });
                } else if (!this.groupsById.has(groupId)) {
                    throw new Error(`No group with id: ${groupId}`);
                }
                for (const tab of tabs) {
                    tab.groupId = groupId;
                    this.tabs.onUpdated.emit(tab.id, { groupId }, this.#snapshot(tab));
                }
                return groupId;
            },
            ungroup: async ids => {
                const tabIds = Array.isArray(ids) ? ids : [ids];
                const affectedGroups = new Set();
                for (const tabId of tabIds) {
                    const tab = this.tabsById.get(tabId);
                    if (!tab) throw new Error(`No tab with id: ${tabId}`);
                    if (tab.groupId !== -1) {
                        affectedGroups.add(tab.groupId);
                        tab.groupId = -1;
                        this.tabs.onUpdated.emit(tab.id, { groupId: -1 }, this.#snapshot(tab));
                    }
                }
                for (const groupId of affectedGroups) {
                    if (![...this.tabsById.values()].some(tab => tab.groupId === groupId)) {
                        const group = this.groupsById.get(groupId);
                        this.groupsById.delete(groupId);
                        if (group) this.tabGroups.onRemoved.emit({ ...group });
                    }
                }
            }
        };

        this.tabGroups = {
            onCreated: new MockEvent(),
            onUpdated: new MockEvent(),
            onRemoved: new MockEvent(),
            get: async groupId => {
                const group = this.groupsById.get(groupId);
                if (!group) throw new Error(`No group with id: ${groupId}`);
                return { ...group };
            },
            update: async (groupId, properties) => {
                const group = this.groupsById.get(groupId);
                if (!group) throw new Error(`No group with id: ${groupId}`);
                Object.assign(group, properties);
                this.tabGroups.onUpdated.emit({ ...group });
                return { ...group };
            }
        };
    }

    #snapshot(tab) {
        return { ...tab };
    }

    #defaultTitleForUrl(url) {
        if (typeof url !== 'string' || url.length === 0) return '';
        if (url.startsWith('about:blank')) return 'New Tab';
        try {
            const path = new URL(url).pathname.replace(/^\//, '');
            return path.length > 0 ? `Page ${path}` : `Page ${url}`;
        } catch {
            return url;
        }
    }

    addWindow(windowId, properties = {}) {
        const window = { id: windowId, focused: false, ...properties };
        this.windowsById.set(windowId, window);
        return window;
    }

    #windowTabsSorted(windowId) {
        return [...this.tabsById.values()]
            .filter(tab => tab.windowId === windowId)
            .sort((left, right) => left.index - right.index || left.id - right.id);
    }

    #sortedTabs() {
        return [...this.tabsById.values()].sort((left, right) => left.windowId - right.windowId || left.index - right.index || left.id - right.id);
    }

    #reindexWindow(windowId) {
        const tabs = this.#windowTabsSorted(windowId);
        tabs.forEach((tab, index) => { tab.index = index; });
    }

    #deactivateOthers(windowId, exceptTabId) {
        for (const tab of this.tabsById.values()) {
            if (tab.windowId === windowId && tab.id !== exceptTabId) tab.active = false;
        }
    }

    #insertTab({ windowId, index, url, title, active = false, groupId = -1 }) {
        if (!this.windowsById.has(windowId)) this.windowsById.set(windowId, { id: windowId, focused: false });
        const windowTabs = this.#windowTabsSorted(windowId);
        let insertIndex = Number.isInteger(index) ? Math.max(0, Math.min(index, windowTabs.length)) : windowTabs.length;
        const tab = {
            id: this.nextTabId++,
            windowId,
            index: insertIndex,
            url,
            title,
            active: Boolean(active),
            groupId
        };
        if (active) this.#deactivateOthers(windowId, tab.id);
        windowTabs.splice(insertIndex, 0, tab);
        windowTabs.forEach((candidate, position) => { candidate.index = position; });
        this.tabsById.set(tab.id, tab);
        return tab;
    }

    seedTab({ windowId = 1, id = null, index = null, url = 'about:blank', title = null, active = false, groupId = -1, ...extra } = {}) {
        if (!this.windowsById.has(windowId)) this.windowsById.set(windowId, { id: windowId, focused: false });
        if (id !== null) {
            const existing = this.tabsById.get(id);
            if (existing) return existing;
            if (id >= this.nextTabId) this.nextTabId = id + 1;
        }
        const windowTabs = this.#windowTabsSorted(windowId);
        const insertIndex = Number.isInteger(index) ? Math.max(0, Math.min(index, windowTabs.length)) : windowTabs.length;
        const assignedId = id !== null ? id : this.nextTabId++;
        const tab = {
            id: assignedId,
            windowId,
            index: insertIndex,
            url,
            title: title ?? this.#defaultTitleForUrl(url),
            active: Boolean(active),
            groupId,
            ...extra
        };
        if (active) this.#deactivateOthers(windowId, tab.id);
        windowTabs.splice(insertIndex, 0, tab);
        windowTabs.forEach((candidate, position) => { candidate.index = position; });
        this.tabsById.set(tab.id, tab);
        return { ...tab };
    }

    seedGroup({ id, windowId = 1, title = 'Group', color = 'blue' }) {
        const group = { id, windowId, title, color, collapsed: false };
        this.groupsById.set(id, group);
        if (id >= this.nextGroupId) this.nextGroupId = id + 1;
        return { ...group };
    }

    emitCreated(tabId) {
        const tab = this.tabsById.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        this.tabs.onCreated.emit(this.#snapshot(tab));
    }

    emitTabUpdated(tabId, changeInfo, overrideSnapshot = null) {
        const tab = overrideSnapshot ?? this.#snapshot(this.tabsById.get(tabId));
        this.tabs.onUpdated.emit(tabId, changeInfo, tab);
    }

    setTabSilently(tabId, changes) {
        const tab = this.tabsById.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        Object.assign(tab, changes);
    }

    simulateNavigate(tabId, { url, title = null } = {}) {
        const tab = this.tabsById.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        tab.url = url;
        tab.pendingUrl = undefined;
        if (title !== null) tab.title = title;
        this.tabs.onUpdated.emit(tabId, { status: 'loading', url }, this.#snapshot(tab));
        if (title !== null) {
            this.tabs.onUpdated.emit(tabId, { status: 'complete', title }, this.#snapshot(tab));
        }
    }

    closeTabExternally(tabId) {
        const tab = this.tabsById.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        const windowId = tab.windowId;
        this.tabsById.delete(tabId);
        this.tabs.onRemoved.emit(tabId, { windowId, isWindowClosing: false });
    }

    blockNextQuery() {
        let release;
        let enteredResolve;
        const entered = new Promise(resolve => { enteredResolve = resolve; });
        const promise = new Promise(resolve => { release = resolve; });
        this.queryGate = { promise, entered: enteredResolve };
        return {
            entered,
            release: () => {
                this.queryGate = null;
                release();
            }
        };
    }
}

// ---------------------------------------------------------------------------
// Harness and polling helpers
// ---------------------------------------------------------------------------

const waitFor = async (condition, label = 'condition', timeoutMs = 2500) => {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
        try {
            const result = await condition();
            if (result) return result;
        } catch (error) {
            lastError = error;
        }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
};

// True once every queued event handler (moves, tab imports/group changes, metadata writes) has settled.
const liveTabSyncQueueDrained = liveTabSync => liveTabSync.windowMoveQueues.size === 0
    && liveTabSync.tabQueues.size === 0
    && liveTabSync.metadataQueues.size === 0;

const createSyncHarness = async ({
    windowId = 1,
    ungroupSettleMs = 0,
    isInternalTab = undefined,
    mountTokenTimeoutMs = undefined,
    onTabVisited = undefined,
    mru = undefined,
    mock = new MockChrome()
} = {}) => {
    let uuidCounter = 0;
    let clockCounter = 0;
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 64 });
    const repository = new LogicalRepository({
        store: driver,
        pipeline,
        cacheSize: 64,
        createUuid: () => `logical-${++uuidCounter}`,
        clock: () => 1000 + (++clockCounter)
    });
    await repository.init();
    const sessionReceipt = await repository.createSession({ name: 'Test Session' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    mock.addWindow(windowId);
    const windowSessions = new Map([[windowId, sessionId]]);
    const liveTabSync = new LiveTabSync({
        chrome: mock,
        repository,
        getWindowSession: id => windowSessions.get(id) ?? null,
        isInternalTab,
        mountTokenTimeoutMs,
        onTabVisited,
        mru,
        clock: () => 5000 + (++clockCounter),
        ungroupSettleMs
    });
    return {
        mock,
        driver,
        pipeline,
        repository,
        liveTabSync,
        sessionId,
        windowId,
        windowSessions,
        async readNodes() {
            await repository.materializePending();
            return repository.store.readAll('nodes');
        },
        async readLiveLinks() {
            await repository.materializePending();
            return repository.store.readAll('liveLinks');
        },
        async pageItems(containerId) {
            return (await repository.getContainerPage(containerId, { limit: 1000 })).items;
        },
        async createLogicalTab({ sessionId: targetSession = sessionId, containerId = sessionId, url, title, anchorLogicalId = null, relation = 'after' } = {}) {
            const receipt = await repository.createTab({
                sessionId: targetSession,
                containerId,
                url,
                title,
                anchorLogicalId,
                relation
            });
            await receipt.materialized;
            return receipt.value;
        },
        async attachNative(tab, logicalId) {
            const receipt = await repository.attachLive({
                nativeTabId: tab.id,
                windowId: tab.windowId,
                groupId: tab.groupId ?? -1,
                index: tab.index ?? 0,
                url: tab.url,
                title: tab.title,
                lastKnownUrl: tab.url,
                lastKnownTitle: tab.title
            }, logicalId);
            await receipt.materialized;
        }
    };
};

// ---------------------------------------------------------------------------
// Ownership and internal filtering
// ---------------------------------------------------------------------------

test('LiveTabOwnership reference counts, Set-like iteration and idempotent delete', () => {
    const ownership = new LiveTabOwnership();
    assert.equal(ownership.has(7), false);
    assert.equal(ownership.delete(7), false);
    assert.equal(ownership.add(7), ownership);
    ownership.add(7).add(9);
    assert.equal(ownership.has(7), true);
    assert.equal(ownership.has(9), true);
    assert.deepEqual([...ownership].sort((a, b) => a - b), [7, 9]);
    assert.equal(ownership.delete(7), true);
    assert.equal(ownership.has(7), true, 'second reference must keep ownership active');
    assert.equal(ownership.delete(7), true);
    assert.equal(ownership.has(7), false);
    assert.equal(ownership.delete(7), false);
    assert.deepEqual([...ownership], [9]);
});

test('default internal detection excludes MRU popup and workspace bridge pages', () => {
    const chrome = { runtime: { getURL: relative => `chrome-extension://abc/${relative}` } };
    assert.equal(defaultIsInternalTab({ url: 'chrome-extension://abc/mru/popup.html' }, chrome), true);
    assert.equal(defaultIsInternalTab({ url: 'chrome-extension://abc/mru/popup.html?bridge=workspace' }, chrome), true);
    assert.equal(defaultIsInternalTab({ url: 'chrome://extensions' }, chrome), false);
    assert.equal(defaultIsInternalTab({ url: 'https://example.test/', internalTab: true }, chrome), true);
});

test('start is idempotent and stop removes listeners or safely falls back when removeListener is absent', async () => {
    const harness = await createSyncHarness({ ungroupSettleMs: 500 });
    const { liveTabSync, mock } = harness;
    liveTabSync.start();
    liveTabSync.start();
    assert.equal(mock.tabs.onCreated.listenerCount, 1);
    assert.equal(mock.tabs.onUpdated.listenerCount, 1);
    assert.equal(mock.tabs.onMoved.listenerCount, 1);
    assert.equal(mock.tabs.onAttached.listenerCount, 1);
    assert.equal(mock.tabGroups.onUpdated.listenerCount, 1);

    // A mapped live tab with a pending ungroup timer must have the timer cancelled by stop.
    const tab = mock.seedTab({ windowId: 1, url: 'https://timer.test/', title: 'Timer' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'initial live link');
    const logicalId = harness.repository.liveByNativeTabId.get(tab.id);
    mock.emitTabUpdated(tab.id, { groupId: -1 });
    assert.equal(liveTabSync.ungroupTimers.size, 1);
    liveTabSync.stop();
    assert.equal(liveTabSync.ungroupTimers.size, 0);
    assert.equal(mock.tabs.onCreated.listenerCount, 0);
    assert.equal(mock.tabs.onUpdated.listenerCount, 0);
    assert.equal(mock.tabs.onMoved.listenerCount, 0);
    assert.equal(mock.tabs.onAttached.listenerCount, 0);
    assert.equal(mock.tabGroups.onUpdated.listenerCount, 0);
    // Stopped instance ignores retained callbacks even if a mock cannot remove them.
    const retained = [...mock.tabs.onUpdated.ordered];
    mock.tabs.onUpdated.listeners = new Set(retained);
    for (const handler of retained) handler(tab.id, { title: 'Ignored after stop' }, { ...tab });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await harness.repository.getNode(logicalId)).containerId, harness.sessionId);
    assert.equal((await harness.repository.getNode(logicalId)).title, 'Timer');

    // Missing removeListener must not throw.
    const fallbackMock = new MockChrome();
    fallbackMock.tabs.onMoved = new MockEvent({ removable: false });
    fallbackMock.tabs.onRemoved = new MockEvent({ removable: false });
    const fallback = new LiveTabSync({
        chrome: fallbackMock,
        repository: harness.repository,
        getWindowSession: () => harness.sessionId
    });
    fallback.start();
    assert.equal(fallbackMock.tabs.onMoved.listenerCount, 1);
    assert.doesNotThrow(() => fallback.stop());
    // Retained callback is ignored because stop incremented the listener generation.
    const retainedMoved = [...fallbackMock.tabs.onMoved.ordered][0];
    fallbackMock.tabGroups.onUpdated.emit({ id: 100, windowId: 1, title: 'Nope', color: 'red' });
    retainedMoved(tab.id, { windowId: 1 });
    await new Promise(resolve => setTimeout(resolve, 10));
});

// ---------------------------------------------------------------------------
// Event imports, sync overlap, mounts and unmounts
// ---------------------------------------------------------------------------

test('onCreated imports a native tab once while overlapping syncWindowToSession is serialized per tab', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, index: 0, url: 'https://overlap.test/', title: 'Overlap' });
    const gate = mock.blockNextQuery();
    const syncPromise = liveTabSync.syncWindowToSession(1, sessionId);
    await gate.entered;
    // Event arrives while initial sync is waiting on its native query; both operations target the same native tab id.
    mock.emitCreated(tab.id);
    gate.release();
    const result = await syncPromise;
    await waitFor(async () => {
        const nodes = await harness.readNodes();
        const links = await harness.readLiveLinks();
        return nodes.length === 1 && links.length === 1;
    }, 'single logical node and live link');
    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].url, 'https://overlap.test/');
    assert.equal(links.length, 1);
    assert.equal(links[0].nativeTabId, tab.id);
    assert.equal(links[0].logicalId, nodes[0].logicalId);
    assert.equal(result.attached + result.created, 1);
    assert.equal(result.skipped, 0);
    assert.equal(repository.liveByNativeTabId.get(tab.id), nodes[0].logicalId);
});

test('double concurrent focusOrMountLogicalTab mounts one native tab, focuses existing, and does not create a second logical record', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://saved.test/page', title: 'Saved tab' });
    // Let the listener observe onCreated and attach through the shared pending token before tabs.create resolves.
    mock.createHook = async () => { await new Promise(resolve => setTimeout(resolve, 10)); };
    const [first, second] = await Promise.all([
        liveTabSync.focusOrMountLogicalTab(1, saved.logicalId),
        liveTabSync.focusOrMountLogicalTab(1, saved.logicalId)
    ]);
    assert.equal(first.action, 'mounted');
    assert.equal(second.action, 'mounted');
    assert.equal(first.tabId, second.tabId);
    assert.equal(first.logicalId, saved.logicalId);
    mock.createHook = null;
    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    assert.equal(nodes.length, 1, 'mount must reuse the existing logical node');
    assert.equal(nodes[0].logicalId, saved.logicalId);
    assert.equal(links.length, 1);
    assert.equal(links[0].nativeTabId, first.tabId);
    assert.equal(links[0].logicalId, saved.logicalId);
    const nativeTabs = await mock.tabs.query({ windowId: 1 });
    assert.equal(nativeTabs.length, 1);
    assert.equal(nativeTabs[0].id, first.tabId);

    const focused = await liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    assert.equal(focused.action, 'focused');
    assert.equal(focused.tabId, first.tabId);
    assert.equal((await mock.tabs.query({ windowId: 1 })).length, 1);
    assert.equal((await harness.readNodes()).length, 1);
    assert.equal((await harness.readLiveLinks()).length, 1);
    assert.ok(mock.tabUpdates.some(entry => entry.tabId === first.tabId && entry.properties.active === true));
    assert.ok(mock.windowUpdates.some(entry => entry.windowId === 1 && entry.properties.focused === true));
    assert.equal((await repository.getNode(saved.logicalId)).url, 'https://saved.test/page');
});

test('focusOrMountLogicalTab records lastActiveLogical and visit hooks even when tabs.onActivated fires before live-link attach', async () => {
    const visits = [];
    const mruVisits = [];
    let harnessRef = null;
    const harness = await createSyncHarness({
        onTabVisited: async (logicalId, windowId) => {
            const session = await harnessRef.repository.getSession(harnessRef.sessionId);
            visits.push({ logicalId, windowId, activeAtCallback: session?.lastActiveLogicalId ?? null });
        },
        mru: {
            observeLogicalVisit: (logicalId, windowId) => mruVisits.push({ logicalId, windowId })
        }
    });
    harnessRef = harness;
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://active-mount.test/page', title: 'Active mount' });
    // MockChrome emits tabs.onActivated synchronously inside tabs.create before onCreated/attach completes,
    // reproducing the real ordering where the activation listener cannot see a live link yet.
    const mounted = await liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    assert.equal(mounted.action, 'mounted');
    assert.equal((await repository.getSession(sessionId)).lastActiveLogicalId, saved.logicalId,
        'mount path must persist active logical directly instead of depending on the raced activation event');
    assert.deepEqual(visits, [{ logicalId: saved.logicalId, windowId: 1, activeAtCallback: saved.logicalId }]);
    assert.deepEqual(mruVisits, [{ logicalId: saved.logicalId, windowId: 1 }]);
    assert.ok(mock.tabUpdates.length === 0, 'mount does not need a second tabs.update to establish active state');
});

test('focusOrMountLogicalTab mountInWindow ignores live links in other windows, while default still focuses them across windows', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://mount-in-window.test/page', title: 'Mount In Window' });
    mock.addWindow(2);
    harness.windowSessions.set(2, harness.sessionId);
    const oldTab = mock.seedTab({ windowId: 1, id: 701, url: saved.url, title: saved.title, active: false });
    await harness.attachNative(oldTab, saved.logicalId);
    assert.equal(repository.liveByNativeTabId.get(oldTab.id), saved.logicalId);

    // Default behavior is unchanged: an existing live attachment is focused even when it lives in another window,
    // so no duplicate native tab is created for the same logical record.
    const defaultFocus = await liveTabSync.focusOrMountLogicalTab(2, saved.logicalId);
    assert.equal(defaultFocus.action, 'focused');
    assert.equal(defaultFocus.tabId, oldTab.id);
    assert.equal(defaultFocus.windowId, 1);
    assert.equal(defaultFocus.logicalId, saved.logicalId);
    assert.equal((await mock.tabs.query({ windowId: 2 })).length, 0, 'default focus must not mount while the old-window tab exists');
    assert.equal((await harness.readLiveLinks()).length, 1);

    // Reset observations so the mountInWindow assertions prove no old-window focus was performed.
    mock.setTabSilently(oldTab.id, { active: false });
    mock.tabUpdates.length = 0;
    mock.windowUpdates.length = 0;
    const mounted = await liveTabSync.focusOrMountLogicalTab(2, saved.logicalId, { mountInWindow: true });
    assert.equal(mounted.action, 'mounted');
    assert.equal(mounted.logicalId, saved.logicalId);
    assert.equal(mounted.windowId, 2);
    assert.notEqual(mounted.tabId, oldTab.id);
    assert.equal(mock.tabUpdates.some(entry => entry.tabId === oldTab.id), false, 'mountInWindow must not focus the old-window tab');
    assert.equal(mock.windowUpdates.some(entry => entry.windowId === 1), false, 'mountInWindow must not focus the old window');
    const targetTabs = await mock.tabs.query({ windowId: 2 });
    assert.equal(targetTabs.length, 1);
    assert.equal(targetTabs[0].id, mounted.tabId);
    assert.equal(targetTabs[0].url, saved.url);
    const linksAfterMount = await harness.readLiveLinks();
    assert.equal(linksAfterMount.length, 2, 'the old-window link stays attached until its window closes');
    const oldLink = linksAfterMount.find(link => link.nativeTabId === oldTab.id);
    const newLink = linksAfterMount.find(link => link.nativeTabId === mounted.tabId);
    assert.ok(oldLink && newLink);
    assert.equal(oldLink.logicalId, saved.logicalId);
    assert.equal(oldLink.windowId, 1);
    assert.equal(newLink.logicalId, saved.logicalId);
    assert.equal(newLink.windowId, 2);
    assert.equal(repository.liveByNativeTabId.get(oldTab.id), saved.logicalId);
    assert.equal(repository.liveByNativeTabId.get(mounted.tabId), saved.logicalId);
    assert.equal(mock.tabsById.has(oldTab.id), true, 'old-window native tab must remain untouched');
    assert.equal(mock.tabsById.get(oldTab.id).active, false);

    // When the logical tab is already attached inside the target window, mountInWindow focuses that tab and does not duplicate it.
    mock.tabUpdates.length = 0;
    const focusedInTarget = await liveTabSync.focusOrMountLogicalTab(2, saved.logicalId, { mountInWindow: true });
    assert.equal(focusedInTarget.action, 'focused');
    assert.equal(focusedInTarget.tabId, mounted.tabId);
    assert.equal(focusedInTarget.windowId, 2);
    assert.equal(focusedInTarget.logicalId, saved.logicalId);
    assert.equal((await mock.tabs.query({ windowId: 2 })).length, 1, 'target-window attachment must be reused without duplicate');
    assert.equal((await harness.readLiveLinks()).length, 2);
    assert.equal((await harness.readNodes()).length, 1);
    assert.ok(mock.tabUpdates.some(entry => entry.tabId === mounted.tabId && entry.properties.active === true));
});

test('focusOrMountLogicalTab mountInWindow still detaches stale links before mounting in the target window', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://stale-mount.test/page', title: 'Stale Mount' });
    mock.addWindow(2);
    harness.windowSessions.set(2, harness.sessionId);
    const staleAttach = await repository.attachLive({
        nativeTabId: 999,
        windowId: 1,
        nativeGroupId: -1,
        lastKnownIndex: 0,
        lastKnownUrl: saved.url,
        lastKnownTitle: saved.title
    }, saved.logicalId);
    await staleAttach.materialized;
    const oldTab = mock.seedTab({ windowId: 1, id: 650, url: saved.url, title: saved.title });
    await harness.attachNative(oldTab, saved.logicalId);
    assert.equal(repository.liveByNativeTabId.has(999), true);

    const result = await liveTabSync.focusOrMountLogicalTab(2, saved.logicalId, { mountInWindow: true });
    assert.equal(result.action, 'mounted');
    assert.equal(result.windowId, 2);
    assert.equal(result.logicalId, saved.logicalId);
    const links = await harness.readLiveLinks();
    assert.equal(links.some(link => link.nativeTabId === 999), false, 'confirmed-absent stale link must still be detached');
    assert.equal(repository.liveByNativeTabId.has(999), false);
    assert.equal(links.some(link => link.nativeTabId === oldTab.id && link.windowId === 1), true, 'live other-window link stays untouched');
    assert.equal(links.some(link => link.nativeTabId === result.tabId && link.windowId === 2), true, 'new target-window link is attached');
    assert.equal((await repository.getNode(saved.logicalId)).url, saved.url, 'logical node is reused instead of recreated');
});

test('unmountLogicalIds awaits journal durable before tabs.remove, keeps the logical node, and detaches live link after close', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://initial.test/', title: 'Initial' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'imported live tab');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    assert.ok(logicalId);

    // Mutate native facts without an onUpdated event so only the unmount pre-close re-read captures the final metadata.
    mock.setTabSilently(tab.id, { url: 'https://final.test/page', title: 'Final title' });

    const order = [];
    // Merged LogicalRepository supports strict commitLiveMetadataCheckpoint, which LiveTabSync prefers over
    // updateTabMetadata. Chain a marker onto the REAL checkpoint receipt's durable promise so this test still
    // verifies journal durability strictly before native close (not a fallback-only code path).
    const originalCheckpoint = repository.commitLiveMetadataCheckpoint.bind(repository);
    repository.commitLiveMetadataCheckpoint = async (links, patch) => {
        const receipt = await originalCheckpoint(links, patch);
        const durable = receipt.durable.then(() => { order.push('metadata-durable'); });
        return { ...receipt, durable };
    };
    const originalRemove = mock.tabs.remove;
    mock.tabs.remove = async ids => {
        order.push('tabs.remove');
        return originalRemove.call(mock.tabs, ids);
    };

    const result = await liveTabSync.unmountLogicalIds([logicalId]);
    assert.deepEqual(result, { unmountedIds: [logicalId], failedIds: [] });
    assert.ok(order.includes('metadata-durable'));
    assert.ok(order.includes('tabs.remove'));
    assert.ok(order.indexOf('metadata-durable') < order.indexOf('tabs.remove'), `expected journal durable before remove, got ${order.join(' -> ')}`);
    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    assert.equal(nodes.length, 1, 'logical node must remain after unmount');
    assert.equal(nodes[0].logicalId, logicalId);
    assert.equal(nodes[0].url, 'https://final.test/page');
    assert.equal(nodes[0].title, 'Final title');
    assert.equal((await repository.getNode(logicalId)).url, 'https://final.test/page');
    assert.equal(links.length, 0, 'live link must be detached after confirmed native close');
    assert.equal((await mock.tabs.query({ windowId: 1 })).length, 0);
});

test('unmountLogicalIds batches multiple logical tabs into one durable checkpoint and one native remove call', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tabs = [
        mock.seedTab({ windowId: 1, index: 0, url: 'https://batch-one.test/', title: 'One' }),
        mock.seedTab({ windowId: 1, index: 1, url: 'https://batch-two.test/', title: 'Two' }),
        mock.seedTab({ windowId: 1, index: 2, url: 'https://batch-three.test/', title: 'Three' })
    ];
    for (const tab of tabs) mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 3, 'three live tabs before batched unmount');
    const logicalIds = tabs.map(tab => repository.liveByNativeTabId.get(tab.id));
    assert.ok(logicalIds.every(Boolean));
    const order = [];
    let bulkCalls = 0;
    let singleCalls = 0;
    const originalSingle = repository.commitLiveMetadataCheckpoint.bind(repository);
    repository.commitLiveMetadataCheckpoint = async (...args) => {
        singleCalls += 1;
        return originalSingle(...args);
    };
    const originalBulk = typeof repository.commitLiveMetadataCheckpoints === 'function'
        ? repository.commitLiveMetadataCheckpoints.bind(repository)
        : null;
    if (originalBulk) {
        repository.commitLiveMetadataCheckpoints = async checkpoints => {
            bulkCalls += 1;
            order.push('batch-checkpoint-start');
            const receipt = await originalBulk(checkpoints);
            const durable = receipt.durable.then(() => { order.push('batch-checkpoint-durable'); });
            return { ...receipt, durable };
        };
    }
    const removeCalls = [];
    const originalRemove = mock.tabs.remove;
    mock.tabs.remove = async ids => {
        const idList = Array.isArray(ids) ? ids : [ids];
        removeCalls.push([...idList]);
        order.push('tabs.remove');
        return originalRemove.call(mock.tabs, ids);
    };
    const result = await liveTabSync.unmountLogicalIds(logicalIds);
    assert.equal(bulkCalls, 1, 'bulk checkpoint writer must be used once for all logical tabs');
    assert.equal(singleCalls, 0, 'per-tab checkpoints must not serialize the switch');
    assert.equal(removeCalls.length, 1, 'all source native tabs must close in one chrome.tabs.remove call');
    assert.deepEqual([...removeCalls[0]].sort((a, b) => a - b), tabs.map(tab => tab.id).sort((a, b) => a - b));
    assert.ok(order.indexOf('batch-checkpoint-durable') >= 0);
    assert.ok(order.indexOf('batch-checkpoint-durable') < order.indexOf('tabs.remove'), `expected durable checkpoint before remove, got ${order.join(' -> ')}`);
    assert.deepEqual([...result.unmountedIds].sort(), [...logicalIds].sort());
    assert.deepEqual(result.failedIds, []);
    assert.equal((await harness.readLiveLinks()).length, 0);
    assert.equal((await harness.readNodes()).length, 3, 'logical records remain after batched unmount');
});

// ---------------------------------------------------------------------------
// Review finding I3: strict unmount checkpoint, unmountPending, startup clearing
// ---------------------------------------------------------------------------

test('unmount uses commitLiveMetadataCheckpoint strict durable with unmountPending before closing native tabs', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://strict-initial.test/', title: 'Strict initial' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before strict unmount');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    mock.setTabSilently(tab.id, { url: 'https://strict-final.test/page', title: 'Strict final' });

    const order = [];
    const checkpointCalls = [];
    let releaseMaterialized;
    const materializedGate = new Promise(resolve => { releaseMaterialized = resolve; });
    repository.commitLiveMetadataCheckpoint = async (links, metadata) => {
        checkpointCalls.push({ links, metadata });
        order.push('checkpoint-called');
        const nodeReceipt = await repository.updateTabMetadata(logicalId, metadata);
        // Simulate the repository helper marking liveLinks unmountPending:true in the same strict write set.
        const rows = await repository.store.readAll('liveLinks');
        const marked = rows.map(row => row.nativeTabId === tab.id ? { ...row, unmountPending: true } : row);
        const flagReceipt = await repository.replaceLiveLinks(marked);
        await flagReceipt.materialized;
        return {
            seq: nodeReceipt.seq,
            value: undefined,
            durable: Promise.all([nodeReceipt.durable, flagReceipt.durable]).then(() => { order.push('checkpoint-durable'); }),
            materialized: materializedGate
        };
    };
    const originalRemove = mock.tabs.remove;
    mock.tabs.remove = async ids => {
        order.push('tabs.remove');
        const rows = await repository.store.readAll('liveLinks');
        const row = rows.find(entry => entry.nativeTabId === tab.id);
        assert.equal(row?.unmountPending, true, 'unmountPending:true checkpoint must be committed on liveLinks before tabs.remove');
        releaseMaterialized();
        return originalRemove.call(mock.tabs, ids);
    };
    const result = await Promise.race([
        liveTabSync.unmountLogicalIds([logicalId]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('unmount awaited materialized instead of durable')), 1000))
    ]);
    assert.deepEqual(result, { unmountedIds: [logicalId], failedIds: [] });
    assert.equal(checkpointCalls.length, 1);
    assert.deepEqual(checkpointCalls[0].links, [{ nativeTabId: tab.id, logicalId }]);
    assert.deepEqual(checkpointCalls[0].metadata, { url: 'https://strict-final.test/page', title: 'Strict final' });
    assert.ok(order.includes('checkpoint-durable'));
    assert.ok(order.indexOf('checkpoint-called') < order.indexOf('checkpoint-durable'));
    assert.ok(order.indexOf('checkpoint-durable') < order.indexOf('tabs.remove'), `expected durable before remove, got ${order.join(' -> ')}`);
    const nodes = await harness.readNodes();
    assert.equal(nodes[0].url, 'https://strict-final.test/page');
    assert.equal(nodes[0].title, 'Strict final');
    await waitFor(async () => (await harness.readLiveLinks()).length === 0, 'link detached after strict strict unmount');
});

test('unmount passes strict unmountPending options when repository supports strict unmount checkpoints', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://flag-initial.test/', title: 'Flag initial' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before flagged checkpoint');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    mock.setTabSilently(tab.id, { url: 'https://flag-final.test/page', title: 'Flag final' });
    // Shadow prototype methods/capability flags on this harness instance only: LogicalRepository implements the
    // newer commitLiveMetadataCheckpoint on its prototype (preferred by LiveTabSync) and exposes
    // supportsStrictUnmountCheckpoint as a getter-only property, so exercise the boolean-flag branch explicitly.
    repository.commitLiveMetadataCheckpoint = undefined;
    Object.defineProperty(repository, 'supportsStrictUnmountCheckpoint', { value: true, configurable: true, writable: true });
    const calls = [];
    let releaseMaterialized;
    const materializedGate = new Promise(resolve => { releaseMaterialized = resolve; });
    const originalUpdate = repository.updateTabMetadata.bind(repository);
    repository.updateTabMetadata = async (targetLogicalId, patch, options) => {
        calls.push({ targetLogicalId, patch, options });
        const receipt = await originalUpdate(targetLogicalId, patch);
        return { ...receipt, materialized: materializedGate };
    };
    const originalRemove = mock.tabs.remove;
    mock.tabs.remove = async ids => {
        releaseMaterialized();
        return originalRemove.call(mock.tabs, ids);
    };
    const result = await Promise.race([
        liveTabSync.unmountLogicalIds([logicalId]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('unmount awaited materialized instead of durable')), 1000))
    ]);
    assert.deepEqual(result, { unmountedIds: [logicalId], failedIds: [] });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, { strict: true, unmountPending: true });
    assert.deepEqual(calls[0].patch, { url: 'https://flag-final.test/page', title: 'Flag final' });
    await waitFor(async () => (await harness.readLiveLinks()).length === 0, 'link detached after strict flagged unmount');
});

test('unmount fallback awaits updateTabMetadata durable without waiting for materialized', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://fallback-initial.test/', title: 'Fallback initial' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before fallback unmount');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    mock.setTabSilently(tab.id, { url: 'https://fallback-final.test/page', title: 'Fallback final' });
    // Force the plain two-argument updateTabMetadata fallback branch on this instance by shadowing the prototype's
    // commitLiveMetadataCheckpoint method and getter-only supportsStrictUnmountCheckpoint capability flag.
    repository.commitLiveMetadataCheckpoint = undefined;
    Object.defineProperty(repository, 'supportsStrictUnmountCheckpoint', { value: false, configurable: true, writable: true });
    const calls = [];
    let releaseMaterialized;
    const materializedGate = new Promise(resolve => { releaseMaterialized = resolve; });
    const originalUpdate = repository.updateTabMetadata.bind(repository);
    repository.updateTabMetadata = async (...args) => {
        calls.push(args);
        const receipt = await originalUpdate(...args);
        return { ...receipt, materialized: materializedGate };
    };
    const originalRemove = mock.tabs.remove;
    mock.tabs.remove = async ids => {
        releaseMaterialized();
        return originalRemove.call(mock.tabs, ids);
    };
    const result = await Promise.race([
        liveTabSync.unmountLogicalIds([logicalId]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('fallback unmount awaited materialized instead of durable')), 1000))
    ]);
    assert.deepEqual(result, { unmountedIds: [logicalId], failedIds: [] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 2, 'fallback without strict support calls updateTabMetadata with the plain two-argument contract');
    await waitFor(async () => (await harness.readLiveLinks()).length === 0, 'link detached after fallback unmount');
});

test('startup reconciliation clears unmountPending for surviving native tabs using clearUnmountPending then per-row attachLive fallback', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://startup-clear.test/', title: 'Startup clear' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before startup reconciliation');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    const markPending = async () => {
        const rows = await repository.store.readAll('liveLinks');
        const marked = rows.map(row => row.nativeTabId === tab.id ? { ...row, unmountPending: true } : row);
        const receipt = await repository.replaceLiveLinks(marked);
        await receipt.materialized;
        const stored = await harness.readLiveLinks();
        assert.equal(stored.find(row => row.nativeTabId === tab.id).unmountPending, true);
    };
    await markPending();
    const clearCalls = [];
    repository.clearUnmountPending = async nativeTabIds => {
        clearCalls.push([...nativeTabIds]);
        const rows = await repository.store.readAll('liveLinks');
        const target = new Set(nativeTabIds);
        const updated = rows.map(row => target.has(row.nativeTabId) ? { ...row, unmountPending: false } : row);
        return repository.replaceLiveLinks(updated);
    };
    const firstResult = await liveTabSync.syncWindowToSession(1, sessionId);
    assert.deepEqual(clearCalls, [[tab.id]]);
    assert.equal(firstResult.attached, 1);
    assert.equal(firstResult.created, 0);
    let links = await harness.readLiveLinks();
    assert.equal(links.length, 1);
    assert.equal(links[0].nativeTabId, tab.id);
    assert.equal(links[0].logicalId, logicalId);
    assert.equal(links[0].unmountPending, false);
    assert.equal((await harness.readNodes()).length, 1);

    // Fallback path when clearUnmountPending is not implemented yet: per-row attachLive clears only the flag
    // without rewriting the whole liveLinks table.
    await markPending();
    // Shadow the prototype method with an own undefined value: `delete repository.clearUnmountPending` would only
    // remove an own property and leave LogicalRepository.prototype.clearUnmountPending visible.
    repository.clearUnmountPending = undefined;
    const previousLink = (await harness.readLiveLinks()).find(row => row.nativeTabId === tab.id);
    const secondResult = await liveTabSync.syncWindowToSession(1, sessionId);
    assert.equal(secondResult.attached, 1);
    links = await harness.readLiveLinks();
    const cleared = links.find(row => row.nativeTabId === tab.id);
    assert.equal(cleared.unmountPending, false);
    assert.equal(cleared.logicalId, previousLink.logicalId);
    assert.equal(cleared.windowId, previousLink.windowId);
    assert.equal(cleared.lastKnownUrl, previousLink.lastKnownUrl);
    assert.equal(cleared.lastKnownTitle, previousLink.lastKnownTitle);
});

// ---------------------------------------------------------------------------
// Review finding I4: public isInternalTab includes protected IDs
// ---------------------------------------------------------------------------

test('public isInternalTab delegates to protected ID tracking and configured predicate', async () => {
    const harness = await createSyncHarness();
    const { liveTabSync } = harness;
    assert.equal(liveTabSync.isInternalTab({ id: 777, url: 'about:blank' }), false);
    liveTabSync.addProtectedTabId(777);
    assert.equal(liveTabSync.isInternalTab({ id: 777, url: 'about:blank' }), true);
    liveTabSync.removeProtectedTabId(777);
    assert.equal(liveTabSync.isInternalTab({ id: 777, url: 'about:blank' }), false);
    assert.equal(liveTabSync.isInternalTab({ id: 778, url: 'chrome-extension://test-extension/mru/popup.html' }), true);
    const custom = await createSyncHarness({ isInternalTab: tab => tab?.url === 'https://custom-internal.example/' });
    assert.equal(custom.liveTabSync.isInternalTab({ id: 5, url: 'https://custom-internal.example/' }), true);
    assert.equal(custom.liveTabSync.isInternalTab({ id: 5, url: 'https://normal.example/' }), false);
});

test('user native close detaches live link but keeps the logical node', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://closing.test/', title: 'Closing' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'imported tab before close');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    mock.closeTabExternally(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 0, 'live link detached on removed');
    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].logicalId, logicalId);
    assert.equal(nodes[0].url, 'https://closing.test/');
    assert.equal(links.length, 0);
    assert.equal(repository.liveByNativeTabId.has(tab.id), false);
    assert.equal((await repository.getNode(logicalId)).containerId, harness.sessionId);
});

// ---------------------------------------------------------------------------
// Ownership feedback suppression, external group changes, stale snapshots
// ---------------------------------------------------------------------------

test('ownership suppresses programmatic group/move feedback while external group changes apply once and stale snapshots are ignored', async () => {
    const harness = await createSyncHarness({ ungroupSettleMs: 0 });
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();

    const tabA = mock.seedTab({ windowId: 1, index: 0, url: 'https://a.test/', title: 'A' });
    const tabB = mock.seedTab({ windowId: 1, index: 1, url: 'https://b.test/', title: 'B' });
    mock.emitCreated(tabA.id);
    mock.emitCreated(tabB.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 2, 'two imported tabs');
    await waitFor(async () => (await harness.pageItems(sessionId)).length === 2, 'two logical root items');
    const logicalA = repository.liveByNativeTabId.get(tabA.id);
    const logicalB = repository.liveByNativeTabId.get(tabB.id);

    const moveCalls = [];
    const originalMoveNodes = repository.moveNodes.bind(repository);
    repository.moveNodes = async (ids, targetContainerId, position) => {
        moveCalls.push({ ids: [...ids], targetContainerId, position });
        return originalMoveNodes(ids, targetContainerId, position);
    };

    // External genuine group change: one logical group node is created and A moves into its container exactly once.
    const nativeGroupId = await mock.tabs.group({ tabIds: [tabA.id] });
    await waitFor(async () => {
        const nodeA = await repository.getNode(logicalA);
        return nodeA && nodeA.containerId !== sessionId;
    }, 'external group membership applied');
    const nodeAAfterGroup = await repository.getNode(logicalA);
    const logicalGroupId = nodeAAfterGroup.containerId;
    const groupNode = await repository.getNode(logicalGroupId);
    assert.equal(groupNode.kind, 'group');
    assert.equal(moveCalls.filter(call => call.ids.includes(logicalA)).length, 1);
    let groupLinks = await repository.getNativeGroupLinks(1);
    assert.ok(groupLinks.some(link => link.nativeGroupId === nativeGroupId && link.logicalGroupId === logicalGroupId && link.sessionId === sessionId));

    // tabGroups.onUpdated refreshes logical group metadata without bookmarks.
    await mock.tabGroups.update(nativeGroupId, { title: 'Work', color: 'blue' });
    await waitFor(async () => {
        const node = await repository.getNode(logicalGroupId);
        return node && node.name === 'Work' && node.color === 'blue';
    }, 'group metadata refreshed from tabGroups.onUpdated');

    // Programmatic operation holds ownership and produces temporary -1 ungroup plus onMoved feedback.
    const rootBefore = (await harness.pageItems(sessionId)).map(item => item.logicalId);
    const moveCountBefore = moveCalls.length;
    const nativeGroupBeforeOwnedFeedback = mock.tabsById.get(tabA.id).groupId;
    liveTabSync.ownership.add(tabA.id);
    let ownedSnapshot = null;
    try {
        // Mutate the actual mock native tab groupId to -1 while owned so a handler that skipped the synchronous
        // receipt-time ownership check would see a genuine ungroup after ownership is released below.
        mock.setTabSilently(tabA.id, { groupId: -1 });
        ownedSnapshot = await mock.tabs.get(tabA.id);
        mock.emitTabUpdated(tabA.id, { groupId: -1 }, { ...ownedSnapshot, groupId: -1 });
        // Programmatic native move emits onMoved while ownership is held; feedback must cause zero logical moves.
        await mock.tabs.move(tabA.id, { windowId: 1, index: 1 });
    } finally {
        liveTabSync.ownership.delete(tabA.id);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
    mock.setTabSilently(tabA.id, { groupId: nativeGroupBeforeOwnedFeedback });
    assert.equal((await repository.getNode(logicalA)).containerId, logicalGroupId, 'feedback must not ungroup logical tab');
    assert.equal(moveCalls.length, moveCountBefore, 'owned group/move feedback must cause zero repository.moveNodes calls');
    assert.deepEqual((await harness.pageItems(sessionId)).map(item => item.logicalId), rootBefore);

    // Stale snapshot: payload says group 4242 but current native tab is still ungrouped.
    mock.emitTabUpdated(tabB.id, { groupId: 4242 }, { ...(await mock.tabs.get(tabB.id)), groupId: -1 });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal((await repository.getNode(logicalB)).containerId, sessionId, 'stale snapshot must be ignored');
    assert.equal(moveCalls.length, moveCountBefore);
    assert.equal((await harness.readNodes()).length, 3, 'no logical group node created for stale snapshot');

    // External genuine ungroup moves A back to the root session container once.
    const moveCountBeforeUngroup = moveCalls.length;
    await mock.tabs.ungroup([tabA.id]);
    await waitFor(async () => (await repository.getNode(logicalA)).containerId === sessionId, 'external ungroup applied');
    await waitFor(async () => {
        groupLinks = await repository.getNativeGroupLinks(1);
        return !groupLinks.some(link => link.nativeGroupId === nativeGroupId);
    }, 'native group link removed with native group removal');
    assert.equal(moveCalls.length, moveCountBeforeUngroup + 1, 'external ungroup must move logical tab once');
});

// ---------------------------------------------------------------------------
// Placement integration through onCreated with saved-only neighbors
// ---------------------------------------------------------------------------

test('onCreated left-live-anchor preserves saved-only suffix after the live anchor', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    const savedA = await harness.createLogicalTab({ url: 'https://a.test/', title: 'A' });
    const savedS = await harness.createLogicalTab({ url: 'https://s.test/', title: 'S', anchorLogicalId: savedA.logicalId, relation: 'after' });
    const nativeA = mock.seedTab({ windowId: 1, index: 0, url: 'https://a.test/', title: 'A' });
    await harness.attachNative(nativeA, savedA.logicalId);
    liveTabSync.start();
    const createdTab = await mock.tabs.create({ windowId: 1, url: 'https://x.test/', active: true });
    await waitFor(async () => (await harness.readLiveLinks()).length === 2, 'X imported beside live A');
    const order = (await harness.pageItems(sessionId)).map(item => item.url);
    assert.deepEqual(order, ['https://a.test/', 'https://x.test/', 'https://s.test/']);
    const xLogicalId = repository.liveByNativeTabId.get(createdTab.id);
    assert.ok(xLogicalId && xLogicalId !== savedA.logicalId && xLogicalId !== savedS.logicalId);
});

test('onCreated right-before fallback preserves a saved-only prefix', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    const savedS = await harness.createLogicalTab({ url: 'https://s.test/', title: 'S' });
    const savedA = await harness.createLogicalTab({ url: 'https://a.test/', title: 'A', anchorLogicalId: savedS.logicalId, relation: 'after' });
    const savedB = await harness.createLogicalTab({ url: 'https://b.test/', title: 'B', anchorLogicalId: savedA.logicalId, relation: 'after' });
    const nativeA = mock.seedTab({ windowId: 1, index: 1, url: 'https://a.test/', title: 'A' });
    await harness.attachNative(nativeA, savedA.logicalId);
    liveTabSync.start();
    const createdTab = await mock.tabs.create({ windowId: 1, index: 0, url: 'https://x.test/', active: true });
    await waitFor(async () => (await harness.readLiveLinks()).length === 2, 'X imported before live A');
    const order = (await harness.pageItems(sessionId)).map(item => item.url);
    assert.deepEqual(order, ['https://s.test/', 'https://x.test/', 'https://a.test/', 'https://b.test/']);
    assert.ok(repository.liveByNativeTabId.get(createdTab.id));
    assert.ok(savedS.logicalId && savedB.logicalId);
});

test('onCreated ungrouped tab after a grouped live member anchors at the group boundary in root', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    const groupReceipt = await repository.createGroup({ sessionId, containerId: sessionId, name: 'G', color: 'blue' });
    await groupReceipt.materialized;
    const logicalGroup = groupReceipt.value;
    const member = await harness.createLogicalTab({ containerId: logicalGroup.logicalId, url: 'https://member.test/', title: 'Member' });
    const later = await harness.createLogicalTab({ url: 'https://later.test/', title: 'Later', anchorLogicalId: logicalGroup.logicalId, relation: 'after' });
    const nativeGroupId = 77;
    mock.seedGroup({ id: nativeGroupId, windowId: 1, title: 'Native G', color: 'blue' });
    const nativeMember = mock.seedTab({ windowId: 1, index: 0, url: 'https://member.test/', title: 'Member', groupId: nativeGroupId });
    await harness.attachNative(nativeMember, member.logicalId);
    const linkReceipt = await repository.upsertNativeGroupLink({
        windowId: 1,
        nativeGroupId,
        sessionId,
        logicalGroupId: logicalGroup.logicalId,
        updatedAt: 1234
    });
    await linkReceipt.materialized;

    liveTabSync.start();
    const createdTab = await mock.tabs.create({ windowId: 1, url: 'https://x.test/', active: true });
    await waitFor(async () => (await harness.readLiveLinks()).length === 2, 'ungrouped X imported after group');
    const rootItems = await harness.pageItems(sessionId);
    assert.deepEqual(rootItems.map(item => item.kind === 'group' ? item.name : item.url), ['G', 'https://x.test/', 'https://later.test/']);
    const xLogicalId = repository.liveByNativeTabId.get(createdTab.id);
    const xNode = await repository.getNode(xLogicalId);
    assert.equal(xNode.containerId, sessionId, 'new ungrouped tab must not enter the native/logical group');
    const groupChildren = await harness.pageItems(logicalGroup.logicalId);
    assert.deepEqual(groupChildren.map(item => item.url), ['https://member.test/']);
    assert.ok(later.logicalId);
});

// ---------------------------------------------------------------------------
// Restart reconciliation, internal filtering and metadata updates
// ---------------------------------------------------------------------------

test('protected bridge tab IDs and excludeNativeTabIds skip import/unmount and allow explicit handling after unprotect', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();

    // One ordinary tab and one simulated temporary bridge tab whose ID is protected and excluded from sync.
    const ordinaryTab = mock.seedTab({ windowId: 1, index: 0, url: 'https://ordinary.test/', title: 'Ordinary' });
    const bridgeTab = mock.seedTab({ windowId: 1, index: 1, url: 'https://bridge-target.test/', title: 'Bridge' });
    liveTabSync.addProtectedTabId(bridgeTab.id);
    assert.equal(liveTabSync.isProtectedTabId(bridgeTab.id), true);
    assert.equal(liveTabSync.isProtectedTabId(ordinaryTab.id), false);

    // excludeNativeTabIds accepts a Set (and takes precedence over other inclusion rules).
    const syncResult = await liveTabSync.syncWindowToSession(1, sessionId, { excludeNativeTabIds: new Set([bridgeTab.id]), includeBridge: true });
    assert.deepEqual(syncResult, { attached: 0, created: 1, skipped: 1 });
    let nodes = await harness.readNodes();
    let links = await harness.readLiveLinks();
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].url, 'https://ordinary.test/');
    assert.equal(links.length, 1);
    assert.equal(links[0].nativeTabId, ordinaryTab.id);
    assert.equal(links.some(link => link.nativeTabId === bridgeTab.id), false);
    assert.equal(nodes.some(node => node.url === 'https://bridge-target.test/'), false);
    assert.ok(await mock.tabs.get(bridgeTab.id), 'protected bridge tab must remain open');

    // Event-driven import also ignores the protected bridge tab completely.
    mock.emitCreated(bridgeTab.id);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal((await harness.readNodes()).length, 1);
    assert.equal((await harness.readLiveLinks()).length, 1);
    assert.equal(repository.liveByNativeTabId.has(bridgeTab.id), false);

    // Removing protection later allows explicit handling (creation of a logical node and live link).
    assert.equal(liveTabSync.removeProtectedTabId(bridgeTab.id), true);
    assert.equal(liveTabSync.isProtectedTabId(bridgeTab.id), false);
    mock.emitCreated(bridgeTab.id);
    await waitFor(async () => {
        const currentLinks = await harness.readLiveLinks();
        return currentLinks.some(link => link.nativeTabId === bridgeTab.id);
    }, 'unprotected bridge tab imported explicitly');
    const bridgeLogicalId = repository.liveByNativeTabId.get(bridgeTab.id);
    assert.ok(bridgeLogicalId);
    assert.equal((await harness.readLiveLinks()).length, 2);

    // Protecting a mapped native ID suppresses unmount without reporting it closed or failed and never closes the tab.
    liveTabSync.addProtectedTabId(bridgeTab.id);
    const protectedUnmount = await liveTabSync.unmountLogicalIds([bridgeLogicalId]);
    assert.deepEqual(protectedUnmount, { unmountedIds: [], failedIds: [] });
    assert.ok(await mock.tabs.get(bridgeTab.id), 'protected native tab must never be closed by unmountLogicalIds');
    assert.ok((await harness.readLiveLinks()).some(link => link.nativeTabId === bridgeTab.id), 'protected live link must remain attached');
    assert.ok((await harness.readNodes()).some(node => node.logicalId === bridgeLogicalId), 'logical node must remain');

    // Removing protection allows explicit unmount to close and detach it while keeping the logical node.
    assert.equal(liveTabSync.removeProtectedTabId(bridgeTab.id), true);
    const unprotectedUnmount = await liveTabSync.unmountLogicalIds([bridgeLogicalId]);
    assert.deepEqual(unprotectedUnmount, { unmountedIds: [bridgeLogicalId], failedIds: [] });
    let bridgeGone = false;
    try { await mock.tabs.get(bridgeTab.id); } catch { bridgeGone = true; }
    assert.equal(bridgeGone, true);
    assert.ok((await harness.readNodes()).some(node => node.logicalId === bridgeLogicalId));
    assert.equal((await harness.readLiveLinks()).some(link => link.nativeTabId === bridgeTab.id), false);
    // The ordinary tab/live link remains untouched throughout.
    assert.ok((await harness.readLiveLinks()).some(link => link.nativeTabId === ordinaryTab.id));
    assert.equal(repository.liveByNativeTabId.get(ordinaryTab.id), links[0].logicalId);
});

test('syncWindowToSession reconciles changed native tab ids one-to-one by URL and native order over the session live set', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    const first = await harness.createLogicalTab({ url: 'https://same.test/', title: 'First' });
    const second = await harness.createLogicalTab({ url: 'https://same.test/', title: 'Second' });
    // Persisted pre-restart live links with old native ids and matching lastKnown metadata.
    for (const [oldNativeId, logicalId, index] of [[100, first.logicalId, 0], [101, second.logicalId, 1]]) {
        const receipt = await repository.attachLive({
            nativeTabId: oldNativeId,
            windowId: 1,
            groupId: -1,
            index,
            url: 'https://same.test/',
            title: 'First',
            lastKnownUrl: 'https://same.test/',
            lastKnownTitle: 'First',
            lastKnownIndex: index
        }, logicalId);
        await receipt.materialized;
    }
    // Browser restart yields new native ids and fresh native tabs with the same URLs/titles in order.
    const newFirstTab = mock.seedTab({ windowId: 1, index: 0, url: 'https://same.test/', title: 'First' });
    const newSecondTab = mock.seedTab({ windowId: 1, index: 1, url: 'https://same.test/', title: 'Second' });
    assert.ok(newFirstTab.id !== 100 && newSecondTab.id !== 101);
    const result = await liveTabSync.syncWindowToSession(1, sessionId);
    assert.deepEqual(result, { attached: 2, created: 0, skipped: 0 });
    assert.equal(repository.liveByNativeTabId.get(newFirstTab.id), first.logicalId);
    assert.equal(repository.liveByNativeTabId.get(newSecondTab.id), second.logicalId);
    const links = await harness.readLiveLinks();
    assert.equal(links.length, 2, 'old native ids must be detached when replaced by matched new ids');
    assert.deepEqual(links.map(link => link.nativeTabId).sort((a, b) => a - b), [newFirstTab.id, newSecondTab.id].sort((a, b) => a - b));
    assert.equal((await harness.readNodes()).length, 2, 'restart reconciliation must not duplicate logical nodes');
});

test('syncWindowToSession skips internal/mru tabs, imports normal tabs sequentially, and supports includeBridge', async () => {
    const harness = await createSyncHarness({ isInternalTab: tab => Boolean(tab?.internalTab) || /^chrome-extension:\/\/[^/]+\/mru\//.test(tab?.url ?? '') });
    const { mock, liveTabSync, sessionId } = harness;
    mock.seedTab({ windowId: 1, index: 0, url: 'https://one.test/', title: 'One' });
    mock.seedTab({ windowId: 1, index: 1, url: 'chrome-extension://test-extension/mru/popup.html', title: 'MRU' });
    mock.seedTab({ windowId: 1, index: 2, url: 'https://two.test/', title: 'Two' });
    mock.seedTab({ windowId: 1, index: 3, url: 'https://three.test/', title: 'Three', internalTab: true });
    const result = await liveTabSync.syncWindowToSession(1, sessionId);
    assert.deepEqual(result, { attached: 0, created: 2, skipped: 2 });
    const order = (await harness.pageItems(sessionId)).map(item => item.url);
    assert.deepEqual(order, ['https://one.test/', 'https://two.test/']);
    assert.equal((await harness.readNodes()).length, 2);
    assert.equal((await harness.readLiveLinks()).length, 2);
});

test('workspace bridge URL is skipped by default, imported with includeBridge, and excluded by excludeNativeTabIds', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    const bridgeUrl = mock.runtime.getURL('mru/popup.html?bridge=workspace');
    assert.equal(liveTabSync.isInternalTab({ id: 610, url: bridgeUrl }), true);
    const normal = mock.seedTab({ windowId: 1, index: 0, id: 611, url: 'https://normal-bridge.test/', title: 'Normal' });
    const plainPopup = mock.seedTab({ windowId: 1, index: 1, id: 612, url: mock.runtime.getURL('mru/popup.html'), title: 'Plain MRU popup' });
    const bridge = mock.seedTab({ windowId: 1, index: 2, id: 613, url: bridgeUrl, title: 'Workspace Bridge' });
    const first = await liveTabSync.syncWindowToSession(1, sessionId);
    assert.deepEqual(first, { attached: 0, created: 1, skipped: 2 });
    assert.equal(repository.liveByNativeTabId.has(bridge.id), false);
    assert.equal(repository.liveByNativeTabId.has(plainPopup.id), false);
    const second = await liveTabSync.syncWindowToSession(1, sessionId, { includeBridge: true });
    assert.deepEqual(second, { attached: 1, created: 1, skipped: 1 });
    const bridgeLogical = repository.liveByNativeTabId.get(bridge.id);
    assert.ok(bridgeLogical, 'includeBridge must import the real workspace bridge URL');
    assert.equal(repository.liveByNativeTabId.has(plainPopup.id), false, 'plain MRU popup stays internal even with includeBridge');
    assert.equal((await harness.readNodes()).length, 2);
    const excludedBridge = mock.seedTab({ windowId: 1, index: 3, id: 614, url: bridgeUrl, title: 'Excluded Bridge' });
    const third = await liveTabSync.syncWindowToSession(1, sessionId, { includeBridge: true, excludeNativeTabIds: [excludedBridge.id] });
    assert.equal(third.attached, 2);
    assert.equal(third.created, 0);
    assert.equal(third.skipped, 2);
    assert.equal(repository.liveByNativeTabId.has(excludedBridge.id), false, 'excludeNativeTabIds overrides includeBridge');
    assert.equal((await harness.readNodes()).some(node => node.title === 'Excluded Bridge'), false);
    assert.equal((await harness.readLiveLinks()).length, 2);
    assert.ok(repository.liveByNativeTabId.has(normal.id));
});

test('focusOrMountLogicalTab mounts a grouped logical tab into a native group and records the nativeGroupLink', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    const groupReceipt = await repository.createGroup({ sessionId, containerId: sessionId, name: 'Saved Group', color: 'green' });
    await groupReceipt.materialized;
    const logicalGroup = groupReceipt.value;
    const saved = await harness.createLogicalTab({ containerId: logicalGroup.logicalId, url: 'https://group-mounted.test/', title: 'Group mounted' });
    let feedbackMoveCalls = 0;
    const originalMoveNodes = repository.moveNodes.bind(repository);
    repository.moveNodes = async (...args) => {
        feedbackMoveCalls += 1;
        return originalMoveNodes(...args);
    };
    liveTabSync.start();
    const result = await liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    assert.equal(result.action, 'mounted');
    assert.equal(feedbackMoveCalls, 0, 'programmatic grouping feedback must cause zero repository.moveNodes calls');
    const mountedTab = await mock.tabs.get(result.tabId);
    assert.ok(Number.isInteger(mountedTab.groupId) && mountedTab.groupId !== -1, 'mounted grouped logical tab must join a native group');
    const nativeGroup = await mock.tabGroups.get(mountedTab.groupId);
    assert.equal(nativeGroup.title, 'Saved Group');
    assert.equal(nativeGroup.color, 'green');
    const links = await repository.getNativeGroupLinks(1);
    assert.ok(links.some(link => link.nativeGroupId === mountedTab.groupId && link.logicalGroupId === logicalGroup.logicalId));
    const liveLinks = await harness.readLiveLinks();
    assert.equal(liveLinks.length, 1);
    assert.equal(liveLinks[0].nativeGroupId, mountedTab.groupId);
    assert.equal((await repository.getNode(saved.logicalId)).containerId, logicalGroup.logicalId);
});

test('unmountLogicalIds collects failures without throwing away successful unmounts', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const firstTab = mock.seedTab({ windowId: 1, index: 0, url: 'https://unmount-one.test/', title: 'One' });
    const secondTab = mock.seedTab({ windowId: 1, index: 1, url: 'https://unmount-two.test/', title: 'Two' });
    mock.emitCreated(firstTab.id);
    mock.emitCreated(secondTab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 2, 'two live tabs before unmount batch');
    const firstLogicalId = repository.liveByNativeTabId.get(firstTab.id);
    const secondLogicalId = repository.liveByNativeTabId.get(secondTab.id);
    const originalRemove = mock.tabs.remove;
    mock.tabs.remove = async ids => {
        const idList = Array.isArray(ids) ? ids : [ids];
        if (idList.includes(firstTab.id)) throw new Error('simulated native close failure');
        return originalRemove.call(mock.tabs, ids);
    };
    const result = await liveTabSync.unmountLogicalIds([firstLogicalId, secondLogicalId]);
    assert.deepEqual(result.unmountedIds, [secondLogicalId]);
    assert.deepEqual(result.failedIds, [firstLogicalId]);
    const links = await harness.readLiveLinks();
    assert.ok(links.some(link => link.nativeTabId === firstTab.id && link.logicalId === firstLogicalId), 'failed close must keep its live link');
    assert.ok(!links.some(link => link.nativeTabId === secondTab.id), 'successful close must detach its live link');
    const nodes = await harness.readNodes();
    assert.equal(nodes.length, 2, 'logical nodes are preserved for both failed and successful unmounts');
    assert.equal((await mock.tabs.query({ windowId: 1 })).some(tab => tab.id === firstTab.id), true);
});

test('metadata onUpdated updates logical URL/title and URL checkpoints flush before unmount', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://start.test/', title: 'Start' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'initial tab import');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    mock.simulateNavigate(tab.id, { url: 'https://navigated.test/article', title: 'Navigated title' });
    await waitFor(async () => {
        const node = await repository.getNode(logicalId);
        return node && node.url === 'https://navigated.test/article' && node.title === 'Navigated title';
    }, 'metadata update persisted to logical node');
    await liveTabSync.flushTabMetadata(tab.id);
    const stored = (await harness.readNodes()).find(node => node.logicalId === logicalId);
    assert.equal(stored.url, 'https://navigated.test/article');
    assert.equal(stored.title, 'Navigated title');
});

// ---------------------------------------------------------------------------
// Review finding C1: pending mount token disambiguation
// ---------------------------------------------------------------------------

test('pending mount token never mis-associates an unrelated tab created while chrome.tabs.create is unresolved', async () => {
    const harness = await createSyncHarness({ mountTokenTimeoutMs: 40 });
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const unrelated = mock.seedTab({ windowId: 1, index: 0, id: 777, url: 'https://unrelated.example/b', title: 'Unrelated' });
    // Force the next chrome.tabs.create call to return the reviewer witness native id 1000.
    mock.nextTabId = 1000;
    const saved = await harness.createLogicalTab({ url: 'https://saved.example/a', title: 'Saved L2' });
    mock.deferCreatedEmit = true;
    let releaseCreate;
    const createGate = new Promise(resolve => { releaseCreate = resolve; });
    let enteredCreateResolve;
    const enteredCreate = new Promise(resolve => { enteredCreateResolve = resolve; });
    mock.createHook = async () => {
        enteredCreateResolve();
        await createGate;
    };
    const mountPromise = liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    await enteredCreate;
    // While chrome.tabs.create is unresolved and the mount token still has tabId === null, an unrelated native tab fires onCreated.
    mock.emitCreated(unrelated.id);
    // Give the onCreated import a chance to consult pending mount tokens before the create call resolves.
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseCreate();
    const result = await mountPromise;
    mock.createHook = null;
    mock.deferCreatedEmit = false;
    // Deliver the mount tab's onCreated late; it must be an idempotent no-op because the mount already attached it.
    mock.emitCreated(1000);
    assert.equal(result.action, 'mounted');
    assert.equal(result.tabId, 1000);
    assert.equal(result.logicalId, saved.logicalId);
    await waitFor(async () => {
        const nodes = await harness.readNodes();
        const links = await harness.readLiveLinks();
        return nodes.some(node => node.logicalId !== saved.logicalId && node.url === 'https://unrelated.example/b')
            && links.some(link => link.nativeTabId === 1000 && link.logicalId === saved.logicalId)
            && links.some(link => link.nativeTabId === unrelated.id);
    }, 'mount tab and unrelated tab each attached to their own logical records', 1500);
    const unrelatedLogicalId = repository.liveByNativeTabId.get(unrelated.id);
    assert.ok(unrelatedLogicalId && unrelatedLogicalId !== saved.logicalId, 'unrelated tab must own a distinct logical record');
    const links = await harness.readLiveLinks();
    assert.equal(links.length, 2);
    assert.equal(links.some(link => link.nativeTabId === unrelated.id && link.logicalId === saved.logicalId), false, 'unrelated tab must never attach to the mount logical id');
    assert.equal(repository.liveByNativeTabId.get(1000), saved.logicalId);
    assert.equal(repository.liveByNativeTabId.get(unrelated.id), unrelatedLogicalId);
    assert.equal((await harness.readNodes()).length, 2, 'exactly the saved logical node and the unrelated tab node exist');
});

test('two concurrent same-URL mounts for different logical tabs never cross-associate', async () => {
    const harness = await createSyncHarness({ mountTokenTimeoutMs: 80 });
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const firstLogical = await harness.createLogicalTab({ url: 'https://same-mount.example/page', title: 'First' });
    const secondLogical = await harness.createLogicalTab({ url: 'https://same-mount.example/page', title: 'Second' });
    mock.deferCreatedEmit = true;
    let createCount = 0;
    let releaseAll;
    const gate = new Promise(resolve => { releaseAll = resolve; });
    mock.createHook = async () => {
        createCount += 1;
        await gate;
    };
    const mountPromise = Promise.all([
        liveTabSync.focusOrMountLogicalTab(1, firstLogical.logicalId),
        liveTabSync.focusOrMountLogicalTab(1, secondLogical.logicalId)
    ]);
    // Both tokens now exist with tabId === null and identical expected URLs. Deliver onCreated in reverse native order
    // while both create promises are still held unresolved so URL-based or positional matching would cross-associate.
    await waitFor(() => createCount === 2, 'both chrome.tabs.create calls entered', 1000);
    const createdTabs = await mock.tabs.query({ windowId: 1 });
    assert.equal(createdTabs.length, 2);
    mock.emitCreated(createdTabs[1].id);
    mock.emitCreated(createdTabs[0].id);
    releaseAll();
    const [firstResult, secondResult] = await mountPromise;
    mock.createHook = null;
    mock.deferCreatedEmit = false;
    assert.equal(firstResult.action, 'mounted');
    assert.equal(secondResult.action, 'mounted');
    assert.notEqual(firstResult.tabId, secondResult.tabId, 'each logical mount must create its own native tab');
    assert.equal(firstResult.logicalId, firstLogical.logicalId);
    assert.equal(secondResult.logicalId, secondLogical.logicalId);
    await waitFor(async () => (await harness.readLiveLinks()).length === 2, 'both mounts attached');
    const links = await harness.readLiveLinks();
    assert.equal(links.length, 2);
    assert.equal(repository.liveByNativeTabId.get(firstResult.tabId), firstLogical.logicalId);
    assert.equal(repository.liveByNativeTabId.get(secondResult.tabId), secondLogical.logicalId);
    assert.equal(links.find(link => link.nativeTabId === firstResult.tabId)?.logicalId, firstLogical.logicalId);
    assert.equal(links.find(link => link.nativeTabId === secondResult.tabId)?.logicalId, secondLogical.logicalId);
    assert.equal((await mock.tabs.query({ windowId: 1 })).length, 2);
    assert.equal((await harness.readNodes()).length, 2, 'mounts must reuse both existing logical records');
});

// ---------------------------------------------------------------------------
// Review finding I1: focus failure never detaches or mounts a duplicate
// ---------------------------------------------------------------------------

test('focus failure keeps the valid live link intact and never mounts a duplicate native tab', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://focus-failure.example/page', title: 'Focus failure' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 301, url: saved.url, title: saved.title, active: false });
    await harness.attachNative(nativeTab, saved.logicalId);
    mock.nextTabId = 1000;
    const originalUpdate = mock.tabs.update;
    mock.tabs.update = async (tabId, properties) => {
        if (tabId === 301) throw new Error('simulated focus activation failure');
        return originalUpdate.call(mock.tabs, tabId, properties);
    };
    const result = await liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    assert.equal(result.action, 'focus-failed');
    assert.equal(result.tabId, 301);
    assert.equal(result.logicalId, saved.logicalId);
    assert.match(result.error, /simulated focus activation failure/);
    const nativeTabs = await mock.tabs.query({ windowId: 1 });
    assert.equal(nativeTabs.length, 1, 'focus failure must not mount a replacement native tab');
    assert.equal(nativeTabs[0].id, 301);
    const links = await harness.readLiveLinks();
    assert.equal(links.length, 1);
    assert.equal(links[0].nativeTabId, 301);
    assert.equal(links[0].logicalId, saved.logicalId);
    assert.equal(repository.liveByNativeTabId.get(301), saved.logicalId);
    assert.equal((await harness.readNodes()).length, 1);
});

// ---------------------------------------------------------------------------
// Review finding I2: cross-session native window moves
// ---------------------------------------------------------------------------

test('moving a native tab to a window bound to another session migrates the same logical node and refreshes its live link', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    liveTabSync.start();
    const secondSessionReceipt = await repository.createSession({ name: 'Second Session' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    mock.addWindow(2);
    harness.windowSessions.set(2, s2);
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 310, url: 'https://cross-session.example/page', title: 'Cross session' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported into session 1');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    assert.ok(logicalId);
    assert.equal((await repository.getNode(logicalId)).sessionId, s1);

    await mock.tabs.move(tab.id, { windowId: 2, index: 0 });
    await waitFor(async () => {
        const node = await repository.getNode(logicalId);
        if (!node || node.sessionId !== s2 || node.containerId !== s2) return false;
        const links = await harness.readLiveLinks();
        const row = links.find(link => link.nativeTabId === tab.id);
        return row && row.logicalId === logicalId && row.windowId === 2 && row.sessionId === s2;
    }, 'moved tab migrated to destination session with refreshed live link');
    const links = await harness.readLiveLinks();
    assert.equal(links.filter(link => link.logicalId === logicalId).length, 1);
    const movedLink = links.find(link => link.nativeTabId === tab.id);
    assert.equal(movedLink.windowId, 2);
    assert.equal(movedLink.sessionId, s2);
    assert.equal(movedLink.logicalId, logicalId);
    const nodes = await harness.readNodes();
    assert.equal(nodes.length, 1, 'cross-session move must not duplicate the logical tab');
    const movedNode = nodes.find(node => node.logicalId === logicalId);
    assert.equal(movedNode.sessionId, s2);
    assert.equal(movedNode.containerId, s2);
    assert.equal(nodes.some(node => node.sessionId === s1 && node.logicalId === logicalId), false);
    assert.equal((await harness.pageItems(s1)).some(item => item.logicalId === logicalId), false);
    assert.equal((await harness.pageItems(s2)).some(item => item.logicalId === logicalId), true);
});

test('group change in a window bound to another session migrates the logical tab instead of dropping the event', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    liveTabSync.start();
    const secondSessionReceipt = await repository.createSession({ name: 'Second Session' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    mock.addWindow(2);
    harness.windowSessions.set(2, s2);
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 340, url: 'https://cross-session-group.example/page', title: 'Group cross session' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported into session 1');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    // Model a cross-window relocation whose onMoved event was missed: the native tab is already in window 2.
    mock.tabsById.get(tab.id).windowId = 2;
    const nativeGroupId = await mock.tabs.group({ tabIds: [tab.id] });
    await waitFor(async () => {
        const node = await repository.getNode(logicalId);
        if (!node || node.sessionId !== s2 || node.containerId !== s2 && !node.containerId.startsWith('logical-')) return false;
        const links = await harness.readLiveLinks();
        const row = links.find(link => link.nativeTabId === tab.id);
        return row && row.sessionId === s2 && row.windowId === 2 && row.nativeGroupId === nativeGroupId;
    }, 'cross-session group change migrated logical tab into destination session');
    const node = await repository.getNode(logicalId);
    assert.equal(node.sessionId, s2);
    const groupNode = await repository.getNode(node.containerId);
    assert.ok(groupNode && groupNode.kind === 'group' && groupNode.sessionId === s2, 'logical tab must land in a destination-session group container');
    const nodes = await harness.readNodes();
    assert.equal(nodes.filter(entry => entry.logicalId === logicalId).length, 1);
    assert.equal(nodes.some(entry => entry.sessionId === s1 && entry.logicalId === logicalId), false);
});

test('syncWindowToSession migrates an existing live mapping whose logical node belongs to another session', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    const secondSessionReceipt = await repository.createSession({ name: 'Second Session' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    harness.windowSessions.set(2, s2);
    const logical = await harness.createLogicalTab({ sessionId: s1, url: 'https://sync-cross-session.example/page', title: 'Old session' });
    const nativeTab = mock.seedTab({ windowId: 2, index: 0, id: 420, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    const result = await liveTabSync.syncWindowToSession(2, s2);
    assert.equal(result.attached, 1);
    assert.equal(result.created, 0);
    await waitFor(async () => {
        const node = await repository.getNode(logical.logicalId);
        const links = await harness.readLiveLinks();
        const row = links.find(link => link.nativeTabId === 420);
        return node && node.sessionId === s2 && row && row.sessionId === s2 && row.windowId === 2;
    }, 'sync migrated existing live mapping into target session');
    const nodes = await harness.readNodes();
    assert.equal(nodes.length, 1, 'sync migration must not create a duplicate logical node');
    assert.equal(nodes[0].logicalId, logical.logicalId);
    assert.equal(nodes[0].sessionId, s2);
    const links = await harness.readLiveLinks();
    assert.equal(links.length, 1);
    assert.equal(links[0].nativeTabId, 420);
    assert.equal(links[0].logicalId, logical.logicalId);
    assert.equal(links[0].sessionId, s2);
    assert.equal(links[0].windowId, 2);
});

test('tabs.onAttached without onMoved migrates a cross-window tab and ignores protected bridge tab ids', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    liveTabSync.start();
    const secondSessionReceipt = await repository.createSession({ name: 'Attach Destination' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    mock.addWindow(2);
    harness.windowSessions.set(2, s2);
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 466, url: 'https://on-attached.example/page', title: 'On Attached' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before onAttached move');
    const logicalId = repository.liveByNativeTabId.get(466);
    assert.ok(logicalId);
    // Real Chrome does not emit tabs.onMoved for cross-window moves; deliver only tabs.onAttached with the tab now in window 2.
    mock.tabsById.get(466).windowId = 2;
    mock.tabs.onAttached.emit(466, { newWindowId: 2, newPosition: 0 });
    await waitFor(async () => {
        const node = await repository.getNode(logicalId);
        const links = await harness.readLiveLinks();
        const row = links.find(link => link.nativeTabId === 466);
        return node && node.sessionId === s2 && row && row.windowId === 2 && row.sessionId === s2;
    }, 'onAttached migrated logical tab into destination session');
    const movedNode = await repository.getNode(logicalId);
    assert.equal(movedNode.containerId, s2);
    assert.equal((await harness.readNodes()).filter(node => node.logicalId === logicalId).length, 1);

    // A protected workspace bridge id must never be migrated by an attach event.
    const protectedTab = mock.seedTab({ windowId: 1, index: 0, id: 467, url: 'https://protected-attach.example/page', title: 'Protected Attach' });
    mock.emitCreated(protectedTab.id);
    await waitFor(async () => (await harness.readLiveLinks()).some(link => link.nativeTabId === 467), 'protected candidate imported before protection');
    const protectedLogicalId = repository.liveByNativeTabId.get(467);
    assert.ok(protectedLogicalId);
    liveTabSync.addProtectedTabId(467);
    mock.tabsById.get(467).windowId = 2;
    mock.tabs.onAttached.emit(467, { newWindowId: 2, newPosition: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await repository.getNode(protectedLogicalId)).sessionId, s1, 'protected bridge id must not migrate across sessions');
    const protectedRow = (await harness.readLiveLinks()).find(link => link.nativeTabId === 467);
    assert.equal(protectedRow.windowId, 1, 'protected bridge link windowId must remain unchanged');
});

test('moving a native tab to an unbound window refreshes live link windowId and keeps the logical session', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    liveTabSync.start();
    mock.addWindow(3);
    // Window 3 is deliberately absent from windowSessions (unbound).
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 330, url: 'https://unbound-window.example/page', title: 'Unbound' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before unbound move');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    await mock.tabs.move(tab.id, { windowId: 3, index: 0 });
    await waitFor(async () => {
        const links = await harness.readLiveLinks();
        const row = links.find(link => link.nativeTabId === tab.id);
        return row && row.windowId === 3;
    }, 'live link windowId refreshed for unbound destination window');
    const links = await harness.readLiveLinks();
    assert.equal(links.length, 1);
    assert.equal(links[0].logicalId, logicalId);
    assert.equal(links[0].sessionId, s1);
    assert.equal(links[0].windowId, 3);
    assert.equal((await repository.getNode(logicalId)).sessionId, s1);
});

// ---------------------------------------------------------------------------
// Review finding C2: cross-window live links are never stolen
// ---------------------------------------------------------------------------

test('syncWindowToSession never steals or detaches a live link whose native tab exists in another window', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    const sharedUrl = 'https://shared-cross-window.example/page';
    const l2 = await harness.createLogicalTab({ url: sharedUrl, title: 'L2' });
    // Window 2 is bound to the same session for this witness; the live link row carries windowId 2.
    harness.windowSessions.set(2, sessionId);
    mock.addWindow(2);
    const tab501 = mock.seedTab({ windowId: 2, index: 0, id: 501, url: sharedUrl, title: 'L2 live' });
    await harness.attachNative(tab501, l2.logicalId);
    // An unmapped tab in window 1 has the same URL and must become its own logical record.
    const tab101 = mock.seedTab({ windowId: 1, index: 0, id: 101, url: sharedUrl, title: 'Window 1 copy' });
    const result = await liveTabSync.syncWindowToSession(1, sessionId);
    assert.equal(result.attached, 0);
    assert.equal(result.created, 1);
    assert.equal(result.skipped, 0);
    const links = await harness.readLiveLinks();
    const link501 = links.find(link => link.nativeTabId === 501);
    assert.ok(link501, 'live link for window 2 native tab must still exist');
    assert.equal(link501.logicalId, l2.logicalId);
    assert.equal(link501.windowId, 2);
    assert.equal(link501.sessionId, sessionId);
    assert.equal(repository.liveByNativeTabId.get(501), l2.logicalId);
    const link101 = links.find(link => link.nativeTabId === 101);
    assert.ok(link101, 'window 1 tab must be imported');
    assert.notEqual(link101.logicalId, l2.logicalId, 'window 1 tab must never be attached to the window 2 logical id');
    assert.equal(links.length, 2);
    assert.equal((await harness.readNodes()).length, 2);
});

// ---------------------------------------------------------------------------
// Review finding M1: last native snapshots and transient tabs.get fallback
// ---------------------------------------------------------------------------

test('unexpected native tab close commits last known snapshot metadata before detaching live link', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://snapshot-start.test/', title: 'Snapshot start' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'imported tab before snapshot close');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    // Native facts change without a metadata changeInfo; the tab payload carries the latest facts and must be
    // remembered in lastNativeSnapshots before the unexpected close arrives.
    mock.setTabSilently(tab.id, { url: 'https://snapshot-final.test/page', title: 'Snapshot final' });
    mock.emitTabUpdated(tab.id, { status: 'complete' });
    assert.equal(liveTabSync.lastNativeSnapshots.get(tab.id)?.url, 'https://snapshot-final.test/page');
    assert.equal(liveTabSync.lastNativeSnapshots.get(tab.id)?.title, 'Snapshot final');
    // Overwrite the logical node with stale metadata so only the onRemoved snapshot checkpoint can restore the last known values.
    const overwrite = await repository.updateTabMetadata(logicalId, { url: 'https://stale.test/', title: 'Stale' });
    await overwrite.materialized;
    mock.closeTabExternally(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 0, 'live link detached after unexpected close');
    const node = await repository.getNode(logicalId);
    assert.equal(node.url, 'https://snapshot-final.test/page');
    assert.equal(node.title, 'Snapshot final');
    assert.equal((await harness.readNodes())[0].url, 'https://snapshot-final.test/page');
});

test('transient tabs.get failure falls back to query for liveness and never mounts duplicate', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://transient-get.test/', title: 'Transient' });
    const nativeTab = mock.seedTab({ windowId: 1, id: 351, url: saved.url, title: saved.title });
    await harness.attachNative(nativeTab, saved.logicalId);
    const originalGet = mock.tabs.get;
    let failuresRemaining = 1;
    mock.tabs.get = async id => {
        if (id === 351 && failuresRemaining > 0) {
            failuresRemaining -= 1;
            throw new Error('transient tabs.get failure');
        }
        return originalGet.call(mock.tabs, id);
    };
    const focusResult = await liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    assert.equal(focusResult.action, 'focused');
    assert.equal(focusResult.tabId, 351);
    assert.equal((await mock.tabs.query({ windowId: 1 })).length, 1);
    assert.equal((await harness.readLiveLinks()).length, 1);
    // tabs.onRemoved is Chrome's authoritative removal notification (W4b): even while a transient stale
    // tabs.get/query still reports tab 351, the removal event detaches the dangling live link. The logical node stays.
    failuresRemaining = 2;
    mock.tabs.onRemoved.emit(351, { windowId: 1, isWindowClosing: false });
    await waitFor(async () => (await harness.readLiveLinks()).every(link => link.nativeTabId !== 351), 'authoritative onRemoved detaches link despite stale query');
    const links = await harness.readLiveLinks();
    assert.equal(links.filter(link => link.nativeTabId === 351).length, 0);
    assert.equal(repository.liveByNativeTabId.has(351), false);
    assert.ok(await repository.getNode(saved.logicalId), 'user close must keep the logical node');
});

// ---------------------------------------------------------------------------
// Review finding M2: active/newest attachment metadata selection on unmount
// ---------------------------------------------------------------------------

test('unmount prefers the active live attachment metadata over newer and lowest-id attachments', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync } = harness;
    liveTabSync.start();
    const logical = await harness.createLogicalTab({ url: 'https://multi-active-initial.test/', title: 'Initial' });
    mock.seedTab({ windowId: 1, index: 0, id: 10, url: 'https://inactive-lowest.test/', title: 'Inactive lowest', active: false });
    mock.seedTab({ windowId: 1, index: 1, id: 20, url: 'https://active-higher.test/', title: 'Active higher', active: true });
    const activeTab = await mock.tabs.get(20);
    const inactiveTab = await mock.tabs.get(10);
    // Attach active first and inactive lowest second so the inactive link has the newer updatedAt timestamp.
    await harness.attachNative(activeTab, logical.logicalId);
    await harness.attachNative(inactiveTab, logical.logicalId);
    const result = await liveTabSync.unmountLogicalIds([logical.logicalId]);
    assert.deepEqual(result, { unmountedIds: [logical.logicalId], failedIds: [] });
    const node = (await harness.readNodes()).find(entry => entry.logicalId === logical.logicalId);
    assert.equal(node.url, 'https://active-higher.test/');
    assert.equal(node.title, 'Active higher');
});

test('unmount uses the most recently updated live attachment metadata when none is active', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const logical = await harness.createLogicalTab({ url: 'https://multi-recent-initial.test/', title: 'Initial' });
    mock.seedTab({ windowId: 1, index: 0, id: 10, url: 'https://older-lowest.test/', title: 'Older lowest', active: false });
    mock.seedTab({ windowId: 1, index: 1, id: 20, url: 'https://newer-higher.test/', title: 'Newer higher', active: false });
    const older = await mock.tabs.get(10);
    const newer = await mock.tabs.get(20);
    await harness.attachNative(older, logical.logicalId);
    await harness.attachNative(newer, logical.logicalId);
    const linksBefore = await repository.getLiveLinksForLogical(logical.logicalId);
    assert.ok(linksBefore.find(link => link.nativeTabId === 20).updatedAt > linksBefore.find(link => link.nativeTabId === 10).updatedAt);
    const result = await liveTabSync.unmountLogicalIds([logical.logicalId]);
    assert.deepEqual(result, { unmountedIds: [logical.logicalId], failedIds: [] });
    const node = (await harness.readNodes()).find(entry => entry.logicalId === logical.logicalId);
    assert.equal(node.url, 'https://newer-higher.test/');
    assert.equal(node.title, 'Newer higher');
});

// ---------------------------------------------------------------------------
// Review finding M3: visit tracking callback on native activation
// ---------------------------------------------------------------------------

test('tabs.onActivated updates lastActiveLogical and invokes onTabVisited and mru visit hooks', async () => {
    const visits = [];
    const mruVisits = [];
    let harnessRef = null;
    const harness = await createSyncHarness({
        onTabVisited: async (logicalId, windowId) => {
            const session = await harnessRef.repository.getSession(harnessRef.sessionId);
            visits.push({ logicalId, windowId, lastActiveAtCallback: session?.lastActiveLogicalId ?? null });
        },
        mru: {
            observeLogicalVisit: (logicalId, windowId) => {
                mruVisits.push({ logicalId, windowId });
            }
        }
    });
    harnessRef = harness;
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, id: 501, url: 'https://visit-hook.test/', title: 'Visit hook', active: false });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before activation');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    mock.tabs.onActivated.emit({ tabId: tab.id, windowId: 1 });
    await waitFor(() => visits.length === 1 && mruVisits.length === 1, 'visit tracking hooks invoked');
    assert.deepEqual(visits[0], { logicalId, windowId: 1, lastActiveAtCallback: logicalId });
    assert.deepEqual(mruVisits[0], { logicalId, windowId: 1 });
    await waitFor(async () => (await repository.getSession(sessionId)).lastActiveLogicalId === logicalId, 'lastActiveLogicalId updated');
});

// ---------------------------------------------------------------------------
// Review finding M4: queued close and newer chain cleanup regression coverage
// ---------------------------------------------------------------------------

test('native tab closed while queued in per-tab import queue re-reads tabs.get failure and creates no logical node', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 701, url: 'https://closes-while-queued.test/', title: 'Closes queued' });
    const originalGet = mock.tabs.get;
    let releaseFirstGet;
    const firstGate = new Promise(resolve => { releaseFirstGet = resolve; });
    let firstEnteredResolve;
    const firstEntered = new Promise(resolve => { firstEnteredResolve = resolve; });
    let getCalls = 0;
    let blockedFirst = false;
    mock.tabs.get = async id => {
        if (id === tab.id) {
            getCalls += 1;
            if (!blockedFirst) {
                blockedFirst = true;
                firstEnteredResolve();
                await firstGate;
            }
        }
        return originalGet.call(mock.tabs, id);
    };
    mock.emitCreated(tab.id);
    await firstEntered;
    mock.emitCreated(tab.id);
    mock.tabsById.delete(tab.id);
    releaseFirstGet();
    await waitFor(() => getCalls >= 2, 'queued import re-read attempted', 1000);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await harness.readNodes()).length, 0);
    assert.equal((await harness.readLiveLinks()).length, 0);
    assert.equal(repository.liveByNativeTabId.size, 0);
    assert.equal(liveTabSync.tabQueues.has(tab.id), false);
});

test('per-tab queue map removes only the current chain so an older settled task never clears a newer pending chain', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 711, url: 'https://queue-chain.test/', title: 'Queue chain' });
    const logical = await harness.createLogicalTab({ url: tab.url, title: tab.title });
    await harness.attachNative(tab, logical.logicalId);
    const originalGet = mock.tabs.get;
    let callCount = 0;
    let releaseFirst;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    let firstEnteredResolve;
    const firstEntered = new Promise(resolve => { firstEnteredResolve = resolve; });
    let releaseSecond;
    const secondGate = new Promise(resolve => { releaseSecond = resolve; });
    let secondEnteredResolve;
    const secondEntered = new Promise(resolve => { secondEnteredResolve = resolve; });
    mock.tabs.get = async id => {
        if (id === tab.id) {
            callCount += 1;
            if (callCount === 1) {
                firstEnteredResolve();
                await firstGate;
            } else if (callCount === 2) {
                secondEnteredResolve();
                await secondGate;
            }
        }
        return originalGet.call(mock.tabs, id);
    };
    mock.emitCreated(tab.id);
    await firstEntered;
    const chainA = liveTabSync.tabQueues.get(tab.id);
    assert.ok(chainA);
    mock.emitCreated(tab.id);
    const chainB = liveTabSync.tabQueues.get(tab.id);
    assert.ok(chainB && chainB !== chainA);
    releaseFirst();
    await secondEntered;
    assert.equal(liveTabSync.tabQueues.get(tab.id), chainB, 'older settled chain must not delete the newer pending chain');
    releaseSecond();
    await waitFor(() => !liveTabSync.tabQueues.has(tab.id), 'queue map entry cleaned after newest chain settles', 1000);
    await chainB.catch(() => {});
    assert.equal(liveTabSync.tabQueues.has(tab.id), false);
});

// ---------------------------------------------------------------------------
// Review finding C1 follow-up: mount token timeout must defer ambiguous import
// ---------------------------------------------------------------------------

test('mount token timeout race defers onCreated import so slow create attaches saved logical without duplicate node', async () => {
    const harness = await createSyncHarness({ mountTokenTimeoutMs: 30 });
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    // Session creation already consumed uuid logical-1, so the saved mount target is logical-2; a duplicate import would become logical-3.
    const saved = await harness.createLogicalTab({ url: 'https://saved-timeout.example/page', title: 'Saved timeout' });
    assert.equal(saved.logicalId, 'logical-2');
    assert.equal(mock.nextTabId, 1, 'first native created tab must receive id 1');
    // MockChrome.create emits onCreated synchronously with native tab id 1, then holds the create promise 90 ms.
    mock.createHook = async () => { await new Promise(resolve => setTimeout(resolve, 90)); };
    const result = await liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    mock.createHook = null;
    assert.equal(result.action, 'mounted');
    assert.equal(result.tabId, 1);
    assert.equal(result.logicalId, saved.logicalId);
    assert.equal(repository.liveByNativeTabId.get(1), saved.logicalId, 'mount must report the actual native mapping');
    await waitFor(() => liveTabSync.deferredMountCandidateTabs.size === 0 && !liveTabSync.tabQueues.has(1), 'deferred candidate cleanup');
    // Allow any stray queued import continuation to run so a duplicate node would surface.
    await new Promise(resolve => setTimeout(resolve, 60));
    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    const sameUrlNodes = nodes.filter(node => node.url === 'https://saved-timeout.example/page');
    assert.equal(sameUrlNodes.length, 1, 'only one logical tab may exist for the mounted URL');
    assert.equal(sameUrlNodes[0].logicalId, saved.logicalId);
    assert.equal(nodes.some(node => node.logicalId === 'logical-3'), false, 'no duplicate logical-3 node may be left behind');
    assert.equal(links.filter(link => link.nativeTabId === 1).length, 1);
    assert.equal(links.find(link => link.nativeTabId === 1).logicalId, saved.logicalId);
    assert.equal(repository.liveByNativeTabId.get(1), saved.logicalId);
});

test('slow mount deferral still imports an unrelated user tab created during the create window', async () => {
    const harness = await createSyncHarness({ mountTokenTimeoutMs: 30 });
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://slow-mount.example/page', title: 'Slow mount' });
    mock.nextTabId = 1000;
    mock.deferCreatedEmit = true;
    let releaseCreate;
    const createGate = new Promise(resolve => { releaseCreate = resolve; });
    let enteredCreateResolve;
    const enteredCreate = new Promise(resolve => { enteredCreateResolve = resolve; });
    mock.createHook = async () => {
        enteredCreateResolve();
        await createGate;
    };
    const mountPromise = liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    await enteredCreate;
    const userTab = mock.seedTab({ windowId: 1, index: 1, id: 777, url: 'https://user-during-mount.example/b', title: 'User during mount' });
    mock.emitCreated(userTab.id);
    // Past mountTokenTimeoutMs (30 ms) the ambiguous user tab must wait in deferredMountCandidateTabs rather than be imported immediately.
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(liveTabSync.deferredMountCandidateTabs.has(777), true, 'ambiguous user tab must be deferred while mount create is unresolved');
    assert.equal(repository.liveByNativeTabId.has(777), false, 'deferred user tab must not be imported before mount tokens resolve');
    releaseCreate();
    const result = await mountPromise;
    mock.createHook = null;
    mock.deferCreatedEmit = false;
    assert.equal(result.action, 'mounted');
    assert.equal(result.tabId, 1000);
    assert.equal(result.logicalId, saved.logicalId);
    // Late onCreated for the mount tab itself must be an idempotent no-op.
    mock.emitCreated(1000);
    await waitFor(async () => {
        const nodes = await harness.readNodes();
        const links = await harness.readLiveLinks();
        return links.some(link => link.nativeTabId === 1000 && link.logicalId === saved.logicalId)
            && links.some(link => link.nativeTabId === 777)
            && nodes.some(node => node.logicalId !== saved.logicalId && node.url === 'https://user-during-mount.example/b');
    }, 'slow mount and unrelated user tab both reconciled', 1500);
    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    const userLogicalId = repository.liveByNativeTabId.get(777);
    assert.ok(userLogicalId && userLogicalId !== saved.logicalId, 'user tab must own a separate logical record');
    assert.equal(repository.liveByNativeTabId.get(1000), saved.logicalId);
    assert.equal(links.length, 2);
    assert.equal(links.find(link => link.nativeTabId === 777).logicalId, userLogicalId);
    assert.equal(links.find(link => link.nativeTabId === 1000).logicalId, saved.logicalId);
    assert.equal(nodes.length, 2);
});

test('closing a deferred mount-candidate tab clears its entry and suppresses later import', async () => {
    const harness = await createSyncHarness({ mountTokenTimeoutMs: 30 });
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://slow-mount-close.example/page', title: 'Slow close mount' });
    mock.nextTabId = 1000;
    mock.deferCreatedEmit = true;
    let releaseCreate;
    const createGate = new Promise(resolve => { releaseCreate = resolve; });
    let enteredCreateResolve;
    const enteredCreate = new Promise(resolve => { enteredCreateResolve = resolve; });
    mock.createHook = async () => {
        enteredCreateResolve();
        await createGate;
    };
    const mountPromise = liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    await enteredCreate;
    const userTab = mock.seedTab({ windowId: 1, index: 1, id: 778, url: 'https://closed-during-mount.example/', title: 'Closed during mount' });
    mock.emitCreated(userTab.id);
    await waitFor(() => liveTabSync.deferredMountCandidateTabs.has(778), 'user tab entered deferred candidates');
    mock.closeTabExternally(778);
    assert.equal(liveTabSync.deferredMountCandidateTabs.has(778), false, 'tabs.onRemoved must remove the deferred candidate entry');
    releaseCreate();
    const result = await mountPromise;
    mock.createHook = null;
    mock.deferCreatedEmit = false;
    assert.equal(result.action, 'mounted');
    assert.equal(result.tabId, 1000);
    await new Promise(resolve => setTimeout(resolve, 60));
    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    assert.equal(nodes.length, 1, 'closed deferred tab must never create a logical node later');
    assert.equal(nodes[0].logicalId, saved.logicalId);
    assert.equal(links.length, 1);
    assert.equal(links[0].logicalId, saved.logicalId);
    assert.equal(repository.liveByNativeTabId.has(778), false);
    assert.equal(liveTabSync.deferredMountCandidateTabs.size, 0);
});

test('mount reports an honest conflict result when the created native tab is already mapped to another logical record', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const other = await harness.createLogicalTab({ url: 'https://already-mapped-other.example/', title: 'Other' });
    const saved = await harness.createLogicalTab({ url: 'https://conflict-mount.example/page', title: 'Conflict mount' });
    mock.createHook = async snapshot => {
        // Externally pre-attach the created native tab to another logical record before focusOrMount attaches it.
        const receipt = await repository.attachLive({
            nativeTabId: snapshot.id,
            windowId: snapshot.windowId,
            groupId: snapshot.groupId ?? -1,
            index: snapshot.index ?? 0,
            url: snapshot.url,
            title: snapshot.title,
            lastKnownUrl: snapshot.url,
            lastKnownTitle: snapshot.title
        }, other.logicalId);
        await receipt.materialized;
    };
    const result = await liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    mock.createHook = null;
    assert.notEqual(result.action, 'mounted', 'must never report mounted when the native tab is mapped to another logical id');
    assert.ok(result.action === 'conflict' || result.action === 'skipped', `expected conflict or skipped, got ${JSON.stringify(result)}`);
    assert.equal(result.reason, 'already-mapped-other');
    assert.equal(result.tabId, 1);
    assert.equal(result.logicalId, saved.logicalId);
    assert.equal(result.mappedLogicalId, other.logicalId);
    assert.equal(repository.liveByNativeTabId.get(1), other.logicalId);
    await new Promise(resolve => setTimeout(resolve, 30));
    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    assert.equal(nodes.length, 2, 'mount must not create a duplicate logical node for the conflicting mapping');
    assert.equal(links.length, 1);
    assert.equal(links[0].nativeTabId, 1);
    assert.equal(links[0].logicalId, other.logicalId);
});

// ---------------------------------------------------------------------------
// Review finding: sync must not clear unmountPending while unmount is in flight
// ---------------------------------------------------------------------------

test('syncWindowToSession never clears unmountPending while an unmount checkpoint is in flight', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, url: 'https://pending-unmount-initial.test/', title: 'Pending initial' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before gated unmount');
    const logicalId = repository.liveByNativeTabId.get(tab.id);
    assert.ok(logicalId);
    mock.setTabSilently(tab.id, { url: 'https://pending-unmount-final.test/page', title: 'Pending final' });

    const order = [];
    let releaseDurable;
    const durableGate = new Promise(resolve => { releaseDurable = resolve; });
    repository.commitLiveMetadataCheckpoint = async (links, metadata) => {
        order.push('checkpoint');
        const nodeReceipt = await repository.updateTabMetadata(logicalId, metadata);
        const rows = await repository.store.readAll('liveLinks');
        const marked = rows.map(row => row.nativeTabId === tab.id ? { ...row, unmountPending: true } : row);
        const flagReceipt = await repository.replaceLiveLinks(marked);
        await flagReceipt.materialized;
        return {
            seq: nodeReceipt.seq,
            value: undefined,
            durable: durableGate.then(() => Promise.all([nodeReceipt.durable, flagReceipt.durable])).then(() => { order.push('checkpoint-durable'); }),
            materialized: durableGate.then(() => undefined)
        };
    };
    const clearCalls = [];
    repository.clearUnmountPending = async nativeTabIds => {
        clearCalls.push([...nativeTabIds]);
        const rows = await repository.store.readAll('liveLinks');
        const target = new Set(nativeTabIds);
        const updated = rows.map(row => target.has(row.nativeTabId) ? { ...row, unmountPending: false } : row);
        return repository.replaceLiveLinks(updated);
    };
    const originalRemove = mock.tabs.remove;
    mock.tabs.remove = async ids => {
        order.push('tabs.remove');
        return originalRemove.call(mock.tabs, ids);
    };

    let unmountSettled = false;
    const unmountPromise = liveTabSync.unmountLogicalIds([logicalId]).then(result => {
        unmountSettled = true;
        return result;
    });
    await waitFor(async () => {
        const rows = await harness.readLiveLinks();
        return rows.find(row => row.nativeTabId === tab.id)?.unmountPending === true;
    }, 'unmountPending checkpoint materialized while durable remains gated');
    assert.equal(unmountSettled, false);

    // While the durable checkpoint is gated and the native tab is still open, window sync observes the row but must not clear unmountPending.
    // The mapping is closing/unmounting, so finding 2's contract counts it skipped rather than attached (and never refreshes it).
    const syncResult = await liveTabSync.syncWindowToSession(1, sessionId);
    assert.equal(syncResult.attached, 0);
    assert.equal(syncResult.created, 0);
    assert.equal(syncResult.skipped, 1);
    assert.equal(clearCalls.filter(ids => ids.includes(tab.id)).length, 0, 'clearUnmountPending must never be called with a closing native tab id');
    assert.equal(clearCalls.length, 0, 'no unmountPending row may be cleared during an active unmount');
    assert.equal(unmountSettled, false);

    releaseDurable();
    const result = await unmountPromise;
    assert.deepEqual(result, { unmountedIds: [logicalId], failedIds: [] });
    assert.ok(order.indexOf('checkpoint') < order.indexOf('checkpoint-durable'));
    assert.ok(order.indexOf('checkpoint-durable') < order.indexOf('tabs.remove'));
    assert.equal(repository.liveByNativeTabId.has(tab.id), false);
    await waitFor(async () => (await harness.readLiveLinks()).length === 0, 'live link detached after gated unmount completes');
});

// ---------------------------------------------------------------------------
// Review finding: same-session mapping stale windowId refresh during sync
// ---------------------------------------------------------------------------

test('syncWindowToSession refreshes stale liveLink windowId for an existing same-session mapping', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    const logical = await harness.createLogicalTab({ sessionId: s1, url: 'https://window-refresh.example/page', title: 'Window refresh' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 420, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    let links = await harness.readLiveLinks();
    assert.equal(links.find(link => link.nativeTabId === 420)?.windowId, 1);
    // Simulate a cross-window relocation whose onMoved event was missed: only native state moves to window 2.
    mock.addWindow(2);
    mock.tabsById.get(420).windowId = 2;
    mock.tabsById.get(420).index = 0;
    const result = await liveTabSync.syncWindowToSession(2, s1);
    assert.equal(result.attached, 1);
    assert.equal(result.created, 0);
    assert.equal(result.skipped, 0);
    links = await harness.readLiveLinks();
    const rowsForNative = links.filter(link => link.nativeTabId === 420);
    assert.equal(rowsForNative.length, 1, 'refreshing a stale mapping must update the existing live link row without duplication');
    assert.equal(rowsForNative[0].windowId, 2);
    assert.equal(rowsForNative[0].logicalId, logical.logicalId);
    assert.equal(repository.liveByNativeTabId.get(420), logical.logicalId);
    assert.equal((await harness.readNodes()).length, 1);
    assert.equal((await mock.tabs.query({ windowId: 1 })).length, 0);
});

// ---------------------------------------------------------------------------
// Re-review fix 3 defect 1: deferred mount import must honor stop() and close
// ---------------------------------------------------------------------------

test('stop during deferred mount import prevents logical node and live link for deferred tab', async () => {
    const harness = await createSyncHarness({ mountTokenTimeoutMs: 30 });
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://saved-stop-witness.example/page', title: 'Saved stop witness' });
    assert.equal(saved.logicalId, 'logical-2');
    // A slow create leaves the same-window mount token unresolved past mountTokenTimeoutMs so tab 777 is deferred.
    mock.nextTabId = 1000;
    mock.deferCreatedEmit = true;
    let releaseCreate;
    const createGate = new Promise(resolve => { releaseCreate = resolve; });
    let enteredCreateResolve;
    const enteredCreate = new Promise(resolve => { enteredCreateResolve = resolve; });
    mock.createHook = async () => {
        enteredCreateResolve();
        await createGate;
    };
    const mountPromise = liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    await enteredCreate;
    const userTab = mock.seedTab({ windowId: 1, index: 1, id: 777, url: 'https://stop-deferred-witness.example/b', title: 'Stop deferred witness' });
    mock.emitCreated(userTab.id);
    await waitFor(() => liveTabSync.deferredMountCandidateTabs.has(777), 'user tab deferred during unresolved mount');
    const deferredEntry = liveTabSync.deferredMountCandidateTabs.get(777);
    assert.ok(deferredEntry.continuation, 'deferred candidate must expose its continuation for draining');

    // Gate the first chrome.tabs.get(777) issued by the deferred-import continuation. The initial onCreated import
    // already completed into the deferred state before this gate is armed, so only the continuation is intercepted.
    const originalGet = mock.tabs.get;
    let enteredGetResolve;
    const enteredGet = new Promise(resolve => { enteredGetResolve = resolve; });
    let releaseGet;
    const getGate = new Promise(resolve => { releaseGet = resolve; });
    let gatedDeferredGet = false;
    mock.tabs.get = async tabId => {
        if (!gatedDeferredGet && tabId === 777) {
            gatedDeferredGet = true;
            enteredGetResolve();
            await getGate;
        }
        return originalGet.call(mock.tabs, tabId);
    };

    releaseCreate();
    const result = await mountPromise;
    mock.createHook = null;
    mock.deferCreatedEmit = false;
    assert.equal(result.action, 'mounted');
    assert.equal(result.tabId, 1000);
    await enteredGet;
    assert.equal(gatedDeferredGet, true, 'deferred import must reach the gated tabs.get');

    liveTabSync.stop();
    assert.equal(liveTabSync.deferredMountCandidateTabs.size, 0, 'stop must drop deferred candidates synchronously');
    releaseGet();
    await deferredEntry.continuation;
    await waitFor(() => !liveTabSync.tabQueues.has(777), 'deferred tab queue drained after stop', 1000);

    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    mock.tabs.get = originalGet;
    assert.equal(liveTabSync.deferredMountCandidateTabs.size, 0);
    assert.equal(nodes.some(node => node.url === 'https://stop-deferred-witness.example/b'), false, 'stopped sync must never create a logical node for deferred tab 777');
    assert.equal(nodes.length, 1, 'only the pre-existing saved logical tab may remain');
    assert.equal(links.filter(link => link.nativeTabId === 777).length, 0, 'stopped sync must never attach a live link for tab 777');
    assert.equal(repository.liveByNativeTabId.has(777), false);
});

test('external close during deferred mount placement leaves no logical node or live link', async () => {
    const harness = await createSyncHarness({ mountTokenTimeoutMs: 30 });
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://saved-close-witness.example/page', title: 'Saved close witness' });
    assert.equal(saved.logicalId, 'logical-2');
    mock.nextTabId = 1000;
    mock.deferCreatedEmit = true;
    let releaseCreate;
    const createGate = new Promise(resolve => { releaseCreate = resolve; });
    let enteredCreateResolve;
    const enteredCreate = new Promise(resolve => { enteredCreateResolve = resolve; });
    mock.createHook = async () => {
        enteredCreateResolve();
        await createGate;
    };
    const mountPromise = liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    await enteredCreate;
    const userTab = mock.seedTab({ windowId: 1, index: 1, id: 777, url: 'https://close-deferred-witness.example/b', title: 'Close deferred witness' });
    mock.emitCreated(userTab.id);
    await waitFor(() => liveTabSync.deferredMountCandidateTabs.has(777), 'user tab deferred during unresolved mount');
    const deferredEntry = liveTabSync.deferredMountCandidateTabs.get(777);
    assert.ok(deferredEntry.continuation, 'deferred candidate must expose its continuation for draining');

    // Gate the window chrome.tabs.query issued by #collectWindowTabsForPlacement inside #createLogicalTabForNative
    // after the deferred-import liveness check.
    const queryGate = mock.blockNextQuery();
    releaseCreate();
    const result = await mountPromise;
    mock.createHook = null;
    mock.deferCreatedEmit = false;
    assert.equal(result.action, 'mounted');
    await queryGate.entered;
    mock.closeTabExternally(777);
    assert.equal(liveTabSync.deferredMountCandidateTabs.has(777), false, 'close must drop the deferred candidate');
    queryGate.release();
    await deferredEntry.continuation;
    await waitFor(() => !liveTabSync.tabQueues.has(777), 'deferred tab queue drained after close', 1000);

    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    assert.equal(nodes.some(node => node.url === 'https://close-deferred-witness.example/b'), false, 'closed deferred tab must leave no logical node behind');
    assert.equal(nodes.length, 1, 'only the pre-existing saved logical tab may remain');
    assert.equal(links.filter(link => link.nativeTabId === 777).length, 0);
    assert.equal(repository.liveByNativeTabId.has(777), false);
    const session = await repository.getSession(harness.sessionId);
    if (session) assert.equal(session.logicalTabCount, 1, 'session logicalTabCount must exclude the cleaned-up closed tab');
});

test('external close while deferred logical creation materializes removes the just-created logical node', async () => {
    const harness = await createSyncHarness({ mountTokenTimeoutMs: 30 });
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://saved-create-cleanup.example/page', title: 'Saved create cleanup' });
    mock.nextTabId = 1000;
    mock.deferCreatedEmit = true;
    let releaseCreate;
    const createGate = new Promise(resolve => { releaseCreate = resolve; });
    let enteredCreateResolve;
    const enteredCreate = new Promise(resolve => { enteredCreateResolve = resolve; });
    mock.createHook = async () => {
        enteredCreateResolve();
        await createGate;
    };
    const mountPromise = liveTabSync.focusOrMountLogicalTab(1, saved.logicalId);
    await enteredCreate;
    const userTab = mock.seedTab({ windowId: 1, index: 1, id: 779, url: 'https://close-after-create-witness.example/b', title: 'Close after create witness' });
    mock.emitCreated(userTab.id);
    await waitFor(() => liveTabSync.deferredMountCandidateTabs.has(779), 'user tab deferred during unresolved mount');
    const deferredEntry = liveTabSync.deferredMountCandidateTabs.get(779);
    assert.ok(deferredEntry.continuation);

    // Gate repository.createTab for the deferred tab so the external close arrives after creation is requested but
    // before its materialization resolves; the post-create lifecycle guard must delete the just-created logical node.
    const originalCreateTab = repository.createTab.bind(repository);
    let enteredCreateTabResolve;
    const enteredCreateTab = new Promise(resolve => { enteredCreateTabResolve = resolve; });
    let releaseCreateTab;
    const createTabGate = new Promise(resolve => { releaseCreateTab = resolve; });
    let gatedCreateTab = false;
    repository.createTab = async args => {
        if (!gatedCreateTab && args && args.url === 'https://close-after-create-witness.example/b') {
            gatedCreateTab = true;
            enteredCreateTabResolve();
            await createTabGate;
        }
        return originalCreateTab(args);
    };

    releaseCreate();
    const result = await mountPromise;
    mock.createHook = null;
    mock.deferCreatedEmit = false;
    assert.equal(result.action, 'mounted');
    await enteredCreateTab;
    mock.closeTabExternally(779);
    releaseCreateTab();
    await deferredEntry.continuation;
    await waitFor(() => !liveTabSync.tabQueues.has(779), 'deferred tab queue drained after post-create close', 1000);

    const nodes = await harness.readNodes();
    const links = await harness.readLiveLinks();
    repository.createTab = originalCreateTab;
    assert.equal(nodes.some(node => node.url === 'https://close-after-create-witness.example/b'), false, 'post-create cleanup must delete the logical node created for closed tab 779');
    assert.equal(nodes.length, 1, 'only the pre-existing saved logical tab may remain');
    assert.equal(links.filter(link => link.nativeTabId === 779).length, 0);
    assert.equal(repository.liveByNativeTabId.has(779), false);
});

// ---------------------------------------------------------------------------
// Re-review fix 3 defect 2: active unmount suppresses stale same-session refresh
// ---------------------------------------------------------------------------

test('syncWindowToSession skips stale same-session refresh while unmount is actively in flight', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    const logical = await harness.createLogicalTab({ sessionId, url: 'https://unmount-refresh-witness.example/page', title: 'Unmount refresh witness' });
    assert.equal(logical.logicalId, 'logical-2');
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 420, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    assert.equal((await harness.readLiveLinks()).find(link => link.nativeTabId === 420)?.windowId, 1);
    // Simulate a missed onMoved relocation into window 2 before the unmount checkpoint starts.
    mock.addWindow(2);
    harness.windowSessions.set(2, sessionId);
    mock.tabsById.get(420).windowId = 2;
    mock.tabsById.get(420).index = 0;

    let releaseDurable;
    const durableGate = new Promise(resolve => { releaseDurable = resolve; });
    repository.commitLiveMetadataCheckpoint = async (links, metadata) => {
        const nodeReceipt = await repository.updateTabMetadata(logical.logicalId, metadata);
        const rows = await repository.store.readAll('liveLinks');
        const marked = rows.map(row => row.nativeTabId === 420 ? { ...row, unmountPending: true } : row);
        const flagReceipt = await repository.replaceLiveLinks(marked);
        await flagReceipt.materialized;
        return {
            seq: nodeReceipt.seq,
            value: undefined,
            durable: durableGate.then(() => Promise.all([nodeReceipt.durable, flagReceipt.durable])).then(() => undefined),
            materialized: durableGate.then(() => undefined)
        };
    };
    let attachLiveCalls = 0;
    const originalAttachLive = repository.attachLive.bind(repository);
    repository.attachLive = async (...args) => {
        attachLiveCalls += 1;
        return originalAttachLive(...args);
    };

    let unmountSettled = false;
    const unmountPromise = liveTabSync.unmountLogicalIds([logical.logicalId]).then(result => {
        unmountSettled = true;
        return result;
    });
    await waitFor(async () => (await harness.readLiveLinks()).find(row => row.nativeTabId === 420)?.unmountPending === true, 'unmountPending row materialized while durable gated');
    assert.equal(unmountSettled, false);

    const syncResult = await liveTabSync.syncWindowToSession(2, sessionId);
    assert.equal(syncResult.attached, 0, 'closing/unmounting mapping must not be reported as attached');
    assert.equal(syncResult.created, 0);
    assert.equal(syncResult.skipped, 1, 'closing/unmounting mapping must be counted as skipped');
    assert.equal(attachLiveCalls, 0, 'stale window refresh must not call attachLive while unmount is active');
    let rows = await harness.readLiveLinks();
    let row420 = rows.find(row => row.nativeTabId === 420);
    assert.ok(row420);
    assert.equal(row420.windowId, 1, 'stale refresh must not mutate windowId mid-unmount');
    assert.equal(row420.unmountPending, true, 'unmountPending must remain true until durable checkpoint and close complete');
    assert.equal(unmountSettled, false);

    releaseDurable();
    const unmountResult = await unmountPromise;
    assert.deepEqual(unmountResult, { unmountedIds: [logical.logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(420), false, 'unmount must close the native tab after durable release');
    await waitFor(async () => (await harness.readLiveLinks()).filter(row => row.nativeTabId === 420).length === 0, 'live link removed after unmount');
    rows = await harness.readLiveLinks();
    assert.equal(rows.some(row => row.nativeTabId === 420), false);
    assert.equal(repository.liveByNativeTabId.has(420), false);
});

// ---------------------------------------------------------------------------
// Re-review fix 3 defect 3: failed stale refresh must not report attached
// ---------------------------------------------------------------------------

test('syncWindowToSession reports failed stale liveLink window refresh as skipped', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    const logical = await harness.createLogicalTab({ sessionId, url: 'https://window-refresh-failure.example/page', title: 'Window refresh failure' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 421, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    mock.addWindow(2);
    harness.windowSessions.set(2, sessionId);
    mock.tabsById.get(421).windowId = 2;
    mock.tabsById.get(421).index = 0;
    let attachCalls = 0;
    repository.attachLive = async () => {
        attachCalls += 1;
        throw new Error('simulated attachLive failure during stale refresh');
    };
    const result = await liveTabSync.syncWindowToSession(2, sessionId);
    assert.equal(attachCalls, 1, 'stale refresh must attempt attachLive exactly once');
    assert.equal(result.attached, 0, 'failed stale refresh must not be counted as attached');
    assert.equal(result.created, 0);
    assert.equal(result.skipped, 1, 'failed stale refresh must be counted as skipped');
    const links = await harness.readLiveLinks();
    const row = links.find(link => link.nativeTabId === 421);
    assert.ok(row, 'pre-existing live link row must remain');
    assert.equal(row.windowId, 1, 'stored row must keep its old windowId after failed refresh');
    assert.equal(row.logicalId, logical.logicalId);
    assert.equal(repository.liveByNativeTabId.get(421), logical.logicalId);
});

// ---------------------------------------------------------------------------
// Re-review fix 4: cross-session sync migration must not resurrect a live link
// after unmountLogicalIds completes during an awaited repository read/move/attach
// ---------------------------------------------------------------------------

test('syncWindowToSession does not recreate a live link when unmount completes during cross-session migration getNode', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    const secondSessionReceipt = await repository.createSession({ name: 'Second Session' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    mock.addWindow(2);
    harness.windowSessions.set(2, s2);
    const logical = await harness.createLogicalTab({ sessionId: s1, url: 'https://unmount-migration-race.example/page', title: 'Unmount migration race' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 430, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    // Model a missed onMoved relocation into window 2 before sync runs.
    mock.setTabSilently(430, { windowId: 2, index: 0 });
    assert.equal((await harness.readLiveLinks()).find(link => link.nativeTabId === 430)?.windowId, 1);

    // Gate the first repository.getNode(logicalId) issued inside syncWindowToSession(2, s2).
    const originalGetNode = repository.getNode.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gated = false;
    repository.getNode = async logicalId => {
        if (!gated && logicalId === logical.logicalId) {
            gated = true;
            enteredResolve();
            await gate;
        }
        return originalGetNode(logicalId);
    };

    const syncPromise = liveTabSync.syncWindowToSession(2, s2);
    await entered;
    assert.equal(gated, true, 'sync must park inside the cross-session migration getNode');
    const unmountResult = await liveTabSync.unmountLogicalIds([logical.logicalId]);
    assert.deepEqual(unmountResult, { unmountedIds: [logical.logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(430), false, 'unmount must close native tab 430');
    assert.ok(mock.operationLog.some(entry => entry.op === 'tabs.remove' && entry.tabId === 430));
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 430).length, 0, 'unmount must leave no live link before sync resumes');

    releaseGate();
    const syncResult = await syncPromise;
    repository.getNode = originalGetNode;
    assert.equal(mock.tabsById.has(430), false, 'native tab 430 must remain closed');
    assert.equal(syncResult.attached, 0, 'closed native tab migration must not be reported attached');
    assert.equal(syncResult.created, 0);
    assert.equal(syncResult.skipped, 1, 'closed native tab migration must be counted skipped');
    const linksAfter = await harness.readLiveLinks();
    assert.equal(linksAfter.filter(link => link.nativeTabId === 430).length, 0, 'sync must not recreate liveLinks for closed tab 430');
    assert.equal(repository.liveByNativeTabId.has(430), false, 'liveByNativeTabId must not map closed tab 430');
    assert.equal((await repository.getNode(logical.logicalId)).sessionId, s1, 'aborted migration must not move the logical node into session B');
});

test('syncWindowToSession skips same-session stale refresh when unmount completes during getNode', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    mock.addWindow(2);
    const logical = await harness.createLogicalTab({ sessionId, url: 'https://unmount-same-session-race.example/page', title: 'Unmount same-session race' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 431, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    mock.setTabSilently(431, { windowId: 2, index: 0 });

    const originalGetNode = repository.getNode.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gated = false;
    repository.getNode = async logicalId => {
        if (!gated && logicalId === logical.logicalId) {
            gated = true;
            enteredResolve();
            await gate;
        }
        return originalGetNode(logicalId);
    };

    const syncPromise = liveTabSync.syncWindowToSession(2, sessionId);
    await entered;
    const unmountResult = await liveTabSync.unmountLogicalIds([logical.logicalId]);
    assert.deepEqual(unmountResult, { unmountedIds: [logical.logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(431), false);
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 431).length, 0);

    releaseGate();
    const syncResult = await syncPromise;
    repository.getNode = originalGetNode;
    assert.equal(syncResult.attached, 0, 'same-session refresh for closed tab must not be reported attached');
    assert.equal(syncResult.created, 0);
    assert.equal(syncResult.skipped, 1);
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 431).length, 0, 'same-session refresh must not recreate liveLinks for closed tab 431');
    assert.equal(repository.liveByNativeTabId.has(431), false);
});

test('syncWindowToSession skips cross-session migration when unmount completes during moveNodes', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    const secondSessionReceipt = await repository.createSession({ name: 'Second Session' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    mock.addWindow(2);
    harness.windowSessions.set(2, s2);
    const logical = await harness.createLogicalTab({ sessionId: s1, url: 'https://unmount-migration-move.example/page', title: 'Unmount migration move' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 432, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    mock.setTabSilently(432, { windowId: 2, index: 0 });

    const originalMoveNodes = repository.moveNodes.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gated = false;
    repository.moveNodes = async (logicalIds, targetContainerId, position) => {
        if (!gated && Array.isArray(logicalIds) && logicalIds.includes(logical.logicalId)) {
            gated = true;
            enteredResolve();
            await gate;
        }
        return originalMoveNodes(logicalIds, targetContainerId, position);
    };

    const syncPromise = liveTabSync.syncWindowToSession(2, s2);
    await entered;
    assert.equal(gated, true, 'sync must park inside cross-session migration moveNodes');
    const unmountResult = await liveTabSync.unmountLogicalIds([logical.logicalId]);
    assert.deepEqual(unmountResult, { unmountedIds: [logical.logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(432), false);
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 432).length, 0);

    releaseGate();
    const syncResult = await syncPromise;
    repository.moveNodes = originalMoveNodes;
    assert.equal(syncResult.attached, 0, 'migration after mid-move unmount must not be reported attached');
    assert.equal(syncResult.created, 0);
    assert.equal(syncResult.skipped, 1);
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 432).length, 0, 'migration must not recreate liveLinks for closed tab 432');
    assert.equal(repository.liveByNativeTabId.has(432), false);
});

test('syncWindowToSession cleans up a live link recreated when unmount completes during migration attachLive', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    const secondSessionReceipt = await repository.createSession({ name: 'Second Session' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    mock.addWindow(2);
    harness.windowSessions.set(2, s2);
    const logical = await harness.createLogicalTab({ sessionId: s1, url: 'https://unmount-migration-attach.example/page', title: 'Unmount migration attach' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 433, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    mock.setTabSilently(433, { windowId: 2, index: 0 });

    const originalAttachLive = repository.attachLive.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gated = false;
    repository.attachLive = async (snapshot, logicalId) => {
        if (!gated && logicalId === logical.logicalId && snapshot?.nativeTabId === 433) {
            gated = true;
            enteredResolve();
            await gate;
        }
        return originalAttachLive(snapshot, logicalId);
    };

    const syncPromise = liveTabSync.syncWindowToSession(2, s2);
    await entered;
    assert.equal(gated, true, 'sync must park inside migration attachLive');
    const unmountResult = await liveTabSync.unmountLogicalIds([logical.logicalId]);
    assert.deepEqual(unmountResult, { unmountedIds: [logical.logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(433), false);
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 433).length, 0);

    // Releasing the gate lets attachLive write its row after the unmount already closed tab 433 and cleaned its link.
    releaseGate();
    const syncResult = await syncPromise;
    repository.attachLive = originalAttachLive;
    assert.equal(syncResult.attached, 0, 'attach racing with completed unmount must not be reported attached');
    assert.equal(syncResult.created, 0);
    assert.equal(syncResult.skipped, 1);
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 433).length, 0, 'stale live link written by racing attachLive must be detached');
    assert.equal(repository.liveByNativeTabId.has(433), false);
});

test('migration attach cleanup never detaches another logical tab live link on the same nativeTabId', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    const secondSessionReceipt = await repository.createSession({ name: 'Second Session' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    mock.addWindow(2);
    harness.windowSessions.set(2, s2);
    const logical = await harness.createLogicalTab({ sessionId: s1, url: 'https://unmount-ownership.example/page', title: 'Unmount ownership' });
    const other = await harness.createLogicalTab({ sessionId: s2, containerId: s2, url: 'https://unmount-ownership-other.example/page', title: 'Other ownership' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 434, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    mock.setTabSilently(434, { windowId: 2, index: 0 });

    const originalAttachLive = repository.attachLive.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gated = false;
    repository.attachLive = async (snapshot, logicalId) => {
        if (!gated && logicalId === logical.logicalId && snapshot?.nativeTabId === 434) {
            gated = true;
            enteredResolve();
            await gate;
            const receipt = await originalAttachLive(snapshot, logicalId);
            // Model another logical tab taking over nativeTabId 434 after this attach committed but before closing cleanup runs.
            const otherReceipt = await originalAttachLive(snapshot, other.logicalId);
            await otherReceipt.materialized;
            return receipt;
        }
        return originalAttachLive(snapshot, logicalId);
    };

    const syncPromise = liveTabSync.syncWindowToSession(2, s2);
    await entered;
    const unmountResult = await liveTabSync.unmountLogicalIds([logical.logicalId]);
    assert.deepEqual(unmountResult, { unmountedIds: [logical.logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(434), false);
    releaseGate();
    const syncResult = await syncPromise;
    repository.attachLive = originalAttachLive;
    assert.equal(syncResult.attached, 0);
    assert.equal(syncResult.created, 0);
    assert.equal(syncResult.skipped, 1);
    const links = await harness.readLiveLinks();
    const row434 = links.find(link => link.nativeTabId === 434);
    assert.ok(row434, 'other logical tab live link on the same nativeTabId must survive closing cleanup');
    assert.equal(row434.logicalId, other.logicalId);
    assert.equal(repository.liveByNativeTabId.get(434), other.logicalId);
});

// ---------------------------------------------------------------------------
// Re-review fix 5: centralized guarded attach/detach for concurrent unmounts
// ---------------------------------------------------------------------------

test('D1: same-session move gated at getNode never resurrects a live link after unmount completes', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    mock.addWindow(2);
    harness.windowSessions.set(2, sessionId);
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 460, url: 'https://d1-move-race.example/page', title: 'D1 move race' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before moving');
    const logicalId = repository.liveByNativeTabId.get(460);
    assert.ok(logicalId);

    let attachCalls = 0;
    const originalAttachLive = repository.attachLive.bind(repository);
    repository.attachLive = async (...args) => {
        attachCalls += 1;
        return originalAttachLive(...args);
    };
    // Gate the getNode issued inside the moved-tab handler so unmountLogicalIds can run to completion meanwhile.
    const originalGetNode = repository.getNode.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gated = false;
    repository.getNode = async target => {
        if (!gated && target === logicalId) {
            gated = true;
            enteredResolve();
            await gate;
        }
        return originalGetNode(target);
    };

    await mock.tabs.move(460, { windowId: 2, index: 0 });
    await entered;
    assert.equal(gated, true, 'move handler must park inside getNode');
    const unmountResult = await liveTabSync.unmountLogicalIds([logicalId]);
    assert.deepEqual(unmountResult, { unmountedIds: [logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(460), false, 'unmount must close native tab 460');
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 460).length, 0);

    releaseGate();
    await waitFor(
        () => liveTabSync.windowMoveQueues.size === 0 && liveTabSync.tabQueues.size === 0,
        'move handler drained after gate release'
    );
    repository.getNode = originalGetNode;
    repository.attachLive = originalAttachLive;
    assert.equal(attachCalls, 0, 'closed native tab move must not call attachLive after unmount');
    assert.equal(mock.tabsById.has(460), false);
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 460).length, 0, 'no live link may be recreated for closed tab 460');
    assert.equal(repository.liveByNativeTabId.has(460), false, 'liveByNativeTabId must stay clean for closed tab 460');
    assert.equal((await harness.readNodes()).filter(node => node.url === tab.url).length, 1, 'logical node remains unmounted without duplication');
});

test('D1: normal same-session onMoved refreshes live link windowId through guarded attach and keeps mapping', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    mock.addWindow(2);
    harness.windowSessions.set(2, sessionId);
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 465, url: 'https://d1-normal-move.example/page', title: 'D1 normal move' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before normal move');
    const logicalId = repository.liveByNativeTabId.get(465);
    assert.equal((await harness.readLiveLinks()).find(link => link.nativeTabId === 465)?.windowId, 1);

    await mock.tabs.move(465, { windowId: 2, index: 0 });
    await waitFor(async () => (await harness.readLiveLinks()).find(link => link.nativeTabId === 465)?.windowId === 2, 'live link windowId refreshed after same-session move');
    const links = await harness.readLiveLinks();
    const row = links.find(link => link.nativeTabId === 465);
    assert.equal(row.logicalId, logicalId);
    assert.equal(row.sessionId, sessionId);
    assert.equal(row.windowId, 2);
    assert.equal(repository.liveByNativeTabId.get(465), logicalId);
    assert.equal((await harness.readNodes()).filter(node => node.kind === 'tab').length, 1);
});

test('D2: unbound-window move gated at getNode never recreates a live link after unmount completes', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    mock.addWindow(3);
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 461, url: 'https://d2-unbound-race.example/page', title: 'D2 unbound race' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before unbound move');
    const logicalId = repository.liveByNativeTabId.get(461);
    assert.ok(logicalId);

    let attachCalls = 0;
    const originalAttachLive = repository.attachLive.bind(repository);
    repository.attachLive = async (...args) => {
        attachCalls += 1;
        return originalAttachLive(...args);
    };
    const originalGetNode = repository.getNode.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gated = false;
    repository.getNode = async target => {
        if (!gated && target === logicalId) {
            gated = true;
            enteredResolve();
            await gate;
        }
        return originalGetNode(target);
    };

    await mock.tabs.move(461, { windowId: 3, index: 0 });
    await entered;
    assert.equal(gated, true, 'unbound move handler must park inside getNode');
    const unmountResult = await liveTabSync.unmountLogicalIds([logicalId]);
    assert.deepEqual(unmountResult, { unmountedIds: [logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(461), false);

    releaseGate();
    await waitFor(
        () => liveTabSync.windowMoveQueues.size === 0 && liveTabSync.tabQueues.size === 0,
        'unbound move handler drained after gate release'
    );
    repository.getNode = originalGetNode;
    repository.attachLive = originalAttachLive;
    assert.equal(attachCalls, 0, 'unbound refresh must not attach a closed native tab');
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 461).length, 0, 'no live link may be recreated for closed tab 461');
    assert.equal(repository.liveByNativeTabId.has(461), false);
});

test('D2: refreshLiveLinkSnapshot transient double liveness failure falls back to current snapshot, confirmed absence never does', async () => {
    // Part A: both tabs.get and tabs.query fail transiently during the unbound-window refresh -> supplied live snapshot is used.
    const harnessA = await createSyncHarness();
    const { mock: mockA, liveTabSync: syncA, repository: repositoryA } = harnessA;
    syncA.start();
    mockA.addWindow(3);
    const tabA = mockA.seedTab({ windowId: 1, index: 0, id: 462, url: 'https://d2-transient-fallback.example/page', title: 'D2 transient' });
    mockA.emitCreated(tabA.id);
    await waitFor(async () => (await harnessA.readLiveLinks()).length === 1, 'transient-fallback tab imported');
    const logicalA = repositoryA.liveByNativeTabId.get(462);
    const originalGetA = mockA.tabs.get;
    const originalQueryA = mockA.tabs.query;
    let failLiveness = false;
    let attachCallsA = 0;
    const originalAttachA = repositoryA.attachLive.bind(repositoryA);
    repositoryA.attachLive = async (...args) => {
        attachCallsA += 1;
        return originalAttachA(...args);
    };
    mockA.tabs.get = async tabId => {
        if (failLiveness) throw new Error('transient tabs.get outage');
        return originalGetA.call(mockA.tabs, tabId);
    };
    mockA.tabs.query = async queryInfo => {
        if (failLiveness) throw new Error('transient tabs.query outage');
        return originalQueryA.call(mockA.tabs, queryInfo);
    };
    const originalGetNodeA = repositoryA.getNode.bind(repositoryA);
    let enteredAResolve;
    const enteredA = new Promise(resolve => { enteredAResolve = resolve; });
    let releaseAGate;
    const gateA = new Promise(resolve => { releaseAGate = resolve; });
    let gatedA = false;
    repositoryA.getNode = async target => {
        if (!gatedA && target === logicalA) {
            gatedA = true;
            // Install the double outage only after the move handler already captured current native facts.
            failLiveness = true;
            enteredAResolve();
            await gateA;
        }
        return originalGetNodeA(target);
    };
    await mockA.tabs.move(462, { windowId: 3, index: 0 });
    await enteredA;
    releaseAGate();
    await waitFor(
        () => liveTabSyncQueueDrained(syncA),
        'transient fallback refresh completed'
    );
    await waitFor(async () => (await harnessA.readLiveLinks()).find(row => row.nativeTabId === 462)?.windowId === 3, 'fallback snapshot refreshed windowId');
    repositoryA.getNode = originalGetNodeA;
    mockA.tabs.get = originalGetA;
    mockA.tabs.query = originalQueryA;
    repositoryA.attachLive = originalAttachA;
    assert.equal(attachCallsA, 1, 'transient double liveness failure must still perform one guarded refresh attach');
    const linkA = (await harnessA.readLiveLinks()).find(row => row.nativeTabId === 462);
    assert.equal(linkA.logicalId, logicalA);
    assert.equal(linkA.windowId, 3);
    assert.equal(repositoryA.liveByNativeTabId.get(462), logicalA);
    syncA.stop();

    // Part B: confirmed absence during #refreshLiveLinkSnapshot must never call attachLive with the stale current snapshot.
    const harnessB = await createSyncHarness();
    const { mock: mockB, liveTabSync: syncB, repository: repositoryB } = harnessB;
    syncB.start();
    mockB.addWindow(3);
    const tabB = mockB.seedTab({ windowId: 1, index: 0, id: 463, url: 'https://d2-confirmed-absent.example/page', title: 'D2 absent' });
    mockB.emitCreated(tabB.id);
    await waitFor(async () => (await harnessB.readLiveLinks()).length === 1, 'confirmed-absence tab imported');
    const logicalB = repositoryB.liveByNativeTabId.get(463);
    let attachCallsB = 0;
    const originalAttachB = repositoryB.attachLive.bind(repositoryB);
    repositoryB.attachLive = async (...args) => {
        attachCallsB += 1;
        return originalAttachB(...args);
    };
    const originalGetWindowSessionB = syncB.getWindowSession;
    let silentlyRemoved = false;
    syncB.getWindowSession = async targetWindowId => {
        if (targetWindowId === 3 && !silentlyRemoved) {
            silentlyRemoved = true;
            // Remove the native tab without emitting onRemoved so the mapping still exists when the refresh runs.
            mockB.tabsById.delete(463);
        }
        return originalGetWindowSessionB(targetWindowId);
    };
    await mockB.tabs.move(463, { windowId: 3, index: 0 });
    await waitFor(() => liveTabSyncQueueDrained(syncB), 'confirmed-absence move handler drained');
    syncB.getWindowSession = originalGetWindowSessionB;
    repositoryB.attachLive = originalAttachB;
    assert.equal(silentlyRemoved, true);
    assert.equal(attachCallsB, 0, 'confirmed-absent native tab must never be attached from the stale current snapshot');
    assert.equal(mockB.tabsById.has(463), false);
    const staleRow = (await harnessB.readLiveLinks()).find(row => row.nativeTabId === 463);
    assert.ok(staleRow, 'existing stale link is not overwritten by attachLive');
    assert.equal(staleRow.windowId, 1, 'stale current snapshot windowId 3 must not be written');
    assert.equal(repositoryB.liveByNativeTabId.get(463), logicalB);
    syncB.stop();
});

test('D2: same-session group change gated before attachLive never recreates a live link after unmount completes', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId } = harness;
    liveTabSync.start();
    const tab = mock.seedTab({ windowId: 1, index: 0, id: 464, url: 'https://d2-group-race.example/page', title: 'D2 group race' });
    mock.emitCreated(tab.id);
    await waitFor(async () => (await harness.readLiveLinks()).length === 1, 'tab imported before group change');
    const logicalId = repository.liveByNativeTabId.get(464);
    assert.ok(logicalId);

    let attachCalls = 0;
    const originalAttachLive = repository.attachLive.bind(repository);
    repository.attachLive = async (...args) => {
        attachCalls += 1;
        return originalAttachLive(...args);
    };
    // Gate moveNodes issued by the same-session group-change handler before its attachLive refresh.
    const originalMoveNodes = repository.moveNodes.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gated = false;
    repository.moveNodes = async (ids, targetContainerId, position) => {
        if (!gated && Array.isArray(ids) && ids.includes(logicalId)) {
            gated = true;
            enteredResolve();
            await gate;
        }
        return originalMoveNodes(ids, targetContainerId, position);
    };

    const groupPromise = mock.tabs.group({ tabIds: [464] });
    await entered;
    assert.equal(gated, true, 'group-change handler must park inside moveNodes');
    const unmountResult = await liveTabSync.unmountLogicalIds([logicalId]);
    assert.deepEqual(unmountResult, { unmountedIds: [logicalId], failedIds: [] });
    assert.equal(mock.tabsById.has(464), false);

    releaseGate();
    await groupPromise;
    await waitFor(
        () => liveTabSyncQueueDrained(liveTabSync) && liveTabSync.ungroupTimers.size === 0,
        'group-change handler drained after gate release'
    );
    repository.moveNodes = originalMoveNodes;
    repository.attachLive = originalAttachLive;
    assert.equal(attachCalls, 0, 'group change on closed native tab must not call attachLive');
    assert.equal((await harness.readLiveLinks()).filter(link => link.nativeTabId === 464).length, 0, 'no live link may be recreated for closed tab 464');
    assert.equal(repository.liveByNativeTabId.has(464), false);
    assert.equal((await harness.readNodes()).filter(node => node.url === tab.url && node.kind === 'tab').length, 1);
});

test('D3: migration attach racing a failed unmount keeps and refreshes the live link with unmountPending cleared', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository, sessionId: s1 } = harness;
    const secondSessionReceipt = await repository.createSession({ name: 'Second Session' });
    await secondSessionReceipt.materialized;
    const s2 = secondSessionReceipt.value.sessionId;
    mock.addWindow(2);
    harness.windowSessions.set(2, s2);
    const logical = await harness.createLogicalTab({ sessionId: s1, url: 'https://d3-failed-unmount.example/page', title: 'D3 failed unmount' });
    const nativeTab = mock.seedTab({ windowId: 1, index: 0, id: 470, url: logical.url, title: logical.title });
    await harness.attachNative(nativeTab, logical.logicalId);
    // Model a missed onMoved relocation into the destination-session window so sync migrates the existing mapping.
    mock.setTabSilently(470, { windowId: 2, index: 0 });

    // Pause migration attachLive AFTER it committed the refreshed row, before returning its receipt.
    const originalAttachLive = repository.attachLive.bind(repository);
    let enteredAttachResolve;
    const enteredAttach = new Promise(resolve => { enteredAttachResolve = resolve; });
    let releaseAttach;
    const attachGate = new Promise(resolve => { releaseAttach = resolve; });
    let attachGated = false;
    repository.attachLive = async (snapshot, logicalId) => {
        const receipt = await originalAttachLive(snapshot, logicalId);
        if (receipt?.materialized) await receipt.materialized;
        if (!attachGated && snapshot?.nativeTabId === 470 && logicalId === logical.logicalId) {
            attachGated = true;
            enteredAttachResolve();
            await attachGate;
        }
        return receipt;
    };

    // Strict checkpoint marks the migrated live link unmountPending:true before tabs.remove is attempted.
    repository.commitLiveMetadataCheckpoint = async (links, metadata) => {
        const nodeReceipt = await repository.updateTabMetadata(logical.logicalId, metadata);
        const rows = await repository.store.readAll('liveLinks');
        const marked = rows.map(row => row.nativeTabId === 470 ? { ...row, unmountPending: true } : row);
        const flagReceipt = await repository.replaceLiveLinks(marked);
        await flagReceipt.materialized;
        return {
            seq: nodeReceipt.seq,
            value: undefined,
            durable: Promise.all([nodeReceipt.durable, flagReceipt.durable]).then(() => undefined),
            materialized: Promise.resolve()
        };
    };
    const clearCalls = [];
    repository.clearUnmountPending = async nativeTabIds => {
        clearCalls.push([...nativeTabIds]);
        const rows = await repository.store.readAll('liveLinks');
        const target = new Set(nativeTabIds);
        const updated = rows.map(row => target.has(row.nativeTabId) ? { ...row, unmountPending: false } : row);
        return repository.replaceLiveLinks(updated);
    };

    // Pause chrome.tabs.remove for tab 470, then make it fail so the native tab stays OPEN.
    const originalRemove = mock.tabs.remove;
    let enteredRemoveResolve;
    const enteredRemove = new Promise(resolve => { enteredRemoveResolve = resolve; });
    let releaseRemove;
    const removeGate = new Promise(resolve => { releaseRemove = resolve; });
    let removeGated = false;
    mock.tabs.remove = async ids => {
        const idList = Array.isArray(ids) ? ids : [ids];
        if (!removeGated && idList.includes(470)) {
            removeGated = true;
            enteredRemoveResolve();
            await removeGate;
            throw new Error('simulated native close failure while migration attach was racing');
        }
        return originalRemove.call(mock.tabs, ids);
    };

    const syncPromise = liveTabSync.syncWindowToSession(2, s2);
    await enteredAttach;
    assert.equal(attachGated, true, 'migration must pause inside attachLive after row commit');
    const rowWhilePaused = (await harness.readLiveLinks()).find(row => row.nativeTabId === 470);
    assert.equal(rowWhilePaused.logicalId, logical.logicalId);

    const unmountPromise = liveTabSync.unmountLogicalIds([logical.logicalId]);
    await enteredRemove;
    const rowDuringUnmount = (await harness.readLiveLinks()).find(row => row.nativeTabId === 470);
    assert.equal(rowDuringUnmount.unmountPending, true, 'checkpoint must mark unmountPending before remove');

    // Release migration: closingTabIds is active but the native tab is still open, so the link must NOT be detached.
    releaseAttach();
    const syncResult = await syncPromise;
    assert.equal(syncResult.attached, 0, 'migration racing active unmount must not report attached');
    assert.equal(syncResult.created, 0);
    assert.equal(syncResult.skipped, 1);
    assert.equal((await harness.readLiveLinks()).find(row => row.nativeTabId === 470)?.logicalId, logical.logicalId, 'open native tab keeps its live link while unmount is pending');

    // Now fail the native close: unmount reports failure and runs defense-in-depth link repair.
    releaseRemove();
    const unmountResult = await unmountPromise;
    repository.attachLive = originalAttachLive;
    mock.tabs.remove = originalRemove;
    assert.deepEqual(unmountResult.failedIds, [logical.logicalId]);
    assert.deepEqual(unmountResult.unmountedIds, []);
    assert.equal(mock.tabsById.has(470), true, 'failed remove leaves native tab 470 open');
    const linksAfter = await harness.readLiveLinks();
    const row470 = linksAfter.find(row => row.nativeTabId === 470);
    assert.ok(row470, 'failed unmount must keep a live link for the still-open native tab');
    assert.equal(row470.logicalId, logical.logicalId);
    assert.equal(row470.unmountPending, false, 'failed unmount must clear unmountPending so startup does not treat it as interrupted');
    assert.equal(repository.liveByNativeTabId.get(470), logical.logicalId);
    assert.ok(clearCalls.some(ids => ids.includes(470)), 'clearUnmountPending must be invoked for the failed-unmount native tab');

    // Follow-up sync must report the still-open tab attached without creating a duplicate logical node for its URL.
    const followUp = await liveTabSync.syncWindowToSession(2, s2);
    assert.equal(followUp.attached, 1, 'follow-up sync must count the restored mapping attached');
    assert.equal(followUp.created, 0, 'follow-up sync must not create a duplicate logical node');
    const nodesForUrl = (await harness.readNodes()).filter(node => node.kind === 'tab' && node.url === logical.url);
    assert.equal(nodesForUrl.length, 1, 'exactly one logical node may exist for the URL');
    assert.equal(repository.liveByNativeTabId.get(470), logical.logicalId);
});

test('interleaved move/group/sync/unmount stress keeps live links, open native tabs and logical nodes consistent', async () => {
    for (let iteration = 0; iteration < 10; iteration += 1) {
        let seed = (0x9e3779b9 ^ Math.imul(iteration + 1, 2654435761)) >>> 0;
        const random = () => {
            seed = (seed + 0x6D2B79F5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const delay = () => new Promise(resolve => setTimeout(resolve, Math.floor(random() * 4)));
        const harness = await createSyncHarness();
        const { mock, liveTabSync, repository, sessionId } = harness;
        liveTabSync.start();
        mock.addWindow(2);
        harness.windowSessions.set(2, sessionId);
        // Two initial tabs deliberately share a URL so duplicate-URL assertions stay exact per genuine user tab.
        const urls = [
            'https://stress-a.test/page',
            'https://stress-a.test/page',
            'https://stress-b.test/page',
            'https://stress-c.test/page',
            'https://stress-d.test/page'
        ];
        const initialTabs = [];
        urls.forEach((url, index) => {
            const tab = mock.seedTab({
                windowId: index % 2 === 0 ? 1 : 2,
                index: Math.floor(index / 2),
                id: 700 + index,
                url,
                title: `Stress ${index}`
            });
            initialTabs.push(tab);
            mock.emitCreated(tab.id);
        });
        await waitFor(async () => (await harness.readLiveLinks()).length === initialTabs.length, `stress iteration ${iteration} initial import`);
        const logicalByNativeId = new Map(initialTabs.map(tab => [tab.id, repository.liveByNativeTabId.get(tab.id)]));
        assert.ok([...logicalByNativeId.values()].every(Boolean), 'every initial tab must have a logical id');
        const operations = [];
        for (let step = 0; step < 14; step += 1) {
            const openIds = [...mock.tabsById.keys()];
            if (openIds.length === 0) break;
            const tabId = openIds[Math.floor(random() * openIds.length)];
            const kind = Math.floor(random() * 5);
            if (kind === 0) {
                const targetWindow = random() < 0.5 ? 1 : 2;
                const targetIndex = Math.floor(random() * 4);
                operations.push((async () => {
                    await delay();
                    await mock.tabs.move(tabId, { windowId: targetWindow, index: targetIndex });
                })());
            } else if (kind === 1) {
                operations.push((async () => {
                    await delay();
                    await mock.tabs.group({ tabIds: [tabId] });
                })());
            } else if (kind === 2) {
                operations.push((async () => {
                    await delay();
                    await mock.tabs.ungroup([tabId]);
                })());
            } else if (kind === 3) {
                const logicalId = repository.liveByNativeTabId.get(tabId);
                if (logicalId) {
                    operations.push((async () => {
                        await delay();
                        await liveTabSync.unmountLogicalIds([logicalId]);
                    })());
                }
            } else {
                const targetWindow = random() < 0.5 ? 1 : 2;
                operations.push((async () => {
                    await delay();
                    await liveTabSync.syncWindowToSession(targetWindow, sessionId);
                })());
            }
        }
        await Promise.allSettled(operations);
        // Drain queued event handlers from onMoved/onGroupChange before final reconciliation.
        await waitFor(
            () => liveTabSyncQueueDrained(liveTabSync) && liveTabSync.ungroupTimers.size === 0,
            `stress iteration ${iteration} queues drained`,
            5000
        );
        await liveTabSync.syncWindowToSession(1, sessionId);
        await liveTabSync.syncWindowToSession(2, sessionId);
        await waitFor(
            () => liveTabSyncQueueDrained(liveTabSync) && liveTabSync.ungroupTimers.size === 0,
            `stress iteration ${iteration} final queues drained`,
            5000
        );
        const links = await harness.readLiveLinks();
        const nodes = await harness.readNodes();
        const logicalTabs = nodes.filter(node => node.kind === 'tab');
        // Invariant 1: every liveLinks row points to an existing native tab and existing logical node, and the runtime index agrees.
        for (const link of links) {
            assert.equal(mock.tabsById.has(link.nativeTabId), true, `iteration ${iteration}: live link nativeTabId ${link.nativeTabId} must exist`);
            assert.ok(logicalTabs.some(node => node.logicalId === link.logicalId), `iteration ${iteration}: live link logical node ${link.logicalId} must exist`);
            assert.equal(repository.liveByNativeTabId.get(link.nativeTabId), link.logicalId, `iteration ${iteration}: liveByNativeTabId must match live link row`);
        }
        // Invariant 2: every still-open native tab maps to its original logical tab and has a live link.
        const openNativeIds = new Set(mock.tabsById.keys());
        const linksByNative = new Map(links.map(link => [link.nativeTabId, link]));
        for (const nativeId of openNativeIds) {
            const link = linksByNative.get(nativeId);
            assert.ok(link, `iteration ${iteration}: open native tab ${nativeId} must have a live link`);
            assert.equal(link.logicalId, logicalByNativeId.get(nativeId), `iteration ${iteration}: open native tab ${nativeId} must keep its original logical identity`);
            assert.equal(repository.liveByNativeTabId.get(nativeId), logicalByNativeId.get(nativeId));
        }
        // Invariant 3: closed native tabs retain no live link, while their logical node remains as an unmounted saved record.
        for (const [nativeId, logicalId] of logicalByNativeId) {
            if (openNativeIds.has(nativeId)) continue;
            assert.equal(linksByNative.has(nativeId), false, `iteration ${iteration}: closed native tab ${nativeId} must not keep a live link`);
            assert.equal(repository.liveByNativeTabId.has(nativeId), false);
            assert.ok(logicalTabs.some(node => node.logicalId === logicalId), `iteration ${iteration}: unmounted logical node ${logicalId} must remain`);
        }
        // Invariant 4: exact logical-tab count per URL (allows only the genuine duplicate URL seeded above).
        for (const url of new Set(urls)) {
            const expected = urls.filter(candidate => candidate === url).length;
            const actual = logicalTabs.filter(node => node.url === url).length;
            assert.equal(actual, expected, `iteration ${iteration}: URL ${url} must have exactly ${expected} logical tab(s)`);
        }
        assert.equal(logicalTabs.length, initialTabs.length, `iteration ${iteration}: no logical tab node may be duplicated or dropped`);
        liveTabSync.stop();
    }
});

// ---------------------------------------------------------------------------
// Review finding W8: unmountPending clearing must never clobber concurrent
// live-link commits through a whole-table replaceLiveLinks snapshot write.
// ---------------------------------------------------------------------------

/**
 * Stateful minimal repository double with per-row live-link Map semantics (attachLive/detachLive rewrite or delete
 * exactly one nativeTabId row and keep the liveByNativeTabId map view in sync) plus a realistic whole-map
 * replaceLiveLinks implementation used only to detect forbidden snapshot clobbering. No production code path should
 * ever call replaceLiveLinks.
 */
class StatefulLiveLinksRepositoryMock {
    constructor({ includeClearUnmountPending = false } = {}) {
        this.liveLinks = new Map();
        this.nodes = new Map();
        this.liveByNativeTabId = new Map();
        this.nextLogicalNumber = 1;
        this.replaceLiveLinksCalls = 0;
        this.attachLiveCalls = [];
        this.detachLiveCalls = [];
        this.clearUnmountPendingCalls = [];
        this.store = {
            readAll: async storeName => {
                if (storeName !== 'liveLinks') return [];
                return [...this.liveLinks.values()].map(row => ({ ...row }));
            },
            getAllByIndex: async (storeName, indexName, key) => {
                if (storeName !== 'liveLinks' || indexName !== 'bySessionId') return [];
                return [...this.liveLinks.values()].filter(row => row.sessionId === key).map(row => ({ ...row }));
            },
            read: async (storeName, key) => {
                if (storeName !== 'liveLinks') return undefined;
                const row = this.liveLinks.get(key);
                return row ? { ...row } : undefined;
            }
        };
        if (includeClearUnmountPending) {
            // Integration-style clearUnmountPending: reads current per-row state inside a mutation lock and only flips
            // unmountPending on existing matching rows, preserving every other field and never touching other rows.
            this.clearUnmountPending = async nativeTabIds => {
                this.clearUnmountPendingCalls.push([...nativeTabIds]);
                for (const nativeTabId of nativeTabIds) {
                    const row = this.liveLinks.get(nativeTabId);
                    if (!row || row.unmountPending === false) continue;
                    this.liveLinks.set(nativeTabId, { ...row, unmountPending: false, updatedAt: (row.updatedAt ?? 0) + 1 });
                }
                return { durable: Promise.resolve(), materialized: Promise.resolve(), value: [...nativeTabIds] };
            };
        }
    }

    createLogicalNode({ sessionId, url, title = '', containerId = null }) {
        const logicalId = `mock-logical-${this.nextLogicalNumber++}`;
        const node = {
            logicalId,
            kind: 'tab',
            sessionId,
            containerId: containerId ?? sessionId,
            url,
            title
        };
        this.nodes.set(logicalId, node);
        return { ...node };
    }

    async getNode(logicalId) {
        const node = this.nodes.get(logicalId);
        return node ? { ...node } : null;
    }

    async getLiveLinksForWindow(windowId) {
        return [...this.liveLinks.values()].filter(row => row.windowId === windowId).map(row => ({ ...row }));
    }

    async getLiveLinksForLogical(logicalId) {
        return [...this.liveLinks.values()].filter(row => row.logicalId === logicalId).map(row => ({ ...row }));
    }

    async attachLive(snapshot, logicalId, options = {}) {
        const nativeTabId = snapshot.nativeTabId ?? snapshot.id ?? snapshot.tabId;
        const node = this.nodes.get(logicalId);
        if (!node) throw new Error(`Logical node not found: ${logicalId}`);
        const row = {
            nativeTabId,
            logicalId,
            sessionId: node.sessionId,
            windowId: snapshot.windowId,
            nativeGroupId: snapshot.nativeGroupId ?? snapshot.groupId ?? -1,
            lastKnownIndex: snapshot.lastKnownIndex ?? snapshot.index ?? 0,
            lastKnownUrl: snapshot.lastKnownUrl ?? snapshot.url ?? node.url ?? '',
            lastKnownTitle: snapshot.lastKnownTitle ?? snapshot.title ?? node.title ?? '',
            lastPersistedUrl: node.url ?? '',
            lastPersistedTitle: node.title ?? '',
            unmountPending: options.unmountPending === true,
            updatedAt: this.attachLiveCalls.length + 1
        };
        this.liveLinks.set(nativeTabId, row);
        this.liveByNativeTabId.set(nativeTabId, logicalId);
        this.attachLiveCalls.push({ nativeTabId, logicalId, options: { ...options } });
        const receipt = { durable: Promise.resolve(), materialized: Promise.resolve(), value: { ...row } };
        return receipt;
    }

    async detachLive(nativeTabId, { expectedLogicalId = null } = {}) {
        this.detachLiveCalls.push({ nativeTabId, expectedLogicalId });
        const row = this.liveLinks.get(nativeTabId);
        if (!row) return { durable: Promise.resolve(), materialized: Promise.resolve(), value: null };
        if (expectedLogicalId !== null && row.logicalId !== expectedLogicalId) {
            return { durable: Promise.resolve(), materialized: Promise.resolve(), value: null };
        }
        this.liveLinks.delete(nativeTabId);
        if (this.liveByNativeTabId.get(nativeTabId) === row.logicalId) this.liveByNativeTabId.delete(nativeTabId);
        return { durable: Promise.resolve(), materialized: Promise.resolve(), value: row.logicalId };
    }

    async replaceLiveLinks(rows) {
        this.replaceLiveLinksCalls += 1;
        this.liveLinks.clear();
        this.liveByNativeTabId.clear();
        for (const input of rows) {
            const row = { unmountPending: false, ...input };
            this.liveLinks.set(row.nativeTabId, row);
            this.liveByNativeTabId.set(row.nativeTabId, row.logicalId);
        }
        return { durable: Promise.resolve(), materialized: Promise.resolve(), value: rows.length };
    }

    async createTab({ sessionId, containerId, url, title }) {
        const node = this.createLogicalNode({ sessionId, containerId, url, title: title ?? '' });
        return { durable: Promise.resolve(), materialized: Promise.resolve(), value: { ...node } };
    }

    async updateTabMetadata(logicalId, { url, title } = {}) {
        const node = this.nodes.get(logicalId);
        if (node) {
            if (typeof url === 'string') node.url = url;
            if (typeof title === 'string') node.title = title;
        }
        return { durable: Promise.resolve(), materialized: Promise.resolve(), value: null };
    }

    async deleteNodes(logicalIds) {
        for (const logicalId of logicalIds) {
            this.nodes.delete(logicalId);
            for (const [nativeTabId, row] of [...this.liveLinks]) {
                if (row.logicalId !== logicalId) continue;
                this.liveLinks.delete(nativeTabId);
                this.liveByNativeTabId.delete(nativeTabId);
            }
        }
        return { durable: Promise.resolve(), materialized: Promise.resolve(), value: null };
    }

    async moveNodes() {
        return { durable: Promise.resolve(), materialized: Promise.resolve(), value: null };
    }
}

/**
 * Drives the W8 concurrency witness through syncWindowToSession startup clearing. While the clear is paused, tab 602
 * is detached/closed and tab 603 is opened/attached. The clear must leave 602 absent, keep 603 attached to its original
 * logical node, and clear only 601's unmountPending flag, and a follow-up sync must not create a duplicate 603 node.
 * withClearUnmountPending true exercises the repository.clearUnmountPending path; false exercises the per-row
 * attachLive fallback (and proves replaceLiveLinks is never called).
 */
const runW8ConcurrentClearWitness = async ({ withClearUnmountPending }) => {
    const mock = new MockChrome();
    mock.addWindow(1);
    const repository = new StatefulLiveLinksRepositoryMock({ includeClearUnmountPending: withClearUnmountPending });
    const sessionId = 'session-w8';
    const node601 = repository.createLogicalNode({ sessionId, url: 'https://w8-601.test/', title: 'W8 601' });
    const node602 = repository.createLogicalNode({ sessionId, url: 'https://w8-602.test/', title: 'W8 602' });
    const node603 = repository.createLogicalNode({ sessionId, url: 'https://w8-603.test/', title: 'W8 603' });
    mock.seedTab({ windowId: 1, index: 0, id: 601, url: node601.url, title: node601.title });
    mock.seedTab({ windowId: 1, index: 1, id: 602, url: node602.url, title: node602.title });
    await repository.attachLive({
        nativeTabId: 601,
        windowId: 1,
        lastKnownIndex: 0,
        lastKnownUrl: node601.url,
        lastKnownTitle: node601.title
    }, node601.logicalId, { unmountPending: true });
    await repository.attachLive({
        nativeTabId: 602,
        windowId: 1,
        lastKnownIndex: 1,
        lastKnownUrl: node602.url,
        lastKnownTitle: node602.title
    }, node602.logicalId);
    // Reset the attach spy so later assertions observe only clearing-path writes.
    repository.attachLiveCalls = [];

    const liveTabSync = new LiveTabSync({
        chrome: mock,
        repository,
        getWindowSession: windowId => (windowId === 1 ? sessionId : null)
    });

    let enteredResolve;
    const enteredClear = new Promise(resolve => { enteredResolve = resolve; });
    let releaseResolve;
    const clearGate = new Promise(resolve => { releaseResolve = resolve; });
    let gateArmed = true;
    const pauseClearOnce = async () => {
        if (!gateArmed) return;
        gateArmed = false;
        enteredResolve();
        await clearGate;
    };

    if (withClearUnmountPending) {
        // Gate before delegating to the integration-style per-row clearUnmountPending implementation.
        const baseClear = repository.clearUnmountPending.bind(repository);
        repository.clearUnmountPending = async nativeTabIds => {
            await pauseClearOnce();
            return baseClear(nativeTabIds);
        };
    } else {
        // Old fallback pauses inside store.readAll after capturing its pre-await snapshot; the new fallback never
        // reads the whole table and instead pauses at its first per-row liveness tabs.get(601) check.
        const originalReadAll = repository.store.readAll.bind(repository.store);
        repository.store.readAll = async storeName => {
            const rows = await originalReadAll(storeName);
            if (storeName === 'liveLinks') await pauseClearOnce();
            return rows;
        };
        const originalGet = mock.tabs.get.bind(mock.tabs);
        mock.tabs.get = async tabId => {
            const tab = await originalGet(tabId);
            if (tabId === 601) await pauseClearOnce();
            return tab;
        };
    }

    const syncPromise = liveTabSync.syncWindowToSession(1, sessionId);
    await enteredClear;
    // Concurrent commits while the unmountPending clear is in flight: close/detach 602 and open/attach 603.
    mock.tabsById.delete(602);
    await repository.detachLive(602);
    const tab603 = mock.seedTab({ windowId: 1, index: 1, id: 603, url: node603.url, title: node603.title });
    await repository.attachLive({
        nativeTabId: 603,
        windowId: tab603.windowId,
        lastKnownIndex: tab603.index,
        lastKnownUrl: node603.url,
        lastKnownTitle: node603.title
    }, node603.logicalId);
    releaseResolve();
    await syncPromise;

    const rows = [...repository.liveLinks.values()];
    assert.equal(rows.some(row => row.nativeTabId === 602), false, 'concurrently closed/detached tab 602 must not be resurrected');
    const row603 = rows.find(row => row.nativeTabId === 603);
    assert.ok(row603, 'concurrently attached open tab 603 must keep its live link');
    assert.equal(row603.logicalId, node603.logicalId);
    const row601 = rows.find(row => row.nativeTabId === 601);
    assert.ok(row601, 'surviving pending tab 601 must keep its live link');
    assert.equal(row601.unmountPending, false, 'pending flag on surviving tab 601 must be cleared');
    assert.equal(repository.liveByNativeTabId.get(603), node603.logicalId);
    assert.equal(repository.liveByNativeTabId.has(602), false);
    assert.equal(repository.replaceLiveLinksCalls, 0, 'unmountPending clearing must never call whole-table replaceLiveLinks');

    // Follow-up sync must see 603 as an existing mapping and create no duplicate logical node for its URL.
    const followUp = await liveTabSync.syncWindowToSession(1, sessionId);
    assert.equal(followUp.created, 0, 'follow-up sync must not create a duplicate node for 603');
    const nodesFor603 = [...repository.nodes.values()].filter(node => node.kind === 'tab' && node.url === node603.url);
    assert.equal(nodesFor603.length, 1, 'exactly one logical node must exist for tab 603 URL');
    assert.equal(repository.liveByNativeTabId.get(603), node603.logicalId);
};

test('W8: clearUnmountPending path never clobbers concurrent detach/attach commits during a paused clear', async () => {
    await runW8ConcurrentClearWitness({ withClearUnmountPending: true });
});

test('W8: fallback without clearUnmountPending clears per-row via attachLive and never calls replaceLiveLinks', async () => {
    await runW8ConcurrentClearWitness({ withClearUnmountPending: false });
});

test('clearUnmountPending handles plain receipt objects (awaits materialized) and undefined receipts', async () => {
    const mock = new MockChrome();
    mock.addWindow(1);
    const repository = new StatefulLiveLinksRepositoryMock({ includeClearUnmountPending: true });
    const sessionId = 'session-receipt';
    const node = repository.createLogicalNode({ sessionId, url: 'https://receipt.test/', title: 'Receipt' });
    mock.seedTab({ windowId: 1, index: 0, id: 801, url: node.url, title: node.title });
    await repository.attachLive({
        nativeTabId: 801,
        windowId: 1,
        lastKnownIndex: 0,
        lastKnownUrl: node.url,
        lastKnownTitle: node.title
    }, node.logicalId, { unmountPending: true });
    const liveTabSync = new LiveTabSync({
        chrome: mock,
        repository,
        getWindowSession: windowId => (windowId === 1 ? sessionId : null)
    });

    // Integration repository returns a MutationReceipt object exposing durable and materialized promises; the
    // materialized promise must be awaited (receipt itself is not a promise).
    let materializedResolved = false;
    repository.clearUnmountPending = async nativeTabIds => {
        for (const nativeTabId of nativeTabIds) {
            const row = repository.liveLinks.get(nativeTabId);
            if (row) repository.liveLinks.set(nativeTabId, { ...row, unmountPending: false });
        }
        return {
            durable: Promise.resolve(),
            materialized: new Promise(resolve => setTimeout(() => { materializedResolved = true; resolve(); }, 5))
        };
    };
    await liveTabSync.syncWindowToSession(1, sessionId);
    assert.equal(materializedResolved, true, 'clearUnmountPending receipt.materialized must be awaited');
    assert.equal(repository.liveLinks.get(801).unmountPending, false);

    // Legacy/no-op mock returning undefined must be handled through the optional receipt guard without throwing.
    const row = repository.liveLinks.get(801);
    repository.liveLinks.set(801, { ...row, unmountPending: true });
    repository.clearUnmountPending = async nativeTabIds => {
        for (const nativeTabId of nativeTabIds) {
            const current = repository.liveLinks.get(nativeTabId);
            if (current) repository.liveLinks.set(nativeTabId, { ...current, unmountPending: false });
        }
        return undefined;
    };
    await assert.doesNotReject(() => liveTabSync.syncWindowToSession(1, sessionId));
    assert.equal(repository.liveLinks.get(801).unmountPending, false);
});

test('clearUnmountPending batches large target sets into sequential chunks of at most 500 ids', async () => {
    const mock = new MockChrome();
    mock.addWindow(1);
    const repository = new StatefulLiveLinksRepositoryMock({ includeClearUnmountPending: true });
    const sessionId = 'session-batch';
    const total = 501;
    const expectedIds = [];
    for (let index = 0; index < total; index += 1) {
        const nativeTabId = 1000 + index;
        const node = repository.createLogicalNode({ sessionId, url: `https://batch-${index}.test/`, title: `Batch ${index}` });
        mock.seedTab({ windowId: 1, index, id: nativeTabId, url: node.url, title: node.title });
        await repository.attachLive({
            nativeTabId,
            windowId: 1,
            lastKnownIndex: index,
            lastKnownUrl: node.url,
            lastKnownTitle: node.title
        }, node.logicalId, { unmountPending: true });
        expectedIds.push(nativeTabId);
    }
    const chunkSizes = [];
    repository.clearUnmountPending = async nativeTabIds => {
        chunkSizes.push(nativeTabIds.length);
        for (const nativeTabId of nativeTabIds) {
            const row = repository.liveLinks.get(nativeTabId);
            if (row) repository.liveLinks.set(nativeTabId, { ...row, unmountPending: false });
        }
        return { durable: Promise.resolve(), materialized: Promise.resolve() };
    };
    const liveTabSync = new LiveTabSync({
        chrome: mock,
        repository,
        getWindowSession: windowId => (windowId === 1 ? sessionId : null)
    });
    await liveTabSync.syncWindowToSession(1, sessionId);
    assert.deepEqual(chunkSizes, [500, 1], 'large clear target sets must be processed in bounded sequential chunks');
    assert.ok(chunkSizes.every(size => size <= 500));
    assert.ok(expectedIds.every(nativeTabId => repository.liveLinks.get(nativeTabId)?.unmountPending === false));
});

// ---------------------------------------------------------------------------
// Review finding W4b: tabs.onRemoved is authoritative even under transient
// stale tabs.get/query reads, and onRemoved detaches only its exact owner.
// ---------------------------------------------------------------------------

test('W4b: onRemoved detaches live link even while transient tabs.get and query still report the tab', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://w4b-stale-read.test/', title: 'W4b stale read' });
    const tab = mock.seedTab({ windowId: 1, id: 470, url: saved.url, title: saved.title });
    await harness.attachNative(tab, saved.logicalId);
    const staleSnapshot = { ...tab };
    // Model native removal plus a transient stale liveness view: both tabs.get and tabs.query still report tab 470.
    mock.tabsById.delete(470);
    const originalGet = mock.tabs.get.bind(mock.tabs);
    const originalQuery = mock.tabs.query.bind(mock.tabs);
    mock.tabs.get = async tabId => (tabId === 470 ? { ...staleSnapshot } : originalGet(tabId));
    mock.tabs.query = async queryInfo => {
        const rows = await originalQuery(queryInfo);
        if (queryInfo?.windowId === undefined || queryInfo.windowId === 1) return [{ ...staleSnapshot }, ...rows];
        return rows;
    };
    mock.tabs.onRemoved.emit(470, { windowId: 1, isWindowClosing: false });
    await waitFor(async () => (await harness.readLiveLinks()).every(link => link.nativeTabId !== 470), 'liveLinks row for 470 detached');
    await waitFor(() => repository.liveByNativeTabId.has(470) === false, 'liveByNativeTabId entry for 470 removed');
    const links = await harness.readLiveLinks();
    assert.equal(links.filter(link => link.nativeTabId === 470).length, 0);
    assert.equal(repository.liveByNativeTabId.has(470), false);
    const nodes = await harness.readNodes();
    assert.ok(nodes.some(node => node.logicalId === saved.logicalId), 'user close must keep the logical node');
});

test('unmountLogicalIds with synchronous onRemoved delivery during tabs.remove detaches once and keeps the logical node', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const saved = await harness.createLogicalTab({ url: 'https://w4b-unmount.test/', title: 'W4b unmount' });
    const tab = mock.seedTab({ windowId: 1, id: 471, url: saved.url, title: saved.title });
    await harness.attachNative(tab, saved.logicalId);
    // Strict checkpoint marks unmountPending:true before tabs.remove; MockChrome.tabs.remove emits onRemoved synchronously.
    repository.commitLiveMetadataCheckpoint = async (links, metadata) => {
        const nodeReceipt = await repository.updateTabMetadata(saved.logicalId, metadata);
        const rows = await repository.store.readAll('liveLinks');
        const marked = rows.map(row => row.nativeTabId === 471 ? { ...row, unmountPending: true } : row);
        const flagReceipt = await repository.replaceLiveLinks(marked);
        await flagReceipt.materialized;
        return {
            seq: nodeReceipt.seq,
            value: undefined,
            durable: Promise.all([nodeReceipt.durable, flagReceipt.durable]).then(() => undefined),
            materialized: Promise.resolve()
        };
    };
    let detachCalls = 0;
    const originalDetach = repository.detachLive.bind(repository);
    repository.detachLive = async (...args) => {
        detachCalls += 1;
        return originalDetach(...args);
    };
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args); };
    try {
        const result = await liveTabSync.unmountLogicalIds([saved.logicalId]);
        assert.deepEqual(result, { unmountedIds: [saved.logicalId], failedIds: [] });
        assert.equal(detachCalls, 1, 'link must be detached exactly once (onRemoved during close is ignored via closingTabIds)');
        assert.ok(mock.operationLog.some(entry => entry.op === 'tabs.remove' && entry.tabId === 471));
        assert.equal(mock.tabsById.has(471), false);
        await waitFor(async () => (await harness.readLiveLinks()).every(link => link.nativeTabId !== 471), 'link detached after unmount');
        assert.equal(repository.liveByNativeTabId.has(471), false);
        const nodes = await harness.readNodes();
        assert.ok(nodes.some(node => node.logicalId === saved.logicalId), 'logical node must remain after unmount');
        assert.equal(warnings.filter(entry => String(entry[0]).includes('failed to detach')).length, 0, 'no double-detach error may be logged');
    } finally {
        console.warn = originalWarn;
        repository.detachLive = originalDetach;
    }
});

test('W4b: onRemoved handler does not detach a replacement logical link mapped during its metadata await', async () => {
    const harness = await createSyncHarness();
    const { mock, liveTabSync, repository } = harness;
    liveTabSync.start();
    const logicalA = await harness.createLogicalTab({ url: 'https://w4b-owner-a.test/', title: 'Owner A' });
    const logicalB = await harness.createLogicalTab({ url: 'https://w4b-owner-b.test/', title: 'Owner B' });
    const tab = mock.seedTab({ windowId: 1, id: 475, url: logicalA.url, title: logicalA.title });
    await harness.attachNative(tab, logicalA.logicalId);
    liveTabSync.lastNativeSnapshots.set(475, { url: logicalA.url, title: logicalA.title });
    const originalUpdate = repository.updateTabMetadata.bind(repository);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseResolve;
    const gate = new Promise(resolve => { releaseResolve = resolve; });
    let returnedResolve;
    const returned = new Promise(resolve => { returnedResolve = resolve; });
    repository.updateTabMetadata = async (logicalId, patch) => {
        enteredResolve();
        await gate;
        try {
            return await originalUpdate(logicalId, patch);
        } finally {
            returnedResolve();
        }
    };
    mock.tabsById.delete(475);
    mock.tabs.onRemoved.emit(475, { windowId: 1, isWindowClosing: false });
    await entered;
    // Mid-handler: remove A's mapping and bind the same native id to logical B.
    const detachA = await repository.detachLive(475, { expectedLogicalId: logicalA.logicalId });
    await detachA.materialized;
    const attachB = await repository.attachLive({
        nativeTabId: 475,
        windowId: 1,
        groupId: -1,
        index: 0,
        url: logicalB.url,
        title: logicalB.title
    }, logicalB.logicalId);
    await attachB.materialized;
    let detachAfterRebind = 0;
    const originalDetach = repository.detachLive.bind(repository);
    repository.detachLive = async (...args) => {
        detachAfterRebind += 1;
        return originalDetach(...args);
    };
    try {
        releaseResolve();
        await returned;
        await new Promise(resolve => setTimeout(resolve, 20));
        const links = await harness.readLiveLinks();
        const row = links.find(link => link.nativeTabId === 475);
        assert.ok(row, 'replacement logical link must still exist');
        assert.equal(row.logicalId, logicalB.logicalId, 'old onRemoved handler must not detach logical B link');
        assert.equal(repository.liveByNativeTabId.get(475), logicalB.logicalId);
        assert.equal(detachAfterRebind, 0, 'old onRemoved handler must not call detachLive for a replacement owner');
        const nodes = await harness.readNodes();
        assert.ok(nodes.some(node => node.logicalId === logicalA.logicalId));
        assert.ok(nodes.some(node => node.logicalId === logicalB.logicalId));
    } finally {
        repository.detachLive = originalDetach;
        repository.updateTabMetadata = originalUpdate;
    }
});

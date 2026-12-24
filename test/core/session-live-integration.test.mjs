// Cross-module integration tests for the merged logical core:
// real LogicalRepository over MemoryLogicalDriver + real MutationPipeline + real SessionService + real
// SessionEventBridge + real LiveTabSync against one stateful native chrome.tabs/chrome.windows mock.
// Unlike module-local tests that use a test double for neighboring modules, this suite exercises the real
// cross-module seams: strict unmount checkpoints, unmountPending recovery, session switch bridging, and native
// cross-session moves with live window-binding deltas. chrome.bookmarks is a throwing Proxy in every test because
// the logical hot path must never touch bookmarks.

import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { SessionService } from '../../src/core/session-service.js';
import { SessionEventBridge } from '../../src/core/session-event-bridge.js';
import { LiveTabSync } from '../../src/core/live-tab-sync.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

// ---------------------------------------------------------------------------
// Stateful native Chrome mock shared by SessionService, LiveTabSync and SessionEventBridge
// ---------------------------------------------------------------------------

class MockEvent {
    constructor() {
        this.listeners = new Set();
    }

    addListener(handler) {
        this.listeners.add(handler);
    }

    removeListener(handler) {
        this.listeners.delete(handler);
    }

    emit(...args) {
        for (const handler of [...this.listeners]) {
            try {
                handler(...args);
            } catch (error) {
                // Chrome isolates listener exceptions; tests still surface asynchronous failures through assertions.
                console.warn('[IntegrationChrome] listener threw', error);
            }
        }
    }

    get listenerCount() {
        return this.listeners.size;
    }
}

/**
 * Stateful native browser mock with real tab/window inventories, tab index maintenance, active-tab semantics,
 * synchronous event delivery matching Chrome's observable ordering, last-tab window destruction, and removable
 * failure injection for mount/remove paths. Every tab operation that removes a tab records pre/post window tab
 * counts so tests can prove a window never drops to zero native tabs.
 */
class IntegrationChrome {
    constructor({ extensionId = 'it-extension', emitRemovedOnWindowClose = true } = {}) {
        this.emitRemovedOnWindowClose = emitRemovedOnWindowClose;
        this.nextTabId = 1;
        this.nextWindowId = 100;
        this.nextGroupId = 100;
        this.tabsById = new Map();
        this.windowsById = new Map();
        this.groupsById = new Map();
        this.tabUpdates = [];
        this.windowUpdates = [];
        this.tabsCreated = [];
        this.windowCreateCalls = [];
        this.windowRemoveCalls = [];
        this.operationLog = [];
        this.removeLog = [];
        this.zeroTabEvents = [];
        this.onCreatedObserver = null;
        this.failCreateUrls = new Set();
        this.failRemovesFor = new Set();
        this.bookmarkAccessCount = 0;
        this.storageData = {};
        this.storageGetCalls = [];
        this.storageSetCalls = [];

        const bookmarks = new Proxy({}, {
            get: (_target, prop) => {
                this.bookmarkAccessCount += 1;
                throw new Error(`chrome.bookmarks.${String(prop)} must not be accessed`);
            },
            set: (_target, prop) => {
                this.bookmarkAccessCount += 1;
                throw new Error(`chrome.bookmarks.${String(prop)} must not be written`);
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

        this.tabsEvents = {
            onCreated: new MockEvent(),
            onUpdated: new MockEvent(),
            onRemoved: new MockEvent(),
            onMoved: new MockEvent(),
            onDetached: new MockEvent(),
            onAttached: new MockEvent(),
            onActivated: new MockEvent()
        };
        this.tabGroupsEvents = {
            onCreated: new MockEvent(),
            onUpdated: new MockEvent(),
            onRemoved: new MockEvent()
        };

        const storage = {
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

        const tabs = {
            ...this.tabsEvents,
            query: async (queryInfo = {}) => {
                return [...this.tabsById.values()]
                    .filter(tab => {
                        if (queryInfo?.windowId !== undefined && tab.windowId !== queryInfo.windowId) return false;
                        if (queryInfo?.active !== undefined && tab.active !== queryInfo.active) return false;
                        if (queryInfo?.index !== undefined && tab.index !== queryInfo.index) return false;
                        return true;
                    })
                    .sort((left, right) => left.windowId - right.windowId || left.index - right.index || left.id - right.id)
                    .map(tab => this.#snapshot(tab));
            },
            get: async tabId => {
                const tab = this.tabsById.get(tabId);
                if (!tab) throw new Error(`No tab with id: ${tabId}`);
                return this.#snapshot(tab);
            },
            create: async createProperties => {
                const props = createProperties ?? {};
                const windowId = props.windowId ?? [...this.windowsById.keys()][0];
                if (!this.windowsById.has(windowId)) throw new Error(`No window with id: ${windowId}`);
                const url = props.url ?? 'about:blank';
                if (this.failCreateUrls.has(url)) throw new Error(`Injected tabs.create failure for ${url}`);
                const tab = this.#insertTab({
                    windowId,
                    index: props.index,
                    url,
                    title: props.title ?? this.#defaultTitleForUrl(url),
                    active: props.active === true,
                    groupId: -1
                });
                if (tab.active) this.#deactivateOthers(windowId, tab.id);
                const snapshot = this.#snapshot(tab);
                this.tabsCreated.push(snapshot);
                if (typeof this.onCreatedObserver === 'function') this.onCreatedObserver(snapshot);
                // Emit onCreated synchronously inside create so tests reproduce the race where LiveTabSync sees the
                // bridge tab before SessionService receives the create result and registers its protected id.
                this.tabsEvents.onCreated.emit(snapshot);
                if (tab.active) this.tabsEvents.onActivated.emit({ tabId: tab.id, windowId });
                return this.#snapshot(tab);
            },
            update: async (tabId, properties = {}) => {
                const tab = this.tabsById.get(tabId);
                if (!tab) throw new Error(`No tab with id: ${tabId}`);
                this.tabUpdates.push({ tabId, properties: { ...properties } });
                const changed = {};
                for (const key of ['url', 'title', 'pendingUrl', 'groupId']) {
                    if (Object.prototype.hasOwnProperty.call(properties, key) && tab[key] !== properties[key]) {
                        tab[key] = properties[key];
                        changed[key] = properties[key];
                    }
                }
                if (properties.active === true) {
                    this.#deactivateOthers(tab.windowId, tab.id);
                    tab.active = true;
                    this.tabsEvents.onActivated.emit({ tabId: tab.id, windowId: tab.windowId });
                }
                if (changed.url !== undefined || changed.title !== undefined || changed.groupId !== undefined) {
                    const changeInfo = {};
                    if (changed.url !== undefined) changeInfo.url = changed.url;
                    if (changed.title !== undefined) changeInfo.title = changed.title;
                    if (changed.groupId !== undefined) changeInfo.groupId = changed.groupId;
                    this.tabsEvents.onUpdated.emit(tabId, changeInfo, this.#snapshot(tab));
                }
                return this.#snapshot(tab);
            },
            remove: async ids => {
                const idList = Array.isArray(ids) ? ids : [ids];
                for (const tabId of idList) {
                    const tab = this.tabsById.get(tabId);
                    if (!tab) throw new Error(`No tab with id: ${tabId}`);
                    if (this.failRemovesFor.has(tabId)) throw new Error(`Injected tabs.remove failure for ${tabId}`);
                    const windowId = tab.windowId;
                    const before = this.#windowTabsSorted(windowId).length;
                    this.operationLog.push({ op: 'tabs.remove', tabId, windowId });
                    this.tabsById.delete(tabId);
                    this.windowsById.get(windowId)?.tabIds.delete(tabId);
                    this.#reindexWindow(windowId);
                    const remaining = this.#windowTabsSorted(windowId);
                    this.removeLog.push({
                        tabId,
                        windowId,
                        url: tab.url,
                        before,
                        after: remaining.length,
                        remainingIds: remaining.map(entry => entry.id)
                    });
                    // Chrome emits onRemoved and destroys a window whose last tab was removed.
                    this.tabsEvents.onRemoved.emit(tabId, { windowId, isWindowClosing: false });
                    if (remaining.length === 0) {
                        this.zeroTabEvents.push({ windowId, op: 'tabs.remove', tabId });
                        this.windowsById.delete(windowId);
                    }
                }
            },
            move: async (ids, moveInfo = {}) => {
                const idList = Array.isArray(ids) ? ids : [ids];
                const moved = [];
                for (const tabId of idList) {
                    const tab = this.tabsById.get(tabId);
                    if (!tab) throw new Error(`No tab with id: ${tabId}`);
                    const sourceWindowId = tab.windowId;
                    const targetWindowId = moveInfo.windowId ?? sourceWindowId;
                    if (!this.windowsById.has(targetWindowId)) throw new Error(`No window with id: ${targetWindowId}`);
                    const sourceList = this.#windowTabsSorted(sourceWindowId);
                    const fromIndex = tab.index;
                    sourceList.splice(sourceList.findIndex(candidate => candidate.id === tabId), 1);
                    sourceList.forEach((candidate, index) => { candidate.index = index; });
                    const targetList = targetWindowId === sourceWindowId ? sourceList : this.#windowTabsSorted(targetWindowId);
                    let targetIndex = Number.isInteger(moveInfo.index) && moveInfo.index >= 0
                        ? Math.min(moveInfo.index, targetList.length)
                        : targetList.length;
                    if (targetWindowId !== sourceWindowId) {
                        this.windowsById.get(sourceWindowId)?.tabIds.delete(tabId);
                        this.windowsById.get(targetWindowId)?.tabIds.add(tabId);
                        tab.windowId = targetWindowId;
                    }
                    targetList.splice(targetIndex, 0, tab);
                    targetList.forEach((candidate, index) => { candidate.index = index; });
                    this.operationLog.push({ op: 'tabs.move', tabId, sourceWindowId, targetWindowId, fromIndex, toIndex: targetIndex });
                    // Mirror real Chrome: onMoved fires only within one window; cross-window moves deliver
                    // onDetached followed by onAttached carrying the destination window id.
                    if (targetWindowId === sourceWindowId) {
                        this.tabsEvents.onMoved.emit(tabId, { windowId: targetWindowId, fromIndex, toIndex: targetIndex });
                    } else {
                        this.tabsEvents.onDetached.emit(tabId, { oldWindowId: sourceWindowId, oldPosition: fromIndex });
                        this.tabsEvents.onAttached.emit(tabId, { newWindowId: targetWindowId, newPosition: targetIndex });
                    }
                    moved.push(this.#snapshot(tab));
                }
                return Array.isArray(ids) ? moved : moved[0];
            }
        };
        // Expose event objects as own properties of tabs for LiveTabSync.start() binding.
        Object.assign(tabs, this.tabsEvents);

        const windows = {
            getAll: async () => [...this.windowsById.values()].map(win => ({
                id: win.id,
                type: win.type,
                state: win.state,
                focused: win.focused ?? false
            })),
            create: async data => {
                const createData = structuredClone(data ?? {});
                this.windowCreateCalls.push(createData);
                const windowId = this.nextWindowId++;
                const win = { id: windowId, type: 'normal', state: createData.state ?? 'normal', focused: false, tabIds: new Set() };
                this.windowsById.set(windowId, win);
                const url = createData.url ?? 'chrome://newtab/';
                const tab = this.#insertTab({
                    windowId,
                    url,
                    title: this.#defaultTitleForUrl(url),
                    active: true,
                    groupId: -1
                });
                return { id: windowId, type: 'normal', state: win.state, tabs: [this.#snapshot(tab)] };
            },
            remove: async windowId => {
                const win = this.windowsById.get(windowId);
                if (!win) throw new Error(`No window with id: ${windowId}`);
                const closingTabIds = [...win.tabIds];
                for (const tabId of closingTabIds) this.tabsById.delete(tabId);
                this.windowsById.delete(windowId);
                this.windowRemoveCalls.push(windowId);
                // Real Chrome delivers tabs.onRemoved with isWindowClosing:true for every tab of a removed window.
                // Tests can disable this delivery to model mocks/browsers where window-close events arrive late or not at all.
                if (this.emitRemovedOnWindowClose) {
                    for (const tabId of closingTabIds) {
                        this.tabsEvents.onRemoved.emit(tabId, { windowId, isWindowClosing: true });
                    }
                }
            },
            update: async (windowId, info = {}) => {
                const win = this.windowsById.get(windowId);
                if (!win) throw new Error(`No window with id: ${windowId}`);
                if (info.state) win.state = info.state;
                if (Object.prototype.hasOwnProperty.call(info, 'focused')) win.focused = info.focused;
                this.windowUpdates.push({ windowId, properties: { ...info } });
                return { id: win.id, type: win.type, state: win.state, focused: win.focused };
            }
        };

        const tabGroups = {
            ...this.tabGroupsEvents,
            get: async groupId => {
                const group = this.groupsById.get(groupId);
                if (!group) throw new Error(`No group with id: ${groupId}`);
                return { ...group };
            },
            update: async (groupId, properties = {}) => {
                const group = this.groupsById.get(groupId);
                if (!group) throw new Error(`No group with id: ${groupId}`);
                Object.assign(group, properties);
                this.tabGroupsEvents.onUpdated.emit({ ...group });
                return { ...group };
            }
        };
        Object.assign(tabGroups, this.tabGroupsEvents);

        this.api = {
            bookmarks,
            runtime: { getURL: relativePath => `chrome-extension://${extensionId}/${String(relativePath ?? '').replace(/^\/+/, '')}` },
            storage: { local: storage },
            tabs,
            windows,
            tabGroups
        };
    }

    #snapshot(tab) {
        return { ...tab };
    }

    #defaultTitleForUrl(url) {
        if (typeof url !== 'string' || url.length === 0) return '';
        if (url.startsWith('about:blank')) return 'New Tab';
        try {
            const parsed = new URL(url);
            return parsed.pathname.length > 1 ? `Page ${parsed.pathname.slice(1)}` : `Page ${parsed.hostname}`;
        } catch {
            return url;
        }
    }

    #windowTabsSorted(windowId) {
        return [...this.tabsById.values()]
            .filter(tab => tab.windowId === windowId)
            .sort((left, right) => left.index - right.index || left.id - right.id);
    }

    #reindexWindow(windowId) {
        this.#windowTabsSorted(windowId).forEach((tab, index) => { tab.index = index; });
    }

    #deactivateOthers(windowId, exceptTabId) {
        for (const tab of this.tabsById.values()) {
            if (tab.windowId === windowId && tab.id !== exceptTabId) tab.active = false;
        }
    }

    #insertTab({ windowId, id = null, index = undefined, url = 'about:blank', title = '', active = false, groupId = -1 }) {
        if (!this.windowsById.has(windowId)) throw new Error(`No window with id: ${windowId}`);
        const windowTabs = this.#windowTabsSorted(windowId);
        const insertIndex = Number.isInteger(index)
            ? Math.max(0, Math.min(index, windowTabs.length))
            : windowTabs.length;
        const tabId = id ?? this.nextTabId++;
        this.nextTabId = Math.max(this.nextTabId, tabId + 1);
        const tab = {
            id: tabId,
            windowId,
            index: insertIndex,
            url,
            title,
            active: Boolean(active),
            groupId,
            pendingUrl: undefined
        };
        this.tabsById.set(tabId, tab);
        this.windowsById.get(windowId).tabIds.add(tabId);
        this.#reindexWindow(windowId);
        return tab;
    }

    addWindow(windowId, tabs = []) {
        const id = windowId ?? this.nextWindowId++;
        this.nextWindowId = Math.max(this.nextWindowId, id + 1);
        const win = { id, type: 'normal', state: 'normal', focused: false, tabIds: new Set() };
        this.windowsById.set(id, win);
        for (const spec of tabs) this.addTab(id, spec);
        return win;
    }

    addTab(windowId, spec = {}) {
        return this.#snapshot(this.#insertTab({
            windowId,
            id: spec.id ?? null,
            index: spec.index,
            url: spec.url ?? 'about:blank',
            title: spec.title ?? '',
            active: spec.active === true,
            groupId: spec.groupId ?? -1
        }));
    }

    setTabSilently(tabId, patch = {}) {
        const tab = this.tabsById.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        Object.assign(tab, patch);
    }

    getTabs(windowId) {
        return this.#windowTabsSorted(windowId).map(tab => this.#snapshot(tab));
    }
}

// ---------------------------------------------------------------------------
// Real-stack harness and polling helpers
// ---------------------------------------------------------------------------

const waitFor = async (condition, label = 'condition', timeoutMs = 4000) => {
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

const drainLiveQueues = async liveSync => {
    await waitFor(
        () => liveSync.windowMoveQueues.size === 0 && liveSync.tabQueues.size === 0 && liveSync.metadataQueues.size === 0,
        'LiveTabSync queues drained'
    );
    // Let any finally-block cleanup and fire-and-forget metadata writes registered by the last operation settle.
    await new Promise(resolve => setImmediate(resolve));
};

const createIntegrationHarness = async ({ chrome = null } = {}) => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 64 });
    let counter = 0;
    const repository = new LogicalRepository({
        store: driver,
        pipeline,
        cacheSize: 128,
        createUuid: () => `it-logical-${++counter}`,
        clock: () => 1700000000000 + (++counter)
    });
    await repository.init();
    const chromeMock = chrome ?? new IntegrationChrome();
    const sessionService = new SessionService({
        chrome: chromeMock.api,
        repository,
        storage: chromeMock.api.storage.local,
        createUuid: () => `it-session-${++counter}`,
        clock: () => 1700000005000 + (++counter)
    });
    await sessionService.init();
    const sentMessages = [];
    const eventBridge = new SessionEventBridge({
        repository,
        // The live-binding contract required from background wiring: a closure reading the current
        // windowToSession property so init()/restoreWorkspace rollback reassignments stay visible.
        getWindowToSession: () => sessionService.windowToSession,
        sendMessage: message => {
            sentMessages.push(structuredClone(message));
            return Promise.resolve();
        },
        chrome: chromeMock.api
    });
    sessionService.setEventBridge(eventBridge);
    const liveSync = new LiveTabSync({
        chrome: chromeMock.api,
        repository,
        getWindowSession: windowId => sessionService.getWindowSession(windowId),
        sessionService,
        clock: () => 1700000009000 + (++counter),
        ungroupSettleMs: 0,
        mountTokenTimeoutMs: 100
    });
    sessionService.setLiveSync(liveSync);
    eventBridge.start();
    liveSync.start();
    return {
        driver,
        pipeline,
        repository,
        chromeMock,
        chrome: chromeMock.api,
        sessionService,
        service: sessionService,
        eventBridge,
        liveSync,
        sentMessages
    };
};

const createLogicalTab = async (repository, sessionId, url, title, containerId = sessionId) => {
    const receipt = await repository.createTab({ sessionId, containerId, url, title });
    await receipt.materialized;
    return receipt.value;
};

const readAllNodes = async repository => {
    await repository.materializePending();
    return repository.store.readAll('nodes');
};

const readAllLiveLinks = async repository => {
    await repository.materializePending();
    return repository.store.readAll('liveLinks');
};

// Shared setup for switchSession integration scenarios: session A has three live native tabs imported into the
// logical store; session B has two saved unmounted logical tabs with B2 as lastActiveLogicalId target.
const setupSwitchScenario = async () => {
    const harness = await createIntegrationHarness();
    const { repository, chromeMock, sessionService, liveSync } = harness;
    const sessionA = await sessionService.createSession({ name: 'Integration A' });
    const sessionB = await sessionService.createSession({ name: 'Integration B' });
    const b1 = await createLogicalTab(repository, sessionB.sessionId, 'https://b-one.test/', 'B One');
    const b2 = await createLogicalTab(repository, sessionB.sessionId, 'https://b-two.test/', 'B Two');
    const lastActiveReceipt = await repository.updateSessionMeta(sessionB.sessionId, { lastActiveLogicalId: b2.logicalId });
    await lastActiveReceipt.materialized;
    chromeMock.addWindow(1, [
        { id: 1101, url: 'https://a-one.test/', title: 'A One', active: true },
        { id: 1102, url: 'https://a-two.test/', title: 'A Two' },
        { id: 1103, url: 'https://a-three.test/', title: 'A Three' }
    ]);
    await sessionService.bindWindowToSession(1, sessionA.sessionId);
    await repository.materializePending();
    await drainLiveQueues(liveSync);
    const aNodes = (await readAllNodes(repository)).filter(node => node.sessionId === sessionA.sessionId);
    assert.equal(aNodes.length, 3, 'binding must import the three source tabs into session A');
    return { ...harness, sessionA, sessionB, b1, b2, aNodes };
};

// ---------------------------------------------------------------------------
// A. Strict unmount checkpoint against real commitLiveMetadataCheckpoint
// ---------------------------------------------------------------------------

test('A1: real commitLiveMetadataCheckpoint journals unmountPending before tabs.remove and unmount does not wait for materialization', async () => {
    const harness = await createIntegrationHarness();
    const { driver, pipeline, repository, chromeMock, sessionService, liveSync } = harness;
    const session = await sessionService.createSession({ name: 'Strict Unmount' });
    chromeMock.addWindow(1, [{ id: 5001, url: 'https://strict-initial.test/', title: 'Strict initial', active: true }]);
    await sessionService.bindWindowToSession(1, session.sessionId);
    const logicalId = repository.liveByNativeTabId.get(5001);
    assert.ok(logicalId, 'bound native tab must have a logical attachment');
    assert.equal(repository.supportsStrictUnmountCheckpoint, true);
    assert.equal(typeof repository.commitLiveMetadataCheckpoint, 'function');
    // Native facts change without an onUpdated event so only the unmount pre-close re-read captures them.
    chromeMock.setTabSilently(5001, { url: 'https://strict-final.test/page', title: 'Strict final' });
    await repository.materializePending();
    assert.equal(pipeline.getPendingCount(), 0, 'all earlier writes must be materialized before gating the checkpoint');

    const order = [];
    let materializedObserved = false;
    let checkpointCalls = 0;
    const originalCheckpoint = repository.commitLiveMetadataCheckpoint.bind(repository);
    repository.commitLiveMetadataCheckpoint = async (links, metadata) => {
        checkpointCalls += 1;
        order.push('checkpoint-planned');
        const receipt = await originalCheckpoint(links, metadata);
        assert.equal(receipt.seq > 0, true);
        // Attach observers to the real receipt promises without stubbing the checkpoint implementation.
        const durable = receipt.durable.then(() => { order.push('journal-durable'); });
        const materialized = receipt.materialized.then(() => {
            materializedObserved = true;
            order.push('materialized');
        });
        return { ...receipt, durable, materialized };
    };
    const originalDetach = repository.detachLive.bind(repository);
    repository.detachLive = async (...args) => {
        order.push('link-detached');
        return originalDetach(...args);
    };

    let releaseMaterialization;
    const materializationGate = new Promise(resolve => { releaseMaterialization = resolve; });
    let gateArmed = true;
    driver.beforeTransaction = async info => {
        // Pause only the materialization transaction (the checkpoint write set touches liveLinks/nodes/exportOutbox);
        // the strict journal write itself is an opJournal+meta transaction that must pass unblocked.
        if (gateArmed && info.mode === 'readwrite' && info.storeNames.includes('liveLinks')) {
            gateArmed = false;
            await materializationGate;
        }
    };

    let materializedAtRemove = null;
    let journalWritesAtRemove = [];
    let committedLinkAtRemove = null;
    const originalRemove = chromeMock.api.tabs.remove;
    chromeMock.api.tabs.remove = async ids => {
        order.push('native-tabs-remove');
        materializedAtRemove = materializedObserved;
        journalWritesAtRemove = (await driver.readAll('opJournal')).flatMap(row => row.writes ?? []);
        committedLinkAtRemove = await driver.read('liveLinks', 5001);
        try {
            return await originalRemove.call(chromeMock.api.tabs, ids);
        } finally {
            releaseMaterialization();
        }
    };

    let result;
    let timeoutTimer = null;
    try {
        result = await Promise.race([
            liveSync.unmountLogicalIds([logicalId]),
            new Promise((_, reject) => {
                timeoutTimer = setTimeout(() => reject(new Error('unmount waited for materialized materialization')), 3000);
            })
        ]);
    } finally {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        releaseMaterialization();
        chromeMock.api.tabs.remove = originalRemove;
    }

    assert.deepEqual(result, { unmountedIds: [logicalId], failedIds: [] });
    assert.equal(checkpointCalls, 1, 'LiveTabSync must select the single real commitLiveMetadataCheckpoint path');
    assert.equal(materializedAtRemove, false, 'tabs.remove must run while checkpoint materialization is still pending');
    assert.equal(materializedObserved, true, 'materialization must resolve afterwards');
    assert.ok(order.indexOf('checkpoint-planned') < order.indexOf('journal-durable'));
    assert.ok(order.indexOf('journal-durable') < order.indexOf('native-tabs-remove'));
    assert.ok(order.indexOf('native-tabs-remove') < order.indexOf('link-detached'));
    assert.ok(order.indexOf('native-tabs-remove') < order.indexOf('materialized'));

    // The durable strict journal row itself carries the latest node metadata and unmountPending:true on liveLinks,
    // while the committed liveLinks row is still untouched because materialization is gated.
    const linkWrite = journalWritesAtRemove.find(write => write.store === 'liveLinks' && write.key === 5001);
    assert.equal(linkWrite?.op, 'put');
    assert.equal(linkWrite?.value?.unmountPending, true, 'unmountPending:true must be part of the strict checkpoint write set');
    assert.equal(linkWrite?.value?.logicalId, logicalId);
    const nodeWrite = journalWritesAtRemove.find(write => write.store === 'nodes' && write.key === logicalId);
    assert.equal(nodeWrite?.value?.url, 'https://strict-final.test/page');
    assert.equal(nodeWrite?.value?.title, 'Strict final');
    assert.notEqual(committedLinkAtRemove?.unmountPending, true, 'materialization must not have committed before tabs.remove');

    const nodes = await readAllNodes(repository);
    const links = await readAllLiveLinks(repository);
    assert.equal(nodes.length, 1, 'logical node must remain after unmount');
    assert.equal(nodes[0].url, 'https://strict-final.test/page');
    assert.equal(nodes[0].title, 'Strict final');
    assert.equal(links.length, 0, 'liveLink must be detached after native closure');
    assert.equal(chromeMock.getTabs(1).length, 0);
});

test('A2: failed native close clears unmountPending immediately through real clearUnmountPending and preserves the surviving link', async () => {
    const harness = await createIntegrationHarness();
    const { repository, chromeMock, sessionService, liveSync } = harness;
    const session = await sessionService.createSession({ name: 'Failed Unmount' });
    chromeMock.addWindow(1, [{ id: 5002, url: 'https://fail-initial.test/', title: 'Fail initial', active: true }]);
    await sessionService.bindWindowToSession(1, session.sessionId);
    const logicalId = repository.liveByNativeTabId.get(5002);
    assert.ok(logicalId);
    chromeMock.setTabSilently(5002, { url: 'https://fail-final.test/page', title: 'Fail final' });
    await repository.materializePending();

    const clearCalls = [];
    const originalClear = repository.clearUnmountPending.bind(repository);
    repository.clearUnmountPending = async nativeTabIds => {
        clearCalls.push([...nativeTabIds]);
        return originalClear(nativeTabIds);
    };
    chromeMock.failRemovesFor.add(5002);

    const result = await liveSync.unmountLogicalIds([logicalId]);

    assert.deepEqual(result, { unmountedIds: [], failedIds: [logicalId] });
    assert.ok(clearCalls.some(ids => ids.includes(5002)), 'failed-unmount repair must call real clearUnmountPending for the surviving native tab');
    const links = await readAllLiveLinks(repository);
    assert.equal(links.length, 1, 'surviving native tab must keep its live link');
    assert.equal(links[0].nativeTabId, 5002);
    assert.equal(links[0].logicalId, logicalId);
    assert.equal(links[0].unmountPending, false, 'surviving link must not stay marked unmountPending after close failure');
    const nodes = await readAllNodes(repository);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].url, 'https://fail-final.test/page');
    assert.equal(nodes[0].title, 'Fail final');
    assert.equal(chromeMock.getTabs(1).length, 1);

    // A later unrelated sync must attach the surviving tab without creating a duplicate logical node.
    chromeMock.failRemovesFor.clear();
    const syncResult = await liveSync.syncWindowToSession(1, session.sessionId);
    assert.equal(syncResult.attached, 1);
    assert.equal(syncResult.created, 0);
    const afterSyncNodes = await readAllNodes(repository);
    const afterSyncLinks = await readAllLiveLinks(repository);
    assert.equal(afterSyncNodes.length, 1);
    assert.equal(afterSyncLinks.length, 1);
    assert.equal(afterSyncLinks[0].logicalId, logicalId);
    assert.equal(afterSyncLinks[0].unmountPending, false);
});

// ---------------------------------------------------------------------------
// B. Startup unmountPending reconciliation with real repository
// ---------------------------------------------------------------------------

test('B: startup syncWindowToSession clears unmountPending only for surviving open tabs and removes stale links without recreating nodes', async () => {
    const chromeMock = new IntegrationChrome();
    chromeMock.addWindow(1, [{ id: 6001, url: 'https://surviving.test/', title: 'Surviving', active: true }]);
    const harness = await createIntegrationHarness({ chrome: chromeMock });
    const { repository, sessionService, liveSync } = harness;
    const session = await sessionService.createSession({ name: 'Startup Recovery' });
    const survivingNode = await createLogicalTab(repository, session.sessionId, 'https://surviving.test/', 'Surviving');
    const missingNode = await createLogicalTab(repository, session.sessionId, 'https://missing.test/', 'Missing');

    const attachSurviving = await repository.attachLive({
        nativeTabId: 6001,
        windowId: 1,
        groupId: -1,
        index: 0,
        url: 'https://surviving.test/',
        title: 'Surviving'
    }, survivingNode.logicalId);
    await attachSurviving.materialized;
    const attachMissing = await repository.attachLive({
        nativeTabId: 6002,
        windowId: 1,
        groupId: -1,
        index: 1,
        url: 'https://missing.test/',
        title: 'Missing'
    }, missingNode.logicalId);
    await attachMissing.materialized;
    // Mark both links as interrupted unmounts through the real repository write path.
    const markSurviving = await repository.updateTabMetadata(survivingNode.logicalId, { url: 'https://surviving.test/', title: 'Surviving' }, { strict: true, unmountPending: true });
    await markSurviving.materialized;
    const markMissing = await repository.updateTabMetadata(missingNode.logicalId, { url: 'https://missing.test/', title: 'Missing' }, { strict: true, unmountPending: true });
    await markMissing.materialized;
    const seededLinks = await readAllLiveLinks(repository);
    assert.equal(seededLinks.length, 2);
    assert.ok(seededLinks.every(link => link.unmountPending === true), 'both seeded links must start unmountPending:true');

    const clearCalls = [];
    const originalClear = repository.clearUnmountPending.bind(repository);
    repository.clearUnmountPending = async nativeTabIds => {
        clearCalls.push([...nativeTabIds]);
        return originalClear(nativeTabIds);
    };

    // Startup reconciliation: syncWindowToSession runs after listeners start. Native tab 6001 exists, 6002 does not.
    const result = await liveSync.syncWindowToSession(1, session.sessionId);

    assert.equal(result.attached, 1);
    assert.equal(result.created, 0);
    assert.ok(clearCalls.some(ids => ids.includes(6001)), 'surviving open tab must have unmountPending cleared');
    assert.ok(clearCalls.every(ids => !ids.includes(6002)), 'missing tab must never be passed to clearUnmountPending');
    const links = await readAllLiveLinks(repository);
    assert.equal(links.length, 1, 'stale link for the non-existent native tab must be removed');
    assert.equal(links[0].nativeTabId, 6001);
    assert.equal(links[0].logicalId, survivingNode.logicalId);
    assert.equal(links[0].unmountPending, false, 'surviving link must be attached and not marked pending');
    assert.equal(repository.liveByNativeTabId.get(6001), survivingNode.logicalId);
    assert.equal(repository.liveByNativeTabId.get(6002), undefined);
    const nodes = await readAllNodes(repository);
    assert.equal(nodes.length, 2, 'both logical records must survive startup recovery');
    assert.ok(nodes.some(node => node.logicalId === missingNode.logicalId && node.url === 'https://missing.test/'), 'unmounted logical tab must stay saved with its URL');
    assert.equal(nodes.filter(node => node.url === 'https://surviving.test/').length, 1);
    assert.equal(nodes.filter(node => node.url === 'https://missing.test/').length, 1);
});

// ---------------------------------------------------------------------------
// C. switchSession + real LiveTabSync + real repository + real native mock
// ---------------------------------------------------------------------------

test('C1: switchSession keeps the bridge internal, unmounts source via real LiveTabSync, routes deltas to the new binding, mounts the target, and never drops to zero tabs', async () => {
    const scenario = await setupSwitchScenario();
    const {
        repository, chromeMock, sessionService, liveSync, eventBridge, sentMessages, sessionA, sessionB, b1, b2, aNodes
    } = scenario;
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');
    const aNodeIds = aNodes.map(node => node.logicalId);
    const aNodeUrls = aNodes.map(node => node.url).sort();

    const unmountObservations = [];
    const originalUnmount = liveSync.unmountLogicalIds.bind(liveSync);
    liveSync.unmountLogicalIds = async logicalIds => {
        const bridgeTab = chromeMock.getTabs(1).find(tab => tab.url === bridgeUrl) ?? null;
        unmountObservations.push({
            ids: [...logicalIds],
            windowTabIds: chromeMock.getTabs(1).map(tab => tab.id),
            bridgeTabId: bridgeTab?.id ?? null,
            bridgeInternalLive: bridgeTab ? liveSync.isInternalTab(bridgeTab) : false,
            bridgeProtectedService: bridgeTab ? sessionService.isProtectedBridgeTab(bridgeTab) : false,
            protectedService: [...sessionService.protectedBridgeTabIds],
            protectedLive: [...liveSync.protectedTabIds]
        });
        return originalUnmount(logicalIds);
    };
    const createdObservations = [];
    chromeMock.onCreatedObserver = tab => {
        if (tab.url === bridgeUrl) {
            createdObservations.push({
                tabId: tab.id,
                internalLiveAtCreated: liveSync.isInternalTab(tab),
                protectedAtCreated: sessionService.isProtectedBridgeTab(tab.id)
            });
        }
    };

    sentMessages.length = 0;
    const result = await sessionService.switchSession(1, sessionB.sessionId);
    await drainLiveQueues(liveSync);
    await repository.materializePending();

    // Bridge classification from the onCreated moment and protection while the switch unmounts source tabs.
    assert.equal(createdObservations.length, 1, 'exactly one bridge tab must be created');
    assert.equal(createdObservations[0].internalLiveAtCreated, true, 'LiveTabSync must classify the bridge internal at onCreated receipt before addProtectedTabId');
    assert.equal(unmountObservations.length, 1);
    assert.equal(unmountObservations[0].bridgeInternalLive, true);
    assert.equal(unmountObservations[0].bridgeProtectedService, true);
    assert.ok(unmountObservations[0].protectedService.includes(unmountObservations[0].bridgeTabId));
    assert.ok(unmountObservations[0].protectedLive.includes(unmountObservations[0].bridgeTabId));
    assert.equal(unmountObservations[0].windowTabIds.includes(unmountObservations[0].bridgeTabId), true);
    assert.equal(unmountObservations[0].ids.length, 3);
    assert.deepEqual([...unmountObservations[0].ids].sort(), [...aNodeIds].sort(), 'unmountLogicalIds must receive exactly session A logical ids');
    assert.ok(!unmountObservations[0].ids.includes(unmountObservations[0].bridgeTabId), 'protected bridge native id must never be passed to unmountLogicalIds');

    // Session A logical records remain intact with URLs and counters; native links are detached after close.
    const nodesAfter = await readAllNodes(repository);
    const sessionANodes = nodesAfter.filter(node => node.sessionId === sessionA.sessionId);
    assert.equal(sessionANodes.length, 3);
    assert.deepEqual(sessionANodes.map(node => node.url).sort(), aNodeUrls);
    const sessionARecord = await repository.getSession(sessionA.sessionId);
    assert.equal(sessionARecord.logicalTabCount, 3);
    const linksAfter = await readAllLiveLinks(repository);
    assert.equal(linksAfter.some(link => link.sessionId === sessionA.sessionId), false, 'unmounted source links must be detached');
    assert.equal(linksAfter.some(link => link.nativeTabId === result.bridgeTabId), false, 'bridge tab must never acquire a live link');
    assert.equal(nodesAfter.some(node => /mru\/popup\.html/.test(node.url ?? '')), false, 'bridge URL must never be imported as a logical node');

    // Binding moved to session B in service memory, storage, and the live event bridge closure.
    assert.equal(result.sessionId, sessionB.sessionId);
    assert.equal(result.previousSessionId, sessionA.sessionId);
    assert.equal(sessionService.getWindowSession(1), sessionB.sessionId);
    assert.equal(sessionService.windowToSession['1'], sessionB.sessionId);
    assert.equal(chromeMock.storageData.windowToSession['1'], sessionB.sessionId);
    assert.equal((await repository.getSession(sessionB.sessionId)).lastBoundWindowId, 1);
    assert.equal(sentMessages.some(message => message.type === 'SESSION_META' && message.windowId === 1 && message.sessionId === sessionB.sessionId), true);

    // Live delta routing: window 1 now receives session B deltas and no delta for session A.
    sentMessages.length = 0;
    const updateB = await repository.updateTabMetadata(b1.logicalId, { title: 'B One Updated' });
    await updateB.materialized;
    assert.ok(sentMessages.some(message => message.type === 'LOGICAL_NODES_CHANGED'
        && message.windowId === 1
        && message.sessionId === sessionB.sessionId
        && message.upserts.some(entry => entry.logicalId === b1.logicalId)), 'session B upsert must route to window 1');
    assert.equal(sentMessages.some(message => message.sessionId === sessionA.sessionId), false, 'session A updates must not route to window 1 anymore');

    sentMessages.length = 0;
    const updateA = await repository.updateTabMetadata(aNodeIds[0], { title: 'A One Updated' });
    await updateA.materialized;
    assert.equal(sentMessages.some(message => message.type === 'LOGICAL_NODES_CHANGED' && message.sessionId === sessionA.sessionId), false, 'no window is bound to session A so its delta must not be routed');

    // Target mount: exact logical id attached with windowId 1 and sessionId B.
    assert.equal(result.mountedLogicalId, b2.logicalId);
    const targetLinks = linksAfter.filter(link => link.logicalId === b2.logicalId);
    assert.equal(targetLinks.length, 1);
    assert.equal(targetLinks[0].windowId, 1);
    assert.equal(targetLinks[0].sessionId, sessionB.sessionId);
    assert.equal(targetLinks[0].unmountPending, false);
    assert.equal(linksAfter.some(link => link.logicalId === b1.logicalId), false, 'session B first saved tab must remain unmounted');
    const targetTab = chromeMock.getTabs(1).find(tab => tab.id === targetLinks[0].nativeTabId);
    assert.equal(targetTab?.url, 'https://b-two.test/');
    const sessionBNodes = nodesAfter.filter(node => node.sessionId === sessionB.sessionId);
    assert.equal(sessionBNodes.length, 2);
    assert.deepEqual(sessionBNodes.map(node => node.url).sort(), ['https://b-one.test/', 'https://b-two.test/']);

    // Bridge closed and released in both protection sets.
    assert.equal(result.bridgeClosed, true);
    assert.equal(chromeMock.getTabs(1).some(tab => tab.url === bridgeUrl), false);
    assert.equal(chromeMock.getTabs(1).length, 1);
    assert.equal(sessionService.protectedBridgeTabIds.size, 0);
    assert.equal(liveSync.protectedTabIds.size, 0);
    assert.equal(sessionService.isProtectedBridgeTab(result.bridgeTabId), false);
    assert.equal(liveSync.isProtectedTabId(result.bridgeTabId), false);

    // Window 1 never dropped to zero native tabs at any removal point.
    assert.deepEqual(chromeMock.zeroTabEvents, []);
    assert.ok(chromeMock.removeLog.length >= 4, 'expected source unmount removes plus bridge close');
    for (const entry of chromeMock.removeLog) {
        assert.ok(entry.before >= 2, `tabs.remove(${entry.tabId}) must never be issued on the last native tab (before=${entry.before})`);
        assert.ok(entry.after >= 1, `window 1 must retain at least one native tab after tabs.remove(${entry.tabId})`);
        assert.equal(entry.windowId, 1);
    }
    assert.equal(chromeMock.bookmarkAccessCount, 0, 'switch logical hot path must not touch chrome.bookmarks');
});

test('C2: failed target mount keeps the protected bridge survivor and restores session A binding, then retry reuses and closes the bridge', async () => {
    const scenario = await setupSwitchScenario();
    const { repository, chromeMock, sessionService, liveSync, sessionA, sessionB, b1, b2, aNodes } = scenario;
    const bridgeUrl = chromeMock.api.runtime.getURL('mru/popup.html?bridge=workspace');
    const aNodeIds = aNodes.map(node => node.logicalId);
    const aNodeUrls = aNodes.map(node => node.url).sort();
    chromeMock.failCreateUrls.add('https://b-two.test/');

    await assert.rejects(
        () => sessionService.switchSession(1, sessionB.sessionId),
        /Injected tabs\.create failure for https:\/\/b-two\.test\//
    );
    await drainLiveQueues(liveSync);
    await repository.materializePending();

    // Protected bridge survivor remains the only native tab and keeps protection in both trackers.
    assert.equal(chromeMock.windowsById.has(1), true, 'window 1 must stay alive through the protected bridge');
    const tabsAfterFailure = chromeMock.getTabs(1);
    assert.equal(tabsAfterFailure.length, 1);
    const survivor = tabsAfterFailure[0];
    assert.equal(survivor.url, bridgeUrl);
    assert.equal(sessionService.protectedBridgeTabIds.has(survivor.id), true);
    assert.equal(liveSync.protectedTabIds.has(survivor.id), true);
    assert.equal(sessionService.isProtectedBridgeTab(survivor.id), true);
    assert.equal(liveSync.isInternalTab(survivor), true);

    // Session A binding restored consistently in memory, storage, and session metadata.
    assert.equal(sessionService.getWindowSession(1), sessionA.sessionId);
    assert.equal(sessionService.windowToSession['1'], sessionA.sessionId);
    assert.equal(chromeMock.storageData.windowToSession['1'], sessionA.sessionId);
    assert.equal((await repository.getSession(sessionA.sessionId)).lastBoundWindowId, 1);
    assert.equal((await repository.getSession(sessionB.sessionId)).lastBoundWindowId, null);

    // Prior session A logical records are not wiped; B saved tabs remain and nothing was mounted for B.
    const nodesAfterFailure = await readAllNodes(repository);
    const sessionANodesAfter = nodesAfterFailure.filter(node => node.sessionId === sessionA.sessionId);
    assert.equal(sessionANodesAfter.length, 3);
    assert.deepEqual(sessionANodesAfter.map(node => node.url).sort(), aNodeUrls);
    assert.equal((await repository.getSession(sessionA.sessionId)).logicalTabCount, 3);
    const sessionBNodesAfter = nodesAfterFailure.filter(node => node.sessionId === sessionB.sessionId);
    assert.equal(sessionBNodesAfter.length, 2);
    assert.equal(nodesAfterFailure.some(node => /mru\/popup\.html/.test(node.url ?? '')), false);
    const linksAfterFailure = await readAllLiveLinks(repository);
    assert.equal(linksAfterFailure.some(link => link.logicalId === b2.logicalId), false, 'failed mount must not attach the target logical tab');
    assert.equal(linksAfterFailure.some(link => link.nativeTabId === survivor.id), false);
    assert.equal(chromeMock.getTabs(1).some(tab => tab.url === 'https://b-two.test/'), false);
    assert.deepEqual(chromeMock.zeroTabEvents, []);

    // Clear the injected failure and retry: the retained bridge is reused and then closed with protection released.
    chromeMock.failCreateUrls.clear();
    const retry = await sessionService.switchSession(1, sessionB.sessionId);
    await drainLiveQueues(liveSync);
    await repository.materializePending();

    assert.equal(retry.sessionId, sessionB.sessionId);
    assert.equal(retry.previousSessionId, sessionA.sessionId);
    assert.equal(retry.bridgeTabId, survivor.id, 'retained bridge must be reused on retry');
    assert.equal(retry.bridgeClosed, true);
    assert.equal(retry.mountedLogicalId, b2.logicalId);
    const finalTabs = chromeMock.getTabs(1);
    assert.equal(finalTabs.length, 1);
    assert.ok(finalTabs.some(tab => tab.url === 'https://b-two.test/'));
    assert.equal(finalTabs.some(tab => tab.url === bridgeUrl), false);
    assert.equal(sessionService.protectedBridgeTabIds.size, 0);
    assert.equal(liveSync.protectedTabIds.size, 0);
    assert.equal(sessionService.getWindowSession(1), sessionB.sessionId);
    const finalLinks = await readAllLiveLinks(repository);
    const targetLinks = finalLinks.filter(link => link.logicalId === b2.logicalId);
    assert.equal(targetLinks.length, 1);
    assert.equal(targetLinks[0].windowId, 1);
    assert.equal(targetLinks[0].sessionId, sessionB.sessionId);
    const finalNodes = await readAllNodes(repository);
    assert.equal(finalNodes.filter(node => node.sessionId === sessionA.sessionId).length, 3);
    assert.equal(finalNodes.filter(node => node.sessionId === sessionB.sessionId).length, 2);
    assert.equal(finalNodes.some(node => node.logicalId === aNodeIds[0]), true);
    assert.equal(finalNodes.some(node => node.logicalId === b1.logicalId), true);
    assert.deepEqual(chromeMock.zeroTabEvents, []);
    for (const entry of chromeMock.removeLog) {
        assert.ok(entry.before >= 2, `tabs.remove(${entry.tabId}) must never target the last native tab`);
        assert.ok(entry.after >= 1);
    }
    assert.equal(chromeMock.bookmarkAccessCount, 0);
});

// ---------------------------------------------------------------------------
// D. Cross-session native move vs SessionService binding ordering
// ---------------------------------------------------------------------------

test('D: cross-session native move migrates the logical node and routes destination move + source crossSessionMoveOut deltas through the live windowToSession closure', async () => {
    const harness = await createIntegrationHarness();
    const { repository, chromeMock, sessionService, liveSync, eventBridge, sentMessages } = harness;
    const sessionA = await sessionService.createSession({ name: 'Move A' });
    const sessionB = await sessionService.createSession({ name: 'Move B' });
    chromeMock.addWindow(1, [
        { id: 2101, url: 'https://move-a.test/', title: 'Move A Tab', active: true },
        { id: 2102, url: 'https://stay-a.test/', title: 'Stay A' }
    ]);
    chromeMock.addWindow(2, [{ id: 2201, url: 'https://b-home.test/', title: 'B Home', active: true }]);
    await sessionService.bindWindowToSession(1, sessionA.sessionId);
    await sessionService.bindWindowToSession(2, sessionB.sessionId);
    await repository.materializePending();
    await drainLiveQueues(liveSync);

    const movingLogicalId = repository.liveByNativeTabId.get(2101);
    const stayingLogicalId = repository.liveByNativeTabId.get(2102);
    const bHomeLogicalId = repository.liveByNativeTabId.get(2201);
    assert.ok(movingLogicalId && stayingLogicalId && bHomeLogicalId);
    assert.equal(sessionService.getWindowSession(1), sessionA.sessionId);
    assert.equal(sessionService.getWindowSession(2), sessionB.sessionId);
    assert.equal(liveSync.getWindowSession(1), sessionService.getWindowSession(1));
    assert.equal(liveSync.getWindowSession(2), sessionService.getWindowSession(2));

    // Prove the bridge closure tracks reassignments: SessionService.init() replaces windowToSession with a new object.
    const mapBeforeInit = sessionService.windowToSession;
    await sessionService.init();
    assert.notEqual(sessionService.windowToSession, mapBeforeInit, 'init must reassign windowToSession');
    assert.equal(eventBridge.getWindowToSession(), sessionService.windowToSession);
    assert.equal(eventBridge.getWindowToSession()['1'], sessionA.sessionId);
    assert.equal(eventBridge.getWindowToSession()['2'], sessionB.sessionId);
    assert.equal(sessionService.getWindowSession(2), sessionB.sessionId);
    assert.equal(liveSync.getWindowSession(2), sessionB.sessionId);

    sentMessages.length = 0;
    await chromeMock.api.tabs.move(2101, { windowId: 2, index: 1 });

    await waitFor(async () => {
        const node = await repository.getNode(movingLogicalId);
        const links = await repository.getLiveLinksForLogical(movingLogicalId);
        return node?.sessionId === sessionB.sessionId
            && node?.containerId === sessionB.sessionId
            && links.some(link => link.windowId === 2 && link.sessionId === sessionB.sessionId);
    }, 'moved native tab migrated into destination session B', 5000);
    await drainLiveQueues(liveSync);
    await repository.materializePending();

    // Logical node migrated into session B with no duplicate left in session A.
    const movedNode = await repository.getNode(movingLogicalId);
    assert.equal(movedNode.sessionId, sessionB.sessionId);
    assert.equal(movedNode.containerId, sessionB.sessionId);
    assert.equal(movedNode.url, 'https://move-a.test/');
    const nodes = await readAllNodes(repository);
    assert.equal(nodes.length, 3, 'move must not duplicate the logical record');
    const sessionANodes = nodes.filter(node => node.sessionId === sessionA.sessionId);
    const sessionBNodes = nodes.filter(node => node.sessionId === sessionB.sessionId);
    assert.deepEqual(sessionANodes.map(node => node.logicalId), [stayingLogicalId]);
    assert.deepEqual(sessionBNodes.map(node => node.logicalId).sort(), [bHomeLogicalId, movingLogicalId].sort());

    // liveLinks row follows the native window and destination session.
    const links = await readAllLiveLinks(repository);
    const movingLink = links.find(link => link.nativeTabId === 2101);
    assert.equal(movingLink.logicalId, movingLogicalId);
    assert.equal(movingLink.windowId, 2);
    assert.equal(movingLink.sessionId, sessionB.sessionId);
    assert.equal(repository.liveByNativeTabId.get(2101), movingLogicalId);
    assert.equal(chromeMock.getTabs(1).some(tab => tab.id === 2101), false);
    assert.equal(chromeMock.getTabs(2).some(tab => tab.id === 2101), true);

    // Window bindings are untouched by a native move and remain visible in both service and liveSync lookup paths.
    assert.equal(sessionService.getWindowSession(1), sessionA.sessionId);
    assert.equal(sessionService.getWindowSession(2), sessionB.sessionId);
    assert.equal(liveSync.getWindowSession(1), sessionA.sessionId);
    assert.equal(liveSync.getWindowSession(2), sessionB.sessionId);
    assert.equal(sessionService.windowToSession['1'], sessionA.sessionId);
    assert.equal(sessionService.windowToSession['2'], sessionB.sessionId);
    assert.equal(chromeMock.storageData.windowToSession['1'], sessionA.sessionId);
    assert.equal(chromeMock.storageData.windowToSession['2'], sessionB.sessionId);

    // Event bridge routing: destination window 2 receives moved/upsert; old-session window 1 receives crossSessionMoveOut removal.
    const destinationMessage = sentMessages.find(message => message.type === 'LOGICAL_NODES_CHANGED'
        && message.windowId === 2
        && message.sessionId === sessionB.sessionId
        && message.moved.some(entry => entry.logicalId === movingLogicalId));
    assert.ok(destinationMessage, 'destination window 2 must receive a moved delta for the migrated logical tab');
    assert.ok(destinationMessage.upserts.some(entry => entry.logicalId === movingLogicalId), 'destination delta must include the migrated node as an upsert');
    assert.equal(destinationMessage.moved.find(entry => entry.logicalId === movingLogicalId).containerId, sessionB.sessionId);
    const sourceMessage = sentMessages.find(message => message.type === 'LOGICAL_NODES_CHANGED'
        && message.windowId === 1
        && message.sessionId === sessionA.sessionId
        && message.crossSessionMoveOut === true);
    assert.ok(sourceMessage, 'source window 1 must receive a crossSessionMoveOut removal delta');
    assert.deepEqual(sourceMessage.moved, []);
    assert.deepEqual(sourceMessage.upserts, []);
    assert.ok(sourceMessage.deleted.some(entry => entry.logicalId === movingLogicalId));
    assert.equal(sentMessages.some(message => message.type === 'LOGICAL_NODES_CHANGED'
        && message.windowId === 2
        && message.sessionId === sessionA.sessionId), false, 'session A must not be routed to window 2');
    assert.equal(sentMessages.some(message => message.type === 'LOGICAL_NODES_CHANGED'
        && message.windowId === 1
        && message.sessionId === sessionB.sessionId), false, 'session B must not be routed to window 1');
    assert.equal(chromeMock.bookmarkAccessCount, 0);
});

// ---------------------------------------------------------------------------
// E. Workspace restore with live candidate attachments in old windows (cross-lane B1 witness)
// ---------------------------------------------------------------------------

const setupRestoreWitness = async ({ emitRemovedOnWindowClose }) => {
    const chromeMock = new IntegrationChrome({ emitRemovedOnWindowClose });
    const harness = await createIntegrationHarness({ chrome: chromeMock });
    const { repository, sessionService, liveSync } = harness;
    const sessionA = await sessionService.createSession({ name: 'Restore Witness A' });
    const sessionB = await sessionService.createSession({ name: 'Restore Witness B' });
    chromeMock.addWindow(1, [
        { id: 7101, url: 'https://restore-a-candidate.test/', title: 'Restore A Candidate', active: true },
        { id: 7102, url: 'https://restore-a-other.test/', title: 'Restore A Other' }
    ]);
    chromeMock.addWindow(2, [
        { id: 7201, url: 'https://restore-b.test/', title: 'Restore B', active: true }
    ]);
    await sessionService.bindWindowToSession(1, sessionA.sessionId);
    await sessionService.bindWindowToSession(2, sessionB.sessionId);
    await repository.materializePending();
    await drainLiveQueues(liveSync);
    const candidateAId = repository.liveByNativeTabId.get(7101);
    const candidateBId = repository.liveByNativeTabId.get(7201);
    assert.ok(candidateAId && candidateBId, 'old windows must own live candidate attachments before restore');
    const activeA = await repository.updateSessionMeta(sessionA.sessionId, { lastActiveLogicalId: candidateAId });
    await activeA.materialized;
    const activeB = await repository.updateSessionMeta(sessionB.sessionId, { lastActiveLogicalId: candidateBId });
    await activeB.materialized;
    const candidateA = await repository.getNode(candidateAId);
    const candidateB = await repository.getNode(candidateBId);
    return { ...harness, sessionA, sessionB, candidateA, candidateB };
};

const assertRestoreWitness = async ({ emitRemovedOnWindowClose }) => {
    const setup = await setupRestoreWitness({ emitRemovedOnWindowClose });
    const { chromeMock, repository, sessionService, liveSync, sessionA, sessionB, candidateA, candidateB } = setup;
    const snapshot = {
        id: `restore-witness-${emitRemovedOnWindowClose ? 'events' : 'no-events'}`,
        timestamp: 1,
        sessions: [
            { sessionId: sessionA.sessionId, windowId: 1, state: 'normal' },
            { sessionId: sessionB.sessionId, windowId: 2, state: 'normal' }
        ]
    };
    const result = await sessionService.restoreWorkspace(snapshot, { closeOldWindows: true });
    await drainLiveQueues(liveSync);
    await repository.materializePending();
    const replacementA = result.restored.find(entry => entry.sessionId === sessionA.sessionId);
    const replacementB = result.restored.find(entry => entry.sessionId === sessionB.sessionId);
    assert.ok(replacementA && replacementB);
    assert.equal(result.rolledBack, false);
    assert.notEqual(replacementA.windowId, 1);
    assert.notEqual(replacementB.windowId, 2);
    assert.deepEqual([...result.closedWindowIds].sort((left, right) => left - right), [1, 2]);
    assert.equal(replacementA.mountedLogicalId, candidateA.logicalId, 'restore must report the candidate as mounted in the replacement window');
    assert.equal(replacementB.mountedLogicalId, candidateB.logicalId);

    // Replacement windows must actually contain the mounted candidate tabs natively, not only their initial empty tab.
    const tabsA = chromeMock.getTabs(replacementA.windowId);
    const tabsB = chromeMock.getTabs(replacementB.windowId);
    assert.equal(tabsA.length, 1);
    assert.equal(tabsA[0].url, candidateA.url);
    assert.equal(tabsA[0].active, true);
    assert.equal(tabsA[0].windowId, replacementA.windowId);
    assert.equal(tabsB.length, 1);
    assert.equal(tabsB[0].url, candidateB.url);
    assert.equal(tabsB[0].active, true);

    // Old windows and their native tabs are confirmed closed.
    assert.equal(chromeMock.windowsById.has(1), false);
    assert.equal(chromeMock.windowsById.has(2), false);
    assert.equal(chromeMock.tabsById.has(7101), false);
    assert.equal(chromeMock.tabsById.has(7102), false);
    assert.equal(chromeMock.tabsById.has(7201), false);

    // liveLinks point only to native tabs inside replacement windows; old-window links are detached even without events.
    const linksAfter = await readAllLiveLinks(repository);
    const linkA = linksAfter.find(link => link.logicalId === candidateA.logicalId);
    const linkB = linksAfter.find(link => link.logicalId === candidateB.logicalId);
    assert.ok(linkA, 'replacement window must own a live link for candidate A');
    assert.ok(linkB, 'replacement window must own a live link for candidate B');
    assert.equal(linkA.nativeTabId, tabsA[0].id);
    assert.equal(linkA.windowId, replacementA.windowId);
    assert.equal(linkA.sessionId, sessionA.sessionId);
    assert.equal(linkB.nativeTabId, tabsB[0].id);
    assert.equal(linkB.windowId, replacementB.windowId);
    assert.equal(repository.liveByNativeTabId.get(tabsA[0].id), candidateA.logicalId);
    assert.equal(repository.liveByNativeTabId.get(tabsB[0].id), candidateB.logicalId);
    assert.equal(linksAfter.some(link => link.nativeTabId === 7101 || link.nativeTabId === 7201), false, 'old-window live links must be detached');
    assert.equal(linksAfter.every(link => link.windowId !== 1 && link.windowId !== 2), true, 'no live link may keep pointing at a closed old window');
    assert.equal(repository.liveByNativeTabId.has(7101), false);
    assert.equal(repository.liveByNativeTabId.has(7201), false);
    assert.equal(repository.liveByNativeTabId.has(7102), false);
    assert.equal(chromeMock.bookmarkAccessCount, 0);
};

test('E1: restoreWorkspace mounts the candidate in the replacement window when an old window still holds its live attachment (onRemoved delivered)', async () => {
    await assertRestoreWitness({ emitRemovedOnWindowClose: true });
});

test('E2: restoreWorkspace detaches old-window live links defensively when window close events are not delivered', async () => {
    await assertRestoreWitness({ emitRemovedOnWindowClose: false });
});

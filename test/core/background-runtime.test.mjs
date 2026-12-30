import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { ChromeBookmarkSimulator } from '../helpers/chrome-bookmark-simulator.js';
import { BookmarkGateway } from '../../src/core/bookmark-gateway.js';
import { LogicalRepository } from '../../src/core/logical-repository.js';
import { RecencyStore } from '../../src/mru/store.js';
import { createShadowLinkBookmarkResolver, createMruChromeAdapter } from '../../src/mru/wiring.js';
import * as realLegacyMigrationModule from '../../src/core/legacy-migration.js';
import {
    BackgroundRuntime,
    constructMruAdapter,
    createFallbackMruAdapter,
    loadMruWiringModule,
    loadLegacyMigrationModule
} from '../../src/core/background-runtime.js';
import { DEFAULT_BOOKMARK_SHADOW_SETTINGS } from '../../src/core/bookmark-shadow.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(TEST_DIR, '../..');

class ChromeEvent {
    constructor() {
        this.listeners = new Set();
    }
    addListener(listener) {
        this.listeners.add(listener);
    }
    removeListener(listener) {
        this.listeners.delete(listener);
    }
    dispatch(...args) {
        const results = [];
        for (const listener of [...this.listeners]) {
            try {
                results.push(listener(...args));
            } catch (error) {
                results.push(Promise.reject(error));
            }
        }
        return results;
    }
    hasListener(listener) {
        return this.listeners.has(listener);
    }
}

const clone = value => (value === undefined ? undefined : structuredClone(value));

const createEvent = () => new ChromeEvent();

const createMemoryStorage = () => {
    const values = {};
    const storage = {
        values,
        async get(keys) {
            if (keys === null || keys === undefined) return clone(values);
            if (typeof keys === 'string') return keys in values ? { [keys]: clone(values[keys]) } : {};
            if (Array.isArray(keys)) {
                const result = {};
                for (const key of keys) if (key in values) result[key] = clone(values[key]);
                return result;
            }
            const result = {};
            for (const [key, fallback] of Object.entries(keys)) result[key] = key in values ? clone(values[key]) : clone(fallback);
            return result;
        },
        async set(items) {
            for (const [key, value] of Object.entries(items)) values[key] = clone(value);
        },
        async remove(keys) {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key];
        },
        dump: () => clone(values)
    };
    return storage;
};

const sortTabsByWindowIndex = tabs => [...tabs].sort((left, right) => left.windowId - right.windowId || left.index - right.index || left.id - right.id);

class FakeChrome {
    constructor({ windows = [], tabs = [], storage = {}, sessionStorage = false } = {}) {
        this._windows = new Map(windows.map(win => [win.id, clone({ type: 'normal', state: 'normal', focused: false, ...win })]));
        this._tabs = new Map();
        this.nextTabId = 1000;
        this.nextWindowId = 50;
        this.nextGroupId = 500;
        this.groups = new Map();
        this.bookmarkCalls = {};
        this.bookmarkEventListenerAdds = {};
        this.sentMessages = [];
        this.tabOperations = [];
        this.removedTabIds = [];
        const local = createMemoryStorage();
        awaitlessAssign(local.values, storage);
        this.localStorage = local;
        const session = createMemoryStorage();
        if (sessionStorage) this.sessionStorage = session;
        this.events = {
            onInstalled: createEvent(),
            onStartup: createEvent(),
            onMessage: createEvent(),
            tabsOnCreated: createEvent(),
            tabsOnUpdated: createEvent(),
            tabsOnRemoved: createEvent(),
            tabsOnMoved: createEvent(),
            tabsOnActivated: createEvent(),
            tabGroupsOnCreated: createEvent(),
            tabGroupsOnUpdated: createEvent(),
            tabGroupsOnRemoved: createEvent(),
            windowsOnCreated: createEvent(),
            windowsOnRemoved: createEvent(),
            windowsOnBoundsChanged: createEvent(),
            storageOnChanged: createEvent()
        };
        this.chrome = this._buildChrome();
        this.bookmarks = this.chrome.bookmarks;
        this.tabs = this.chrome.tabs;
        this.tabGroups = this.chrome.tabGroups;
        this.windows = this.chrome.windows;
        this.runtime = this.chrome.runtime;
        this.storage = this.chrome.storage;
        for (const tab of tabs) this.addTab(tab);
    }

    addWindow(data) {
        const id = data.id ?? this.nextWindowId++;
        const win = { id, type: 'normal', state: 'normal', focused: false, incognito: false, ...clone(data) };
        this._windows.set(id, win);
        return win;
    }

    addTab(data) {
        const windowId = data.windowId ?? [...this._windows.keys()][0] ?? 1;
        if (!this._windows.has(windowId)) this._windows.set(windowId, { id: windowId, type: 'normal', state: 'normal', focused: false, incognito: false });
        const siblings = [...this._tabs.values()].filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index || a.id - b.id);
        const id = data.id ?? this.nextTabId++;
        const requestedIndex = data.index === undefined ? siblings.length : Math.max(0, Math.min(data.index, siblings.length));
        const tab = {
            id,
            windowId,
            url: data.url ?? 'about:blank',
            title: data.title ?? '',
            active: data.active ?? siblings.length === 0,
            index: requestedIndex,
            groupId: data.groupId ?? -1,
            pendingUrl: data.pendingUrl
        };
        for (const other of siblings) if (tab.active) other.active = false;
        siblings.splice(requestedIndex, 0, tab);
        siblings.forEach((item, index) => { item.index = index; });
        this._tabs.set(id, tab);
        if (tab.groupId !== undefined && tab.groupId !== -1 && !this.groups.has(tab.groupId)) {
            this.groups.set(tab.groupId, { id: tab.groupId, windowId, title: '', color: 'grey' });
        }
        return tab;
    }

    _resequenceWindow(windowId) {
        const tabs = [...this._tabs.values()].filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index || a.id - b.id);
        tabs.forEach((tab, index) => { tab.index = index; });
    }

    async importDataSource(type) {
        if (type === 'tabs') return this.chrome.tabs;
        return null;
    }

    _buildChrome() {
        const self = this;
        const bookmarkDataMethods = ['get', 'getChildren', 'getSubTree', 'getTree', 'create', 'update', 'move', 'remove', 'removeTree', 'search'];
        const bookmarks = {};
        for (const method of bookmarkDataMethods) {
            bookmarks[method] = async (...args) => {
                self.bookmarkCalls[method] = (self.bookmarkCalls[method] || 0) + 1;
                if (method === 'search') return [];
                if (method === 'getChildren' || method === 'get') return [];
                if (method === 'getSubTree') return [];
                if (method === 'getTree') return [];
                if (method === 'create') return { id: `bm-${Object.values(self.bookmarkCalls).reduce((a, b) => a + b, 0)}`, ...args[0] };
                return undefined;
            };
        }
        for (const eventName of ['onCreated', 'onChanged', 'onMoved', 'onRemoved', 'onChildrenReordered', 'onImportBegan', 'onImportEnded']) {
            const bookmarkEvent = createEvent();
            const originalAddListener = bookmarkEvent.addListener.bind(bookmarkEvent);
            bookmarkEvent.addListener = listener => {
                self.bookmarkEventListenerAdds[eventName] = (self.bookmarkEventListenerAdds[eventName] || 0) + 1;
                return originalAddListener(listener);
            };
            bookmarks[eventName] = bookmarkEvent;
        }

        const tabs = {
            query: async (queryInfo = {}) => {
                let list = [...self._tabs.values()];
                if (queryInfo.windowId !== undefined && queryInfo.windowId !== null) list = list.filter(tab => tab.windowId === queryInfo.windowId);
                if (queryInfo.active !== undefined) list = list.filter(tab => Boolean(tab.active) === Boolean(queryInfo.active));
                if (queryInfo.groupId !== undefined) list = list.filter(tab => tab.groupId === queryInfo.groupId);
                if (queryInfo.index !== undefined) list = list.filter(tab => tab.index === queryInfo.index);
                return sortTabsByWindowIndex(list).map(tab => clone(tab));
            },
            get: async tabId => {
                const tab = self._tabs.get(tabId);
                if (!tab) throw new Error(`No tab with id: ${tabId}`);
                return clone(tab);
            },
            create: async (data = {}) => {
                const windowId = data.windowId ?? [...self._windows.keys()].find(id => self._windows.get(id).type === 'normal') ?? [...self._windows.keys()][0] ?? 1;
                const tab = self.addTab({ ...data, windowId });
                self.tabOperations.push({ op: 'create', tabId: tab.id, data: clone(data), index: tab.index });
                self.events.tabsOnCreated.dispatch(clone(tab));
                if (tab.active) self.events.tabsOnActivated.dispatch({ tabId: tab.id, windowId });
                return clone(tab);
            },
            update: async (tabId, data = {}) => {
                const tab = self._tabs.get(tabId);
                if (!tab) throw new Error(`No tab with id: ${tabId}`);
                if (data.active === true) {
                    for (const other of self._tabs.values()) if (other.windowId === tab.windowId) other.active = other.id === tabId;
                }
                const changeInfo = {};
                if (data.url !== undefined) { tab.url = data.url; changeInfo.url = data.url; }
                if (data.title !== undefined) { tab.title = data.title; changeInfo.title = data.title; }
                if (data.groupId !== undefined) { tab.groupId = data.groupId; changeInfo.groupId = data.groupId; }
                self.tabOperations.push({ op: 'update', tabId, data: clone(data) });
                if (Object.keys(changeInfo).length > 0) self.events.tabsOnUpdated.dispatch(tabId, clone(changeInfo), clone(tab));
                if (data.active === true) self.events.tabsOnActivated.dispatch({ tabId, windowId: tab.windowId });
                return clone(tab);
            },
            remove: async ids => {
                const list = [].concat(ids);
                for (const id of list) {
                    const tab = self._tabs.get(id);
                    if (!tab) continue;
                    self._tabs.delete(id);
                    self.removedTabIds.push(id);
                    self.tabOperations.push({ op: 'remove', tabId: id, windowId: tab.windowId });
                    self.events.tabsOnRemoved.dispatch(id, { windowId: tab.windowId, isWindowClosing: false });
                    const remaining = [...self._tabs.values()].filter(candidate => candidate.windowId === tab.windowId).sort((a, b) => a.index - b.index);
                    if (remaining.length > 0 && !remaining.some(candidate => candidate.active)) {
                        remaining[0].active = true;
                        self.events.tabsOnActivated.dispatch({ tabId: remaining[0].id, windowId: tab.windowId });
                    }
                    self._resequenceWindow(tab.windowId);
                }
            },
            move: async (ids, moveInfo = {}) => {
                const selected = [].concat(ids);
                const first = self._tabs.get(selected[0]);
                if (!first) return [];
                const windowTabs = [...self._tabs.values()].filter(tab => tab.windowId === first.windowId).sort((a, b) => a.index - b.index);
                const requested = moveInfo.index === -1 ? windowTabs.length : Math.max(0, moveInfo.index ?? windowTabs.length);
                let targetIndex = requested;
                for (const id of selected) {
                    const tab = self._tabs.get(id);
                    if (!tab || tab.windowId !== first.windowId) continue;
                    const current = windowTabs.findIndex(candidate => candidate.id === id);
                    const removed = windowTabs.splice(current, 1)[0];
                    windowTabs.splice(Math.min(targetIndex, windowTabs.length), 0, removed);
                    targetIndex += 1;
                    self.tabOperations.push({ op: 'move', tabId: id, index: moveInfo.index });
                }
                windowTabs.forEach((tab, index) => { tab.index = index; });
                // Rebuild map insertion order irrelevant; queries sort indices.
                for (const tab of selected) {
                    const moved = self._tabs.get(tab);
                    if (moved) self.events.tabsOnMoved.dispatch(tab, { windowId: moved.windowId, fromIndex: 0, toIndex: moved.index });
                }
                return selected.map(id => clone(self._tabs.get(id))).filter(Boolean);
            },
            group: async ({ tabIds, groupId } = {}) => {
                const ids = [].concat(tabIds);
                const groupStartTabs = [...self._tabs.values()].filter(tab => tab.windowId === self._tabs.get(ids[0])?.windowId).sort((a, b) => a.index - b.index);
                let nativeGroupId = groupId;
                if (nativeGroupId === undefined) {
                    nativeGroupId = self.nextGroupId++;
                    self.groups.set(nativeGroupId, { id: nativeGroupId, windowId: groupStartTabs[0]?.windowId, title: '', color: 'grey' });
                    self.events.tabGroupsOnCreated.dispatch(clone(self.groups.get(nativeGroupId)));
                }
                const selected = new Set(ids);
                const selectedTabs = groupStartTabs.filter(tab => selected.has(tab.id));
                const windowId = selectedTabs[0]?.windowId;
                if (windowId !== undefined) {
                    const ordered = [...self._tabs.values()].filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index);
                    const groupTab = ordered.find(tab => tab.groupId === nativeGroupId);
                    const groupStart = groupTab ? ordered.indexOf(groupTab) : ordered.length;
                    const added = selectedTabs.filter(tab => tab.groupId !== nativeGroupId);
                    const addedIds = new Set(added.map(tab => tab.id));
                    const remaining = ordered.filter(tab => !addedIds.has(tab.id));
                    const leading = added.filter(tab => tab.index < groupStart);
                    const trailing = added.filter(tab => tab.index >= groupStart);
                    if (groupTab) {
                        const firstGroupIndex = remaining.findIndex(tab => tab.groupId === nativeGroupId);
                        remaining.splice(firstGroupIndex, 0, ...leading);
                        let lastGroupIndex = remaining.length - 1;
                        for (let index = remaining.length - 1; index >= 0; index -= 1) {
                            if (remaining[index].groupId === nativeGroupId) { lastGroupIndex = index; break; }
                        }
                        remaining.splice(lastGroupIndex + 1, 0, ...trailing);
                    } else {
                        remaining.push(...leading, ...trailing);
                    }
                    remaining.forEach((tab, index) => { tab.index = index; });
                    for (const tab of added) {
                        const oldGroup = tab.groupId;
                        tab.groupId = nativeGroupId;
                        if (oldGroup !== -1) self.events.tabsOnUpdated.dispatch(tab.id, { groupId: nativeGroupId }, clone(tab));
                    }
                }
                self.tabOperations.push({ op: 'group', tabIds: ids, groupId: nativeGroupId });
                return nativeGroupId;
            },
            ungroup: async ids => {
                for (const id of [].concat(ids)) {
                    const tab = self._tabs.get(id);
                    if (!tab) continue;
                    const old = tab.groupId;
                    tab.groupId = -1;
                    self.tabOperations.push({ op: 'ungroup', tabId: id, oldGroupId: old });
                    self.events.tabsOnUpdated.dispatch(id, { groupId: -1 }, clone(tab));
                }
            },
            onCreated: self.events.tabsOnCreated,
            onUpdated: self.events.tabsOnUpdated,
            onRemoved: self.events.tabsOnRemoved,
            onMoved: self.events.tabsOnMoved,
            onActivated: self.events.tabsOnActivated
        };

        const tabGroups = {
            get: async groupId => {
                const group = self.groups.get(groupId);
                if (!group) throw new Error(`No group with id: ${groupId}`);
                return clone(group);
            },
            update: async (groupId, changes = {}) => {
                const group = self.groups.get(groupId) || { id: groupId, title: '', color: 'grey' };
                Object.assign(group, changes);
                self.groups.set(groupId, group);
                self.tabOperations.push({ op: 'tabGroups.update', groupId, changes: clone(changes) });
                self.events.tabGroupsOnUpdated.dispatch(clone(group));
                return clone(group);
            },
            onCreated: self.events.tabGroupsOnCreated,
            onUpdated: self.events.tabGroupsOnUpdated,
            onRemoved: self.events.tabGroupsOnRemoved
        };

        const windows = {
            getAll: async () => [...self._windows.values()].map(win => clone(win)),
            get: async windowId => {
                const win = self._windows.get(windowId);
                if (!win) throw new Error(`No window with id: ${windowId}`);
                return clone(win);
            },
            create: async (data = {}) => {
                const { id: requestedId, ...rest } = data;
                const win = self.addWindow(requestedId === undefined ? rest : { ...rest, id: requestedId });
                const tab = self.addTab({ windowId: win.id, url: data.url ?? 'chrome://newtab/', active: true });
                self.events.windowsOnCreated.dispatch(clone(win));
                self.events.tabsOnCreated.dispatch(clone(tab));
                return { ...clone(win), tabs: [clone(tab)] };
            },
            update: async (windowId, changes = {}) => {
                const win = self._windows.get(windowId);
                if (!win) throw new Error(`No window with id: ${windowId}`);
                Object.assign(win, changes);
                return clone(win);
            },
            remove: async windowId => {
                if (!self._windows.has(windowId)) throw new Error(`No window with id: ${windowId}`);
                const tabs = [...self._tabs.values()].filter(tab => tab.windowId === windowId);
                for (const tab of tabs) {
                    self._tabs.delete(tab.id);
                    self.events.tabsOnRemoved.dispatch(tab.id, { windowId, isWindowClosing: true });
                }
                self._windows.delete(windowId);
                self.events.windowsOnRemoved.dispatch(windowId);
                return undefined;
            },
            onCreated: self.events.windowsOnCreated,
            onRemoved: self.events.windowsOnRemoved,
            onBoundsChanged: self.events.windowsOnBoundsChanged
        };

        const runtime = {
            id: 'fixture-extension',
            getURL: file => `chrome-extension://fixture/${file}`,
            sendMessage: async message => {
                self.sentMessages.push(clone(message));
                return undefined;
            },
            onMessage: self.events.onMessage,
            onInstalled: self.events.onInstalled,
            onStartup: self.events.onStartup
        };

        const storage = {
            local: self.localStorage,
            onChanged: self.events.storageOnChanged
        };
        if (self.sessionStorage) storage.session = self.sessionStorage;

        return {
            bookmarks,
            tabs,
            tabGroups,
            windows,
            runtime,
            storage
        };
    }
}

function awaitlessAssign(target, source) {
    for (const [key, value] of Object.entries(source)) target[key] = clone(value);
}

const setStorage = async (chrome, values) => {
    await chrome.storage.local.set(values);
};

const createRuntime = ({
    chrome,
    store = new MemoryLogicalDriver(),
    mruWiring = null,
    legacyMigration = null,
    bookmarkShadow = null,
    gateway = null,
    importer = null,
    logger = null,
    runtimeOptions = {}
}) => {
    const logs = [];
    const runtimeLogger = logger ?? {
        log: (...args) => logs.push(['log', ...args]),
        warn: (...args) => logs.push(['warn', ...args]),
        error: (...args) => logs.push(['error', ...args])
    };
    const importMruWiring = async () => {
        if (mruWiring === null) return {};
        if (typeof mruWiring === 'function') return mruWiring();
        return mruWiring;
    };
    const importLegacyMigration = async () => {
        if (legacyMigration === null) return { runLegacyMigration: null };
        if (typeof legacyMigration === 'function') return legacyMigration();
        return legacyMigration;
    };
    const runtime = new BackgroundRuntime({
        chrome,
        store,
        gateway,
        importer,
        bookmarkShadow,
        logger: runtimeLogger,
        importMruWiring,
        importLegacyMigration,
        ...runtimeOptions
    });
    return { runtime, store, logs };
};

const sumBookmarkCalls = chrome => Object.values(chrome.bookmarkCalls).reduce((total, count) => total + count, 0);
const sumBookmarkEventAdds = chrome => Object.values(chrome.bookmarkEventListenerAdds).reduce((total, count) => total + count, 0);

const waitUntil = async (condition, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await condition()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting for condition');
};

const createShadowStatus = (enabled = false) => ({
    enabled: Boolean(enabled),
    pendingOutboxCount: 0,
    pendingInboxCount: 0,
    unresolvedConflictCount: 0,
    lastSuccessfulExportAt: null,
    lastError: null,
    missingFolderCount: 0
});

const createFakeShadowCoordinator = ({ enabled = false, onResolve = null } = {}) => {
    const state = { ...DEFAULT_BOOKMARK_SHADOW_SETTINGS, enabled: Boolean(enabled) };
    const calls = [];
    let initCalls = 0;
    return {
        calls,
        get initCalls() { return initCalls; },
        async init() {
            initCalls += 1;
            calls.push(['init']);
        },
        getSettings() { return { ...state }; },
        setSettings(partial) {
            calls.push(['setSettings', clone(partial)]);
            Object.assign(state, partial);
        },
        async setEnabled(value) {
            calls.push(['setEnabled', Boolean(value)]);
            state.enabled = Boolean(value);
        },
        async refreshStatus() {
            calls.push(['refreshStatus']);
            return createShadowStatus(state.enabled);
        },
        scheduleFlush() { calls.push(['scheduleFlush']); },
        async flushNow() {
            calls.push(['flushNow']);
            return createShadowStatus(state.enabled);
        },
        async resolveConflict(conflictId, choice, options) {
            calls.push(['resolveConflict', conflictId, choice, clone(options)]);
            if (typeof onResolve === 'function') return onResolve({ conflictId, choice, options });
            return { conflictId, choice, status: 'resolved' };
        },
        async dispose() { calls.push(['dispose']); }
    };
};

test('boot shares one ready()/init() promise, uses fallback seams with zero bookmark calls, and merges stored shadow settings', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { quietDelayMs: 300000 } } });
    const { runtime } = createRuntime({ chrome });
    const first = runtime.init();
    const second = runtime.ready();
    assert.equal(first, second, 'ready()/init() must share the single in-flight lifecycle promise');
    await first;
    assert.equal(runtime.initialized, true);
    assert.equal(runtime.mru.fallback, true);
    assert.equal(runtime.shadowCoordinator.getSettings().quietDelayMs, 300000);
    assert.equal(runtime.shadowCoordinator.getSettings().maxDelayMs, DEFAULT_BOOKMARK_SHADOW_SETTINGS.maxDelayMs);
    assert.equal(runtime.shadowCoordinator.getSettings().enabled, true);
    assert.equal(runtime.repository.store, runtime.store);
    assert.equal(sumBookmarkCalls(chrome), 0, 'fresh boot with empty windows and default shadow performs zero bookmark API calls');
    assert.equal(runtime.mru.isInternalTab({ url: 'chrome-extension://fixture/mru/popup.html?sourceWindowId=1' }), true);
    assert.equal(runtime.mru.isWorkspaceBridgeTab({ url: 'chrome-extension://fixture/mru/popup.html?bridge=workspace' }), true);
});

test('MRU dynamic wiring seam constructs the real adapter with live dependencies, starts it, and forwards live visits', async () => {
    const chrome = new FakeChrome({ windows: [] });
    let constructedWith = null;
    const adapterCalls = { start: 0, visits: [], messages: [] };
    const wiring = {
        createMruChromeAdapter(deps) {
            constructedWith = deps;
            return {
                start() { adapterCalls.start += 1; },
                async handleMessage(message) { adapterCalls.messages.push(message); return { ok: true, echo: message.type }; },
                isInternalTab() { return false; },
                isWorkspaceBridgeTab() { return false; },
                async isInternalWindow() { return false; },
                isInternalWindowId() { return false; },
                windowRemoved() { return false; },
                stateChanged() {},
                observeLogicalVisit(logicalId, windowId) { adapterCalls.visits.push([logicalId, windowId]); },
                async captureLogicalDeletion() {},
                async refreshWorkingSetCatalog() {}
            };
        }
    };
    const { runtime } = createRuntime({ chrome, mruWiring: wiring });
    await runtime.init();
    assert.ok(constructedWith, 'createMruChromeAdapter must be called when wiring module exports it');
    assert.equal(constructedWith.chrome, chrome);
    assert.equal(constructedWith.repository, runtime.repository);
    assert.equal(constructedWith.liveSync, runtime.liveSync);
    assert.equal(constructedWith.sessionService, runtime.sessionService);
    assert.equal(typeof constructedWith.windowToSessionRef, 'function');
    assert.equal(constructedWith.windowToSessionRef(), runtime.sessionService.windowToSession);
    assert.equal(constructedWith.getWindowSessionId(99), null);
    assert.equal(adapterCalls.start, 1);
    assert.equal(runtime.mru.fallback, undefined);
    runtime.liveSync.mru.observeLogicalVisit('logical-a', 7);
    assert.deepEqual(adapterCalls.visits, [['logical-a', 7]]);
    assert.equal(runtime.liveSync.mru, runtime.liveSync.mru);
    const mruResponse = await runtime.handleMessage({ type: 'MRU_CONTEXT', sourceWindowId: 7 });
    assert.deepEqual(mruResponse, { ok: true, echo: 'MRU_CONTEXT' });
    assert.deepEqual(adapterCalls.messages, [{ type: 'MRU_CONTEXT', sourceWindowId: 7 }]);
    assert.equal(constructMruAdapter(null, {}), null);
    const fallback = createFallbackMruAdapter(chrome);
    assert.equal(fallback.fallback, true);
    assert.deepEqual(await fallback.handleMessage({ type: 'MRU_QUERY' }), { error: 'MRU switcher wiring is unavailable on this branch' });
});

test('legacy migration dynamic seam runs after live windows bind in background, receives all services, and never hijacks the open-window binding', async () => {
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [{ id: 10, windowId: 1, url: 'https://migrated.test/', title: 'Migrated Tab', active: true }]
    });
    const calls = [];
    let capturedArgs = null;
    let importedSessionId = null;
    const { runtime } = createRuntime({
        chrome,
        legacyMigration: {
            async runLegacyMigration(args) {
                capturedArgs = args;
                calls.push('migration');
                // The open window already has its own fresh binding; a legacy import only adds the imported session alongside it.
                assert.ok(args.sessionService.getWindowSession(1), 'window is already bound before background migration runs');
                const receipt = await args.repository.createSession({ name: 'Migrated' });
                await receipt.materialized;
                importedSessionId = receipt.value.sessionId;
                return {
                    ran: true,
                    migratedBindings: 0,
                    migratedSessions: 1,
                    migratedWorkspaces: 0,
                    migratedMruVisits: 0,
                    warnings: []
                };
            }
        }
    });
    await runtime.init({ isInstallation: true });
    await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 2000);
    assert.equal(calls.length, 1);
    assert.equal(capturedArgs.repository, runtime.repository);
    assert.equal(capturedArgs.sessionService, runtime.sessionService);
    assert.equal(capturedArgs.chrome, chrome);
    assert.equal(capturedArgs.importer, runtime.importer);
    assert.equal(capturedArgs.mru, runtime.mru);
    assert.equal(typeof capturedArgs.logger.warn, 'function');
    const sessionId = runtime.sessionService.getWindowSession(1);
    assert.ok(sessionId, 'open window retains its fresh session binding');
    assert.notEqual(sessionId, importedSessionId, 'imported legacy session must not replace the live window session');
    const freshSession = await runtime.repository.getSession(sessionId);
    assert.ok(freshSession);
    assert.notEqual(freshSession.name, 'Migrated', 'open window keeps a fresh independent session');
    assert.ok(await runtime.repository.getSession(importedSessionId));
    const links = await runtime.repository.getLiveLinksForWindow(1);
    assert.equal(links.length, 1, 'startup reconciliation maps live tabs into the fresh window session without bookmark reads');
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('runtime generates a fresh workerEpoch per init and serves GET_SESSION_SYNC through the allowlisted bridge query', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    const firstEpoch = runtime.workerEpoch;
    assert.equal(typeof firstEpoch, 'string');
    assert.ok(firstEpoch.length > 0);
    chrome.addWindow({ id: 1 });
    const sessionReceipt = await runtime.repository.createSession({ name: 'Runtime Sync' });
    await sessionReceipt.materialized;
    await runtime.sessionService.bindWindowToSession(1, sessionReceipt.value.sessionId, { syncLive: false });
    const reply = await runtime.handleMessage({ type: 'GET_SESSION_SYNC', windowId: 1 });
    assert.equal(reply.sessionId, sessionReceipt.value.sessionId);
    assert.equal(reply.workerEpoch, firstEpoch);
    assert.ok(Number.isSafeInteger(reply.sessionSeq) && reply.sessionSeq >= 1);
    assert.equal(await runtime.handleMessage({ type: 'GET_SESSION_SYNC', windowId: 99 }), null);

    const secondChrome = new FakeChrome({ windows: [] });
    const { runtime: secondRuntime } = createRuntime({ chrome: secondChrome });
    await secondRuntime.init({ isInstallation: true });
    assert.equal(typeof secondRuntime.workerEpoch, 'string');
    assert.notEqual(secondRuntime.workerEpoch, firstEpoch, 'each worker init receives a distinct epoch');
});

test('bridge queries delegate by explicit type allowlist and decorate liveTabIds; unbound GET_SESSION_META keeps null', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    // Unbound window returns null meta (must not be treated as unhandled).
    assert.equal(await runtime.handleMessage({ type: 'GET_SESSION_META', windowId: 99 }), null);
    const sessionReceipt = await runtime.repository.createSession({ name: 'Bridge' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    const tabReceipt = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://bridge.test/', title: 'Bridge Tab' });
    await tabReceipt.materialized;
    const logicalId = tabReceipt.value.logicalId;
    const groupReceipt = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Grp', color: 'blue' });
    await groupReceipt.materialized;
    await runtime.repository.attachLive({ nativeTabId: 77, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://bridge.test/', lastKnownTitle: 'Bridge Tab' }, logicalId);
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    assert.equal((await runtime.handleMessage({ type: 'GET_SESSION_META', windowId: 1 })).sessionId, sessionId);
    const page = await runtime.handleMessage({ type: 'GET_CONTAINER_PAGE', sessionId, containerId: sessionId, limit: 20 });
    assert.equal(page.items.length, 2);
    const tabItem = page.items.find(item => item.kind === 'tab');
    assert.deepEqual(tabItem.liveTabIds, [77]);
    const groupItem = page.items.find(item => item.kind === 'group');
    assert.deepEqual(groupItem.liveTabIds, []);
    const items = await runtime.handleMessage({ type: 'GET_LOGICAL_ITEMS', logicalIds: [logicalId, groupItem.logicalId] });
    assert.equal(items.items.length, 2);
    const decorated = items.items.find(item => item.logicalId === logicalId);
    assert.deepEqual(decorated.liveTabIds, [77]);
    const list = await runtime.handleMessage({ type: 'GET_SESSIONS_LIST' });
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0].sessionId, sessionId);
    const search = await runtime.handleMessage({ type: 'SEARCH_LOGICAL_NODES', sessionId, query: 'bridge', searchToken: 'tok' });
    assert.equal(search.matches.length, 1);
    assert.deepEqual(search.matches[0].liveTabIds, [77]);
    assert.equal(search.searchToken, 'tok');
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('ADD_NEW_TAB preserves active-index/group behavior and ADD/UNMOUNT/FOCUS/DELETE commands stay bookmark-free', async () => {
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [
            { id: 11, windowId: 1, url: 'https://one.test/', title: 'One', active: true, groupId: -1 },
            { id: 12, windowId: 1, url: 'https://two.test/', title: 'Two', active: false, groupId: 777 }
        ]
    });
    chrome.groups.set(777, { id: 777, windowId: 1, title: 'Existing', color: 'blue' });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    // Bind window 1 to a fresh core session via the public startup path.
    const sessionId = runtime.sessionService.getWindowSession(1);
    assert.ok(sessionId, 'startup binds an unbound normal window to a UUID session');
    assert.equal(sumBookmarkCalls(chrome), 0);
    // Update the underlying native state (tabs.get returns snapshots like Chrome).
    for (const tab of chrome._tabs.values()) {
        tab.active = tab.id === 11;
        if (tab.id === 11) tab.groupId = 777;
    }
    chrome.groups.set(777, { id: 777, windowId: 1, title: 'Existing', color: 'blue' });
    const added = await runtime.handleMessage({ type: 'ADD_NEW_TAB', windowId: 1, ctrlKey: false });
    assert.equal(added.success, true);
    assert.ok(added.logicalId, 'new tab must receive a logical record');
    const nativeCreated = await chrome.tabs.get(added.tabId);
    const existing11 = await chrome.tabs.get(11);
    const createOp = chrome.tabOperations.find(operation => operation.op === 'create' && operation.tabId === added.tabId);
    assert.equal(createOp.data.index, existing11.index + 1);
    assert.equal(nativeCreated.groupId, 777);
    assert.equal(runtime.repository.liveByNativeTabId.get(added.tabId), added.logicalId);
    // Mount/focus an existing live tab.
    const focus = await runtime.handleMessage({ type: 'FOCUS_OR_MOUNT_TAB', windowId: 1, logicalId: added.logicalId });
    assert.equal(focus.success, true);
    assert.equal((await chrome.tabs.get(added.tabId)).active, true);
    // Unmount leaves logical node and live link detached.
    const unmount = await runtime.handleMessage({ type: 'UNMOUNT_LOGICAL_TAB', windowId: 1, logicalId: added.logicalId });
    assert.equal(unmount.success, true);
    assert.deepEqual(unmount.unmountedIds, [added.logicalId]);
    assert.ok(chrome.removedTabIds.includes(added.tabId));
    assert.ok(await runtime.repository.getNode(added.logicalId), 'unmount never deletes the logical node');
    assert.deepEqual(await runtime.repository.getLiveLinksForLogical(added.logicalId), []);
    // Mount unmounted tab again; no duplicate logical node is created.
    const beforeCount = (await runtime.repository.store.readAll('nodes')).length;
    await runtime.liveSync.focusOrMountLogicalTab(1, added.logicalId);
    const mounted = await runtime.handleMessage({ type: 'FOCUS_OR_MOUNT_TAB', windowId: 1, logicalId: added.logicalId });
    assert.equal(mounted.success, true);
    const afterNodes = await runtime.repository.store.readAll('nodes');
    assert.equal(afterNodes.length, beforeCount, 'mounting existing logical record creates no new logical node');
    assert.equal(sumBookmarkCalls(chrome), 0, 'ordinary ADD/UNMOUNT/FOCUS operations never touch bookmarks');
});

test('DELETE_LOGICAL_TAB captures MRU recovery snapshot before repository.deleteNodes and closes native tabs after durable commit', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const events = [];
    let adapter = null;
    const wiring = {
        createMruChromeAdapter() {
            adapter = {
                start() {},
                handleMessage: async () => null,
                isInternalTab: () => false,
                isWorkspaceBridgeTab: () => false,
                isInternalWindow: async () => false,
                isInternalWindowId: () => false,
                windowRemoved: () => false,
                stateChanged() {},
                observeLogicalVisit() {},
                async captureLogicalDeletion(snapshots) {
                    events.push({ kind: 'capture', snapshots: clone(snapshots) });
                },
                async refreshWorkingSetCatalog() {}
            };
            return adapter;
        }
    };
    const { runtime } = createRuntime({ chrome, mruWiring: wiring });
    await runtime.init({ isInstallation: true });
    const sessionReceipt = await runtime.repository.createSession({ name: 'Delete' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    const tabReceipt = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://del.test/', title: 'Delete Me' });
    await tabReceipt.materialized;
    const logicalId = tabReceipt.value.logicalId;
    const native = chrome.addTab({ id: 301, windowId: 1, url: 'https://del.test/', title: 'Delete Me', active: true });
    chrome.addWindow({ id: 1 });
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    await runtime.repository.attachLive({ nativeTabId: native.id, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: native.url, lastKnownTitle: native.title }, logicalId);
    const originalDelete = runtime.repository.deleteNodes.bind(runtime.repository);
    let durableSettledBeforeDelete = false;
    runtime.repository.deleteNodes = async (...args) => {
        events.push({ kind: 'deleteNodes', args });
        const receipt = await originalDelete(...args);
        await receipt.durable;
        durableSettledBeforeDelete = true;
        events.push({ kind: 'durable' });
        return receipt;
    };
    const result = await runtime.handleMessage({ type: 'DELETE_LOGICAL_TAB', windowId: 1, logicalId });
    assert.equal(result.success, true);
    assert.equal(result.deleted, true);
    assert.equal(events[0].kind, 'capture', 'MRU recovery capture must run first');
    assert.deepEqual(events[0].snapshots, [{ logicalId, title: 'Delete Me', url: 'https://del.test/', sessionId }]);
    assert.equal(events[1].kind, 'deleteNodes');
    assert.equal(events[2].kind, 'durable');
    assert.equal(durableSettledBeforeDelete, true);
    assert.ok(chrome.removedTabIds.includes(native.id));
    assert.equal(await runtime.repository.getNode(logicalId), null);
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('MOVE_LOGICAL_TABS moves repository nodes and live native tabs, preserves group membership, and uses no bookmark reads', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    const sessionReceipt = await runtime.repository.createSession({ name: 'Move' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    chrome.addWindow({ id: 1 });
    // Seed logical layout: A, B, Group(C, D), E and live native tabs in the same window.
    const names = ['A', 'B', 'C', 'D', 'E'];
    const nodes = {};
    const tabs = {};
    for (const name of names) {
        const url = `https://example.test/${name}`;
        const native = chrome.addTab({
            id: 400 + name.charCodeAt(0),
            windowId: 1,
            url,
            title: name,
            active: name === 'A',
            index: names.indexOf(name),
            groupId: ['C', 'D'].includes(name) ? 900 : -1
        });
        tabs[name] = native;
    }
    chrome.groups.set(900, { id: 900, windowId: 1, title: 'Destination', color: 'blue' });
    const receiptA = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: tabs.A.url, title: 'A' });
    await receiptA.materialized;
    nodes.A = receiptA.value;
    const receiptB = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: tabs.B.url, title: 'B' });
    await receiptB.materialized;
    nodes.B = receiptB.value;
    const groupReceipt = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Destination', color: 'blue' });
    await groupReceipt.materialized;
    nodes.group = groupReceipt.value;
    await runtime.repository.upsertNativeGroupLink({ windowId: 1, nativeGroupId: 900, sessionId, logicalGroupId: nodes.group.logicalId, updatedAt: Date.now() });
    for (const name of ['C', 'D']) {
        const receipt = await runtime.repository.createTab({ sessionId, containerId: nodes.group.logicalId, url: tabs[name].url, title: name });
        await receipt.materialized;
        nodes[name] = receipt.value;
    }
    const receiptE = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: tabs.E.url, title: 'E' });
    await receiptE.materialized;
    nodes.E = receiptE.value;
    for (const name of names) {
        await runtime.repository.attachLive({ nativeTabId: tabs[name].id, windowId: 1, nativeGroupId: tabs[name].groupId, lastKnownIndex: tabs[name].index, lastKnownUrl: tabs[name].url, lastKnownTitle: name }, nodes[name].logicalId);
    }
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    const response = await runtime.handleMessage({
        type: 'MOVE_LOGICAL_TABS',
        windowId: 1,
        logicalIds: [nodes.A.logicalId, nodes.B.logicalId],
        targetLogicalId: nodes.group.logicalId,
        position: 'inside'
    });
    assert.equal(response.success, true);
    const rootPage = await runtime.repository.getContainerPage(sessionId, { limit: 50 });
    assert.deepEqual(rootPage.items.map(item => item.kind === 'group' ? 'group' : item.title), ['group', 'E']);
    const groupPage = await runtime.repository.getContainerPage(nodes.group.logicalId, { limit: 50 });
    assert.deepEqual(groupPage.items.map(item => item.title), ['C', 'D', 'A', 'B']);
    assert.equal((await runtime.repository.getNode(nodes.A.logicalId)).logicalId, nodes.A.logicalId);
    assert.equal((await runtime.repository.getNode(nodes.A.logicalId)).containerId, nodes.group.logicalId);
    // Native live tabs are contiguous in existing native group 900 in logical order.
    const nativeOrder = sortTabsByWindowIndex([...chrome._tabs.values()]).map(tab => tab.title);
    assert.deepEqual(nativeOrder, ['C', 'D', 'A', 'B', 'E']);
    for (const name of ['C', 'D', 'A', 'B']) assert.equal((await chrome.tabs.get(tabs[name].id)).groupId, 900);
    assert.equal((await chrome.tabs.get(tabs.E.id)).groupId, -1);
    assert.equal(chrome.bookmarkCalls.getSubTree || 0, 0);
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('MOVE_LOGICAL_TABS orders multiple moved live tabs from a group into root while preserving native placement and membership', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    const sessionReceipt = await runtime.repository.createSession({ name: 'MoveMultiple' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    chrome.addWindow({ id: 1 });
    // Logical root order starts as A, B, Group(C, D), E, F; moving [C, D] after A yields A, C, D, B, Group, E, F.
    const names = ['A', 'B', 'C', 'D', 'E', 'F'];
    const nodes = {};
    const tabs = {};
    const nativeGroupId = 900;
    chrome.groups.set(nativeGroupId, { id: nativeGroupId, windowId: 1, title: 'Source', color: 'blue' });
    for (const [index, name] of names.entries()) {
        const url = `https://multi-move.test/${name}`;
        tabs[name] = chrome.addTab({
            id: 600 + index,
            windowId: 1,
            url,
            title: name,
            active: name === 'A',
            index,
            groupId: ['C', 'D'].includes(name) ? nativeGroupId : -1
        });
    }
    const receiptA = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: tabs.A.url, title: 'A' });
    await receiptA.materialized;
    nodes.A = receiptA.value;
    const receiptB = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: tabs.B.url, title: 'B' });
    await receiptB.materialized;
    nodes.B = receiptB.value;
    const groupReceipt = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Source', color: 'blue' });
    await groupReceipt.materialized;
    nodes.group = groupReceipt.value;
    await runtime.repository.upsertNativeGroupLink({ windowId: 1, nativeGroupId, sessionId, logicalGroupId: nodes.group.logicalId, updatedAt: Date.now() });
    for (const name of ['C', 'D']) {
        const receipt = await runtime.repository.createTab({ sessionId, containerId: nodes.group.logicalId, url: tabs[name].url, title: name });
        await receipt.materialized;
        nodes[name] = receipt.value;
    }
    for (const name of ['E', 'F']) {
        const receipt = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: tabs[name].url, title: name });
        await receipt.materialized;
        nodes[name] = receipt.value;
    }
    for (const name of names) {
        await runtime.repository.attachLive({ nativeTabId: tabs[name].id, windowId: 1, nativeGroupId: tabs[name].groupId, lastKnownIndex: tabs[name].index, lastKnownUrl: tabs[name].url, lastKnownTitle: name }, nodes[name].logicalId);
    }
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    const response = await runtime.handleMessage({
        type: 'MOVE_LOGICAL_TABS',
        windowId: 1,
        logicalIds: [nodes.C.logicalId, nodes.D.logicalId],
        targetContainerId: sessionId,
        anchorLogicalId: nodes.A.logicalId,
        relation: 'after'
    });
    assert.equal(response.success, true);
    const rootPage = await runtime.repository.getContainerPage(sessionId, { limit: 50 });
    assert.deepEqual(rootPage.items.map(item => item.kind === 'group' ? 'group' : item.title), ['A', 'C', 'D', 'B', 'group', 'E', 'F']);
    const groupPage = await runtime.repository.getContainerPage(nodes.group.logicalId, { limit: 50 });
    assert.deepEqual(groupPage.items, []);
    const nativeOrder = sortTabsByWindowIndex([...chrome._tabs.values()]).map(tab => tab.title);
    assert.deepEqual(nativeOrder, ['A', 'C', 'D', 'B', 'E', 'F']);
    for (const name of names) assert.equal((await chrome.tabs.get(tabs[name].id)).groupId, -1, `${name} must be ungrouped after leaving the group`);
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('group action messages map to repository group methods and delete group descendants per B3 UX', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    const sessionReceipt = await runtime.repository.createSession({ name: 'Groups' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    chrome.addWindow({ id: 1 });
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    const created = await runtime.handleMessage({ type: 'CREATE_LOGICAL_GROUP', windowId: 1, name: 'Research', color: 'blue' });
    assert.equal(created.success, true);
    assert.ok(created.groupId);
    const updated = await runtime.handleMessage({ type: 'UPDATE_LOGICAL_GROUP', windowId: 1, groupId: created.groupId, name: 'Research 2', color: 'red' });
    assert.equal(updated.success, true);
    assert.equal((await runtime.repository.getNode(created.groupId)).name, 'Research 2');
    const childReceipt = await runtime.repository.createTab({ sessionId, containerId: created.groupId, url: 'https://child.test/', title: 'Child' });
    await childReceipt.materialized;
    const deleted = await runtime.handleMessage({ type: 'DELETE_LOGICAL_GROUP', windowId: 1, groupId: created.groupId });
    assert.equal(deleted.success, true);
    assert.equal(deleted.deleted, true);
    assert.equal(await runtime.repository.getNode(created.groupId), null, 'group container deleted');
    assert.equal(await runtime.repository.getNode(childReceipt.value.logicalId), null, 'group descendants deleted per normal group delete UX');
    assert.deepEqual(new Set(deleted.deletedLogicalIds), new Set([created.groupId, childReceipt.value.logicalId]));
    const list = await runtime.handleMessage({ type: 'GET_SESSION_LIST' });
    assert.equal(list.sessions.length, 1, 'deleting a group never deletes the session');
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('DELETE_LOGICAL_GROUP captures MRU recovery before durable delete of nested descendants and closes native tabs', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const events = [];
    const wiring = {
        createMruChromeAdapter() {
            return {
                start() {},
                handleMessage: async () => null,
                isInternalTab: () => false,
                isWorkspaceBridgeTab: () => false,
                isInternalWindow: async () => false,
                isInternalWindowId: () => false,
                windowRemoved: () => false,
                stateChanged() {},
                observeLogicalVisit() {},
                async captureLogicalDeletion(snapshots) { events.push({ kind: 'capture', snapshots: clone(snapshots) }); },
                async refreshWorkingSetCatalog() {}
            };
        }
    };
    const { runtime } = createRuntime({ chrome, mruWiring: wiring });
    await runtime.init({ isInstallation: true });
    const sessionReceipt = await runtime.repository.createSession({ name: 'DeleteGroup' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    chrome.addWindow({ id: 1 });
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    const groupReceipt = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Outer', color: 'blue' });
    await groupReceipt.materialized;
    const nestedGroupReceipt = await runtime.repository.createGroup({ sessionId, containerId: groupReceipt.value.logicalId, name: 'Inner', color: 'red' });
    await nestedGroupReceipt.materialized;
    const liveTabReceipt = await runtime.repository.createTab({ sessionId, containerId: nestedGroupReceipt.value.logicalId, url: 'https://live.test/', title: 'Live Tab' });
    await liveTabReceipt.materialized;
    const savedTabReceipt = await runtime.repository.createTab({ sessionId, containerId: groupReceipt.value.logicalId, url: 'https://saved.test/', title: 'Saved Tab' });
    await savedTabReceipt.materialized;
    const outerNativeGroupId = 901;
    const innerNativeGroupId = 902;
    chrome.groups.set(outerNativeGroupId, { id: outerNativeGroupId, windowId: 1, title: 'Outer', color: 'blue' });
    chrome.groups.set(innerNativeGroupId, { id: innerNativeGroupId, windowId: 1, title: 'Inner', color: 'red' });
    const liveNative = chrome.addTab({ id: 501, windowId: 1, url: 'https://live.test/', title: 'Live Tab', active: true, groupId: innerNativeGroupId });
    await runtime.repository.attachLive({ nativeTabId: liveNative.id, windowId: 1, nativeGroupId: innerNativeGroupId, lastKnownIndex: 0, lastKnownUrl: liveNative.url, lastKnownTitle: liveNative.title }, liveTabReceipt.value.logicalId);
    await runtime.repository.upsertNativeGroupLink({ windowId: 1, nativeGroupId: outerNativeGroupId, sessionId, logicalGroupId: groupReceipt.value.logicalId, updatedAt: 1 });
    await runtime.repository.upsertNativeGroupLink({ windowId: 1, nativeGroupId: innerNativeGroupId, sessionId, logicalGroupId: nestedGroupReceipt.value.logicalId, updatedAt: 1 });
    const originalDelete = runtime.repository.deleteGroupIncludingChildren.bind(runtime.repository);
    runtime.repository.deleteGroupIncludingChildren = async groupId => {
        events.push({ kind: 'deleteGroup', groupId });
        const receipt = await originalDelete(groupId);
        await receipt.durable;
        events.push({ kind: 'durable' });
        return receipt;
    };
    const result = await runtime.handleMessage({ type: 'DELETE_LOGICAL_GROUP', windowId: 1, groupId: groupReceipt.value.logicalId });
    assert.equal(result.success, true);
    assert.equal(events[0].kind, 'capture', 'MRU capture must run before repository deletion');
    assert.equal(events[1].kind, 'deleteGroup');
    assert.equal(events[2].kind, 'durable');
    const capturedIds = events[0].snapshots.map(snapshot => snapshot.logicalId).sort();
    assert.deepEqual(capturedIds, [liveTabReceipt.value.logicalId, savedTabReceipt.value.logicalId].sort(), 'all descendant logical tabs captured for recovery');
    assert.equal(await runtime.repository.getNode(groupReceipt.value.logicalId), null);
    assert.equal(await runtime.repository.getNode(nestedGroupReceipt.value.logicalId), null);
    assert.equal(await runtime.repository.getNode(liveTabReceipt.value.logicalId), null);
    assert.equal(await runtime.repository.getNode(savedTabReceipt.value.logicalId), null);
    assert.ok(chrome.removedTabIds.includes(liveNative.id), 'live native tab closed');
    assert.equal((await runtime.repository.getNativeGroupLinks(1)).length, 0, 'native group links removed');
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('DELETE_MOUNTED_TABS_IN_GROUP deletes recursive live tabs only and preserves saved tabs and containers', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const events = [];
    const wiring = {
        createMruChromeAdapter() {
            return {
                start() {}, handleMessage: async () => null,
                isInternalTab: () => false, isWorkspaceBridgeTab: () => false,
                isInternalWindow: async () => false, isInternalWindowId: () => false,
                windowRemoved: () => false, stateChanged() {}, observeLogicalVisit() {},
                async captureLogicalDeletion(snapshots) { events.push({ kind: 'capture', snapshots: clone(snapshots) }); },
                async refreshWorkingSetCatalog() {}
            };
        }
    };
    const { runtime } = createRuntime({ chrome, mruWiring: wiring });
    await runtime.init({ isInstallation: true });
    const sessionReceipt = await runtime.repository.createSession({ name: 'MountedOnly' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    chrome.addWindow({ id: 1 });
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    const outer = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Outer', color: 'blue' });
    await outer.materialized;
    const inner = await runtime.repository.createGroup({ sessionId, containerId: outer.value.logicalId, name: 'Inner', color: 'red' });
    await inner.materialized;
    const liveOuter = await runtime.repository.createTab({ sessionId, containerId: outer.value.logicalId, url: 'https://lo.test/', title: 'Live Outer' });
    await liveOuter.materialized;
    const liveInner = await runtime.repository.createTab({ sessionId, containerId: inner.value.logicalId, url: 'https://li.test/', title: 'Live Inner' });
    await liveInner.materialized;
    const savedInner = await runtime.repository.createTab({ sessionId, containerId: inner.value.logicalId, url: 'https://si.test/', title: 'Saved Inner' });
    await savedInner.materialized;
    const nativeOuter = chrome.addTab({ id: 601, windowId: 1, url: 'https://lo.test/', title: 'Live Outer', active: true });
    const nativeInner = chrome.addTab({ id: 602, windowId: 1, url: 'https://li.test/', title: 'Live Inner', active: false });
    await runtime.repository.attachLive({ nativeTabId: nativeOuter.id, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: nativeOuter.url, lastKnownTitle: nativeOuter.title }, liveOuter.value.logicalId);
    await runtime.repository.attachLive({ nativeTabId: nativeInner.id, windowId: 1, nativeGroupId: -1, lastKnownIndex: 1, lastKnownUrl: nativeInner.url, lastKnownTitle: nativeInner.title }, liveInner.value.logicalId);
    const result = await runtime.handleMessage({ type: 'DELETE_MOUNTED_TABS_IN_GROUP', windowId: 1, groupId: outer.value.logicalId });
    assert.equal(result.success, true);
    assert.deepEqual(new Set(result.deletedLogicalIds), new Set([liveOuter.value.logicalId, liveInner.value.logicalId]));
    assert.equal(events[0].kind, 'capture');
    assert.deepEqual(new Set(events[0].snapshots.map(snapshot => snapshot.logicalId)), new Set([liveOuter.value.logicalId, liveInner.value.logicalId]));
    assert.equal(await runtime.repository.getNode(liveOuter.value.logicalId), null);
    assert.equal(await runtime.repository.getNode(liveInner.value.logicalId), null);
    assert.ok(await runtime.repository.getNode(savedInner.value.logicalId), 'saved-only child preserved');
    assert.equal((await runtime.repository.getNode(savedInner.value.logicalId)).containerId, inner.value.logicalId);
    assert.ok(await runtime.repository.getNode(outer.value.logicalId), 'outer group container preserved');
    assert.ok(await runtime.repository.getNode(inner.value.logicalId), 'nested group container preserved');
    assert.ok(chrome.removedTabIds.includes(nativeOuter.id) && chrome.removedTabIds.includes(nativeInner.id), 'live native tabs closed');
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('DELETE_MOUNTED_TABS_IN_GROUP auto-deletes a flat group emptied by removing its only mounted tabs', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const wiring = {
        createMruChromeAdapter() {
            return {
                start() {}, handleMessage: async () => null,
                isInternalTab: () => false, isWorkspaceBridgeTab: () => false,
                isInternalWindow: async () => false, isInternalWindowId: () => false,
                windowRemoved: () => false, stateChanged() {}, observeLogicalVisit() {},
                async captureLogicalDeletion() {}, async refreshWorkingSetCatalog() {}
            };
        }
    };
    const { runtime } = createRuntime({ chrome, mruWiring: wiring });
    await runtime.init({ isInstallation: true });
    const sessionReceipt = await runtime.repository.createSession({ name: 'MountedOnlyEmpty' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    chrome.addWindow({ id: 1 });
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    const group = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Only Mounted', color: 'blue' });
    await group.materialized;
    const liveTab = await runtime.repository.createTab({ sessionId, containerId: group.value.logicalId, url: 'https://only-mounted.test/', title: 'Only Mounted' });
    await liveTab.materialized;
    const nativeTab = chrome.addTab({ id: 611, windowId: 1, url: 'https://only-mounted.test/', title: 'Only Mounted', active: true });
    await runtime.repository.attachLive({ nativeTabId: nativeTab.id, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: nativeTab.url, lastKnownTitle: nativeTab.title }, liveTab.value.logicalId);

    const result = await runtime.handleMessage({ type: 'DELETE_MOUNTED_TABS_IN_GROUP', windowId: 1, groupId: group.value.logicalId });
    assert.equal(result.success, true);
    assert.deepEqual(result.deletedLogicalIds, [liveTab.value.logicalId]);
    assert.equal(await runtime.repository.getNode(liveTab.value.logicalId), null);
    assert.equal(await runtime.repository.getNode(group.value.logicalId), null, 'flat group emptied by mounted-only deletion is auto-deleted');
    const storedSession = await runtime.repository.getSession(sessionId);
    assert.equal(storedSession.logicalTabCount, 0);
    assert.equal(storedSession.rootItemCount, 0);
    assert.ok(chrome.removedTabIds.includes(nativeTab.id));
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('MOVE_LOGICAL_TABS prefers B3 semantic anchor fields and accepts groupId/targetContainerId fallbacks', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    const sessionReceipt = await runtime.repository.createSession({ name: 'SemanticMove' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    chrome.addWindow({ id: 1 });
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false });
    const group = await runtime.handleMessage({ type: 'CREATE_LOGICAL_GROUP', windowId: 1, sessionId, containerId: sessionId, name: 'Dest', color: 'blue' });
    // Seed tabs directly in the repository for semantic move testing.
    const A = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://sem/a', title: 'A' });
    await A.materialized;
    const B = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://sem/b', title: 'B' });
    await B.materialized;
    const C = await runtime.repository.createTab({ sessionId, containerId: group.groupId, url: 'https://sem/c', title: 'C' });
    await C.materialized;
    // B3 sends targetContainerId + anchorLogicalId + relation for group drops.
    let response = await runtime.handleMessage({
        type: 'MOVE_LOGICAL_TABS', windowId: 1,
        logicalIds: [A.value.logicalId, B.value.logicalId],
        targetLogicalId: C.value.logicalId,
        targetContainerId: group.groupId,
        anchorLogicalId: C.value.logicalId,
        relation: 'after',
        position: 'after',
        groupId: group.groupId
    });
    assert.equal(response.success, true, JSON.stringify(response));
    let groupPage = await runtime.repository.getContainerPage(group.groupId, { limit: 20 });
    assert.deepEqual(groupPage.items.map(item => item.title), ['C', 'A', 'B']);
    // groupId fallback when targetContainerId is omitted, relation before anchor.
    response = await runtime.handleMessage({
        type: 'MOVE_LOGICAL_TABS', windowId: 1,
        logicalIds: [B.value.logicalId],
        targetLogicalId: A.value.logicalId,
        anchorLogicalId: A.value.logicalId,
        relation: 'before',
        position: 'before',
        groupId: group.groupId
    });
    assert.equal(response.success, true, JSON.stringify(response));
    groupPage = await runtime.repository.getContainerPage(group.groupId, { limit: 20 });
    assert.deepEqual(groupPage.items.map(item => item.title), ['C', 'B', 'A']);
    // Legacy targetLogicalId-only path with relation null derives relation from position.
    response = await runtime.handleMessage({ type: 'MOVE_LOGICAL_TABS', windowId: 1, logicalIds: [B.value.logicalId], targetLogicalId: C.value.logicalId, position: 'before', relation: null });
    assert.equal(response.success, true, JSON.stringify(response));
    groupPage = await runtime.repository.getContainerPage(group.groupId, { limit: 20 });
    assert.deepEqual(groupPage.items.map(item => item.title), ['B', 'C', 'A']);
    assert.equal(sumBookmarkCalls(chrome), 0);
});

test('shadow runtime messages honor Section 3.5 envelopes, non-enabled ordering, clamping, pending reschedule, and restore/conflict routes', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { quietDelayMs: 250000 } } });
    const status = { enabled: true, pendingOutboxCount: 0, pendingInboxCount: 0, unresolvedConflictCount: 0, lastSuccessfulExportAt: null, lastError: null, missingFolderCount: 0 };
    const callLog = [];
    const storageWrites = [];
    const chromeGateway = {
        async getChildren(id) {
            if (id === 'root') return [
                { id: 'folder-a', title: 'Work [windowId:1]', url: undefined },
                { id: 'tab-x', title: 'Bookmark', url: 'https://x.test/' }
            ];
            if (id === 'folder-a') return [{ id: 'child-1', url: 'https://one.test/' }, { id: 'child-2', url: 'https://two.test/' }];
            return [];
        }
    };
    const importerCalls = [];
    const importer = {
        async discoverRoot() {
            importerCalls.push(['discoverRoot']);
            return { rootId: 'root', candidates: [{ id: 'root', title: 'InfiniTabs Sessions' }] };
        },
        async importInitialFromBookmarks(args) {
            importerCalls.push(['importInitialFromBookmarks', clone(args)]);
            if (args.sessionFolderIds[0] === 'bound-folder') {
                const err = new Error('already bound');
                err.code = 'BOOKMARK_FOLDER_ALREADY_BOUND';
                throw err;
            }
            return [{ sessionId: 'restored-uuid', bookmarkFolderId: args.sessionFolderIds[0], nodeCount: 2 }];
        },
        async restoreSession(args) {
            importerCalls.push(['restoreSession', clone(args)]);
            return { sessionId: args.sessionId, bookmarkFolderId: args.bookmarkFolderId, nodeCount: 1 };
        }
    };
    let coordinatorState = { ...DEFAULT_BOOKMARK_SHADOW_SETTINGS, quietDelayMs: 250000 };
    let pendingOutboxCount = 2;
    const coordinator = {
        calls: callLog,
        async init() { callLog.push(['init']); },
        getSettings() { return { ...coordinatorState }; },
        setSettings(partial) {
            callLog.push(['setSettings', clone(partial)]);
            const merged = { ...coordinatorState, ...partial };
            if (partial.enabled !== undefined) { coordinatorState.enabled = Boolean(partial.enabled); merged.enabled = coordinatorState.enabled; }
            coordinatorState = merged;
        },
        async setEnabled(enabled) {
            callLog.push(['setEnabled', Boolean(enabled)]);
            coordinatorState.enabled = Boolean(enabled);
            status.enabled = Boolean(enabled);
        },
        async refreshStatus() {
            callLog.push(['refreshStatus']);
            return { ...status, enabled: coordinatorState.enabled, pendingOutboxCount };
        },
        scheduleFlush() { callLog.push(['scheduleFlush']); },
        async flushNow() {
            callLog.push(['flushNow']);
            return { ...status, enabled: coordinatorState.enabled, pendingOutboxCount };
        },
        async resolveConflict(conflictId, choice, options) {
            callLog.push(['resolveConflict', conflictId, choice, clone(options)]);
            if (choice === 'restore-bookmark' && !coordinatorState.enabled) {
                const err = new Error('Cannot restore bookmark while bookmark shadow is disabled');
                err.code = 'SHADOW_DISABLED';
                throw err;
            }
            return { conflictId, choice, status: 'resolved' };
        },
        async dispose() { callLog.push(['dispose']); }
    };
    const originalLocalSet = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = async items => {
        storageWrites.push(clone(items));
        return originalLocalSet(items);
    };
    const { runtime } = createRuntime({ chrome, gateway: chromeGateway, importer, bookmarkShadow: coordinator });
    await runtime.init({ isInstallation: true });
    // Envelope status.
    let response = await runtime.handleMessage({ type: 'GET_BOOKMARK_SHADOW_STATUS' });
    assert.equal(response.ok, true);
    assert.equal(response.settings.quietDelayMs, 250000);
    assert.equal(response.settings.enabled, true);
    assert.equal(response.status.pendingOutboxCount, 2);
    // SET_ENABLED false must call setEnabled without a prior setSettings({enabled}) that would skip reconcile ordering.
    callLog.length = 0;
    response = await runtime.handleMessage({ type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: false });
    assert.equal(response.ok, true);
    assert.equal(response.settings.enabled, false);
    assert.deepEqual(callLog.slice(0, 2), [['setEnabled', false], ['refreshStatus']]);
    assert.ok(!callLog.some(entry => entry[0] === 'setSettings' && entry[1].enabled !== undefined));
    assert.equal(storageWrites.some(write => write.bookmarkShadow && write.bookmarkShadow.enabled === false), true);
    // SET_SETTINGS from disabled enables via setEnabled AFTER non-enabled settings; clamps delays and reschedules flush.
    callLog.length = 0;
    storageWrites.length = 0;
    response = await runtime.handleMessage({
        type: 'SET_BOOKMARK_SHADOW_SETTINGS',
        settings: { quietDelayMs: 1000, maxDelayMs: 2000, enabled: true, batchSize: 50 }
    });
    assert.equal(response.ok, true);
    assert.equal(response.settings.enabled, true);
    assert.equal(response.settings.quietDelayMs, 15000, 'quiet delay clamps to 0.25 minute');
    assert.equal(response.settings.maxDelayMs, 15000, 'max delay clamps at least quiet');
    assert.equal(response.settings.batchSize, 50);
    const setSettingsIndex = callLog.findIndex(entry => entry[0] === 'setSettings');
    const setEnabledIndex = callLog.findIndex(entry => entry[0] === 'setEnabled');
    assert.ok(setSettingsIndex !== -1 && setEnabledIndex > setSettingsIndex, 'non-enabled settings apply before setEnabled');
    assert.equal(callLog[setSettingsIndex][1].enabled, undefined);
    assert.equal(callLog[setEnabledIndex][1], true);
    assert.equal(callLog.some(entry => entry[0] === 'scheduleFlush'), true, 'pending outbox reschedules flush after delay change');
    // FLUSH envelope.
    response = await runtime.handleMessage({ type: 'FLUSH_BOOKMARK_SHADOW' });
    assert.equal(response.ok, true);
    assert.deepEqual(response.result, { enabled: true, pendingOutboxCount: 2, pendingInboxCount: 0, unresolvedConflictCount: 0, lastSuccessfulExportAt: null, lastError: null, missingFolderCount: 0 });
    assert.equal(response.settings.batchSize, 50);
    // LIST restore sources reads shadowContainers mapping and direct child counts only.
    const restoreSessionReceipt = await runtime.repository.createSession({ name: 'Already mapped' });
    await restoreSessionReceipt.materialized;
    const mappedSessionId = restoreSessionReceipt.value.sessionId;
    await runtime.repository.store.runTransaction(['shadowContainers'], 'readwrite', tx => {
        tx.put('shadowContainers', { containerId: mappedSessionId, bookmarkContainerId: 'folder-a', baseOrderHash: null, status: 'ok', updatedAt: 1 });
    });
    response = await runtime.handleMessage({ type: 'LIST_BOOKMARK_RESTORE_SOURCES' });
    assert.equal(response.ok, true);
    assert.equal(response.rootBookmarkId, 'root');
    assert.deepEqual(response.sources, [{ bookmarkFolderId: 'folder-a', title: 'Work [windowId:1]', mappedSessionId, childCount: 2 }]);
    // Restore rejects without confirmed:true.
    response = await runtime.handleMessage({ type: 'RESTORE_SESSION_FROM_BOOKMARKS', mode: 'new-session', bookmarkFolderId: 'folder-a' });
    assert.deepEqual({ ok: response.ok, code: response.code }, { ok: false, code: 'CONFIRMATION_REQUIRED' });
    // New session import requires forceNewSession/allowTakeover false and notifies sidebar list.
    const sessionsBefore = chrome.sentMessages.filter(message => message.type === 'SESSIONS_LIST_CHANGED').length;
    response = await runtime.handleMessage({ type: 'RESTORE_SESSION_FROM_BOOKMARKS', mode: 'new-session', bookmarkFolderId: 'folder-a', confirmed: true });
    assert.equal(response.ok, true);
    assert.deepEqual(response.sessionIds, ['restored-uuid']);
    assert.deepEqual(importerCalls.at(-1), ['importInitialFromBookmarks', { rootBookmarkId: 'root', sessionFolderIds: ['folder-a'], forceNewSession: true, allowTakeover: false }]);
    assert.equal(chrome.sentMessages.filter(message => message.type === 'SESSIONS_LIST_CHANGED').length, sessionsBefore + 1);
    assert.equal(chrome.tabOperations.filter(op => op.op === 'create' || op.op === 'update').length, 0, 'restore must never auto-navigate live tabs');
    // Already bound folder maps to BOOKMARK_FOLDER_ALREADY_BOUND coded failure envelope.
    response = await runtime.handleMessage({ type: 'RESTORE_SESSION_FROM_BOOKMARKS', mode: 'new-session', bookmarkFolderId: 'bound-folder', confirmed: true });
    assert.equal(response.ok, false);
    assert.equal(response.code, 'BOOKMARK_FOLDER_ALREADY_BOUND');
    assert.equal(response.error, 'already bound');
    // Replace session calls restoreSession with confirmation.
    const sessionReceipt = await runtime.repository.createSession({ name: 'Replace' });
    await sessionReceipt.materialized;
    response = await runtime.handleMessage({ type: 'RESTORE_SESSION_FROM_BOOKMARKS', mode: 'replace-session', bookmarkFolderId: 'folder-a', sessionId: sessionReceipt.value.sessionId, confirmed: true });
    assert.equal(response.ok, true);
    assert.deepEqual(importerCalls.at(-1), ['restoreSession', { sessionId: sessionReceipt.value.sessionId, bookmarkFolderId: 'folder-a', confirmed: true, allowTakeover: false }]);
    // Conflict listing filters pending rows only; resolution returns envelope and coded failures.
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', { conflictId: 'c1', type: 'delete', logicalId: 'l1', status: 'pending', createdAt: 1 });
        tx.put('shadowConflicts', { conflictId: 'c2', type: 'delete', logicalId: 'l2', status: 'resolved', createdAt: 2 });
    });
    response = await runtime.handleMessage({ type: 'LIST_BOOKMARK_CONFLICTS' });
    assert.equal(response.ok, true);
    assert.deepEqual(response.conflicts.map(conflict => conflict.conflictId), ['c1']);
    response = await runtime.handleMessage({ type: 'RESOLVE_BOOKMARK_CONFLICT', conflictId: 'c1', choice: 'dismiss-keep-detached' });
    assert.equal(response.ok, true);
    assert.equal(response.result.status, 'resolved');
    assert.deepEqual(callLog.at(-2), ['resolveConflict', 'c1', 'dismiss-keep-detached', { confirmed: false }]);
    await runtime.handleMessage({ type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: false });
    response = await runtime.handleMessage({ type: 'RESOLVE_BOOKMARK_CONFLICT', conflictId: 'c1', choice: 'restore-bookmark' });
    assert.equal(response.ok, false);
    assert.equal(response.code, 'SHADOW_DISABLED');
    assert.equal(sumBookmarkCalls(chrome), 0, 'shadow route handlers operate through coordinator/gateway abstractions');
});

test('static guard: background.js and core contain no legacy bookmark reload calls or hot-path getSubTree calls', () => {
    // String-aware comment stripping avoids treating "//" inside URLs/strings as comment starts and
    // removes both line and block comments before matching legacy hot-path identifiers.
    const stripComments = source => {
        let output = '';
        let index = 0;
        let quote = null;
        while (index < source.length) {
            const char = source[index];
            const next = source[index + 1];
            if (quote) {
                output += char;
                if (char === '\\' && index + 1 < source.length) {
                    output += source[index + 1];
                    index += 2;
                    continue;
                }
                if (char === quote) quote = null;
                index += 1;
                continue;
            }
            if (char === '"' || char === "'" || char === '`') {
                quote = char;
                output += char;
                index += 1;
                continue;
            }
            if (char === '/' && next === '/') {
                while (index < source.length && source[index] !== '\n') index += 1;
                continue;
            }
            if (char === '/' && next === '*') {
                index += 2;
                while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
                index = Math.min(source.length, index + 2);
                continue;
            }
            output += char;
            index += 1;
        }
        return output;
    };
    assert.equal(stripComments("const url = 'https://example.test//path'; // loadSessionFromBookmarks()\n"), "const url = 'https://example.test//path'; \n");
    assert.equal(stripComments('/* reloadSessionAndPreserveState() */ const value = 1;'), ' const value = 1;');
    const backgroundSource = fs.readFileSync(path.join(ROOT_DIR, 'src/background.js'), 'utf8');
    const coreDir = path.join(ROOT_DIR, 'src/core');
    const coreSources = fs.readdirSync(coreDir).filter(name => name.endsWith('.js')).map(name => [name, fs.readFileSync(path.join(coreDir, name), 'utf8')]);
    assert.doesNotMatch(stripComments(backgroundSource), /\b(?:loadSessionFromBookmarks|reloadSessionAndPreserveState)\s*\(/, 'background.js must not call legacy bookmark reload helpers');
    assert.doesNotMatch(stripComments(backgroundSource), /\bgetSubTree\s*\(/, 'background.js must not call bookmark getSubTree on hot paths');
    for (const [name, source] of coreSources) {
        const code = stripComments(source);
        assert.doesNotMatch(code, /\b(?:loadSessionFromBookmarks|reloadSessionAndPreserveState)\b/, `${name} must not reference legacy bookmark reload helpers`);
        if (name !== 'bookmark-gateway.js' && name !== 'bookmark-importer.js' && name !== 'bookmark-shadow.js') {
            assert.doesNotMatch(code, /\bgetSubTree\s*\(/, `${name} must not call bookmark getSubTree`);
        }
    }
    const backgroundRuntimeSource = fs.readFileSync(path.join(coreDir, 'background-runtime.js'), 'utf8');
    assert.match(backgroundRuntimeSource, /import \* as staticMruWiringModule from '\.\.\/mru\/wiring\.js';/, 'MRU wiring must be a static ES-module import for MV3 service workers');
    assert.match(backgroundRuntimeSource, /import \* as staticLegacyMigrationModule from '\.\/legacy-migration\.js';/, 'legacy migration must be a static ES-module import for MV3 service workers');
    assert.doesNotMatch(stripComments(backgroundRuntimeSource), /\bimport\s*\(/, 'MV3 service-worker runtime must not rely on dynamic import()');
});

test('windows.onRemoved calls mru.windowRemoved first, skips session cleanup for internal popups, and cleans normal/undefined/fallback windows', async () => {
    const makeBoundRuntime = async () => {
        const chrome = new FakeChrome({ windows: [] });
        const { runtime } = createRuntime({ chrome });
        await runtime.init({ isInstallation: true });
        const receipt = await runtime.repository.createSession({ name: 'Window Removal' });
        await receipt.materialized;
        const sessionId = receipt.value.sessionId;
        await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
        return { chrome, runtime, sessionId };
    };

    // Internal switcher popup: mru.windowRemoved returns true, so session cleanup must be skipped.
    {
        const { runtime, sessionId } = await makeBoundRuntime();
        const events = [];
        runtime.mru.windowRemoved = windowId => {
            events.push(['windowRemoved', windowId]);
            return true;
        };
        const originalClose = runtime.sessionService.handleNativeWindowClosed.bind(runtime.sessionService);
        runtime.sessionService.handleNativeWindowClosed = async windowId => {
            events.push(['handleNativeWindowClosed', windowId]);
            return originalClose(windowId);
        };
        await runtime.handleWindowRemoved(1);
        assert.deepEqual(events, [['windowRemoved', 1]]);
        assert.equal(runtime.sessionService.getWindowSession(1), sessionId);
    }

    // Normal window: mru.windowRemoved returns false, session binding is cleared and persisted.
    {
        const { chrome, runtime } = await makeBoundRuntime();
        const events = [];
        runtime.mru.windowRemoved = windowId => {
            events.push(`windowRemoved:${windowId}`);
            return false;
        };
        const originalClose = runtime.sessionService.handleNativeWindowClosed.bind(runtime.sessionService);
        runtime.sessionService.handleNativeWindowClosed = async windowId => {
            events.push(`handleNativeWindowClosed:${windowId}`);
            return originalClose(windowId);
        };
        await runtime.handleWindowRemoved(1);
        assert.deepEqual(events, ['windowRemoved:1', 'handleNativeWindowClosed:1']);
        assert.equal(runtime.sessionService.getWindowSession(1), null);
        const stored = await chrome.storage.local.get('windowToSession');
        assert.equal(Object.prototype.hasOwnProperty.call(stored.windowToSession ?? {}, '1'), false);
    }

    // Undefined return and the null-safe fallback adapter are both treated as non-internal.
    for (const mode of ['undefined', 'fallback']) {
        const { chrome, runtime } = await makeBoundRuntime();
        if (mode === 'undefined') {
            runtime.mru.windowRemoved = () => undefined;
        } else {
            const fallback = createFallbackMruAdapter(chrome);
            assert.notEqual(fallback.windowRemoved(1), true);
            runtime.mru = fallback;
        }
        let closedWindowId = null;
        const originalClose = runtime.sessionService.handleNativeWindowClosed.bind(runtime.sessionService);
        runtime.sessionService.handleNativeWindowClosed = async windowId => {
            closedWindowId = windowId;
            return originalClose(windowId);
        };
        await runtime.handleWindowRemoved(1);
        assert.equal(closedWindowId, 1, `${mode} must still clean the normal window binding`);
        assert.equal(runtime.sessionService.getWindowSession(1), null);
    }
});

test('disabled shadow boot makes zero bookmark calls/listeners and enabling initializes before setEnabled for both message paths', async () => {
    // Real coordinator: disabled boot skips init and every bookmark API/event subscription.
    {
        const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
        const { runtime } = createRuntime({ chrome });
        await runtime.init({ isInstallation: true });
        assert.equal(runtime.shadowCoordinator.getSettings().enabled, false);
        assert.equal(sumBookmarkCalls(chrome), 0, 'disabled boot must make zero bookmark API calls');
        assert.equal(sumBookmarkEventAdds(chrome), 0, 'disabled boot must subscribe zero bookmark events');
        const order = [];
        const originalInit = runtime.shadowCoordinator.init.bind(runtime.shadowCoordinator);
        const originalSetEnabled = runtime.shadowCoordinator.setEnabled.bind(runtime.shadowCoordinator);
        runtime.shadowCoordinator.init = async () => {
            order.push('init');
            return originalInit();
        };
        runtime.shadowCoordinator.setEnabled = async enabled => {
            order.push(`setEnabled:${enabled}`);
            return originalSetEnabled(enabled);
        };
        const response = await runtime.handleMessage({ type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: true });
        assert.equal(response.ok, true);
        assert.equal(response.settings.enabled, true);
        assert.ok(order.includes('init'));
        assert.ok(order.indexOf('init') < order.indexOf('setEnabled:true'), 'init must precede setEnabled(true)');
        assert.ok(sumBookmarkEventAdds(chrome) > 0, 'enabled transition registers bookmark listeners');
    }

    // Fake coordinator isolates the exact init-before-enable ordering for both enabling messages.
    for (const message of [
        { type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: true },
        { type: 'SET_BOOKMARK_SHADOW_SETTINGS', settings: { enabled: true, batchSize: 25 } }
    ]) {
        const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
        const coordinator = createFakeShadowCoordinator({ enabled: false });
        const { runtime } = createRuntime({ chrome, bookmarkShadow: coordinator });
        await runtime.init({ isInstallation: true });
        assert.deepEqual(coordinator.calls, [], 'disabled boot must not invoke coordinator init');
        const response = await runtime.handleMessage(message);
        assert.equal(response.ok, true);
        assert.equal(response.settings.enabled, true);
        const initCalls = coordinator.calls.filter(entry => entry[0] === 'init');
        const enableIndex = coordinator.calls.findIndex(entry => entry[0] === 'setEnabled' && entry[1] === true);
        const initIndex = coordinator.calls.findIndex(entry => entry[0] === 'init');
        assert.equal(initCalls.length, 1);
        assert.ok(initIndex >= 0 && enableIndex > initIndex, JSON.stringify(coordinator.calls));
        assert.equal(sumBookmarkCalls(chrome), 0);
    }
});

test('dynamic import seams log module-not-found/evaluation failures and missing exports/factories while preserving fallbacks', async () => {
    const makeLogger = () => {
        const entries = [];
        return {
            entries,
            logger: {
                log() {},
                error(...args) { entries.push(['error', ...args]); },
                warn(...args) { entries.push(['warn', ...args]); }
            }
        };
    };

    // Module-not-found and evaluation-throw logging for both loader functions.
    for (const [label, loader, expectedMissing, expectedEval] of [
        ['MRU', loadMruWiringModule, /MRU wiring module is not present yet/, /Failed to load MRU wiring module/],
        ['legacy', loadLegacyMigrationModule, /Legacy migration module is not present yet/, /Failed to load legacy migration module/]
    ]) {
        const missing = Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' });
        const missingLog = makeLogger();
        assert.equal(await loader(missingLog.logger, async () => { throw missing; }), null, `${label} missing module fallback`);
        assert.equal(missingLog.entries.length, 1);
        assert.equal(missingLog.entries[0][0], 'warn');
        assert.match(String(missingLog.entries[0][1]), expectedMissing);
        assert.equal(missingLog.entries[0][2], missing, `${label} missing warning includes the error object`);

        const evalError = new Error(`${label} module evaluation exploded`);
        const evalLog = makeLogger();
        assert.equal(await loader(evalLog.logger, async () => { throw evalError; }), null, `${label} evaluation failure fallback`);
        assert.equal(evalLog.entries.length, 1);
        assert.equal(evalLog.entries[0][0], 'warn');
        assert.match(String(evalLog.entries[0][1]), expectedEval);
        assert.match(String(evalLog.entries[0][1]), /module evaluation exploded/);
        assert.equal(evalLog.entries[0][2], evalError);

        const successLog = makeLogger();
        const successModule = label === 'MRU'
            ? { createMruChromeAdapter() {} }
            : { async runLegacyMigration() { return { ran: true }; } };
        assert.equal(await loader(successLog.logger, async () => successModule), successModule);
        assert.equal(successLog.entries.length, 0, `${label} success path logs no warnings`);
    }

    // Injected runtime loaders that reject still leave safe fallback services and log warnings with errors.
    {
        const chrome = new FakeChrome({ windows: [] });
        const { runtime, logs } = createRuntime({
            chrome,
            mruWiring: async () => { throw new Error('mru evaluation boom'); },
            legacyMigration: async () => { throw new Error('legacy evaluation boom'); }
        });
        await runtime.init({ isInstallation: true });
        assert.equal(runtime.mru.fallback, true);
        assert.ok(logs.some(([level, message, error]) => level === 'warn' && /Failed to load MRU wiring module/.test(String(message)) && error?.message === 'mru evaluation boom'));
        assert.ok(logs.some(([level, message, error]) => level === 'warn' && /Failed to load legacy migration module/.test(String(message)) && error?.message === 'legacy evaluation boom'));
    }

    // Missing factory/export, factory returning null, and factory throw warnings.
    {
        const chrome = new FakeChrome({ windows: [] });
        const { runtime, logs } = createRuntime({ chrome, mruWiring: {}, legacyMigration: {} });
        await runtime.init({ isInstallation: true });
        assert.equal(runtime.mru.fallback, true);
        assert.ok(logs.some(([level, message]) => level === 'warn' && /does not export createMruChromeAdapter/.test(String(message))));
        assert.ok(logs.some(([level, message]) => level === 'warn' && /does not export runLegacyMigration/.test(String(message))));
    }
    {
        const chrome = new FakeChrome({ windows: [] });
        const { runtime, logs } = createRuntime({ chrome, mruWiring: { createMruChromeAdapter: () => null } });
        await runtime.init({ isInstallation: true });
        assert.equal(runtime.mru.fallback, true);
        assert.ok(logs.some(([level, message]) => level === 'warn' && /did not return an adapter/.test(String(message))));
    }
    {
        const chrome = new FakeChrome({ windows: [] });
        const { runtime, logs } = createRuntime({
            chrome,
            mruWiring: { createMruChromeAdapter() { throw new Error('factory boom'); } }
        });
        await runtime.init({ isInstallation: true });
        assert.equal(runtime.mru.fallback, true);
        assert.ok(logs.some(([level, message, error]) => level === 'warn' && /Failed to construct MRU adapter/.test(String(message)) && error?.message === 'factory boom'));
    }
});

test('RESOLVE_BOOKMARK_CONFLICT delete-logical captures MRU before resolve, closes tab/session native tabs, and leaves group child tabs open', async () => {
    const seedConflictSession = async (runtime, name) => {
        const receipt = await runtime.repository.createSession({ name });
        await receipt.materialized;
        return receipt.value.sessionId;
    };

    // Tab (delete) conflict: MRU capture -> coordinator resolve -> native tab close.
    {
        const chrome = new FakeChrome({ windows: [] });
        const { runtime } = createRuntime({ chrome });
        await runtime.init({ isInstallation: true });
        runtime.liveSync.stop();
        const sessionId = await seedConflictSession(runtime, 'Tab Conflict');
        const tabReceipt = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://conflict.test/', title: 'Conflict Tab' });
        await tabReceipt.materialized;
        const logicalId = tabReceipt.value.logicalId;
        chrome.addWindow({ id: 1 });
        const native = chrome.addTab({ id: 701, windowId: 1, url: 'https://conflict.test/', title: 'Conflict Tab', active: true });
        const linkReceipt = await runtime.repository.attachLive({ nativeTabId: native.id, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: native.url, lastKnownTitle: native.title }, logicalId);
        await linkReceipt.materialized;
        await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', { conflictId: 'tab-conflict', type: 'delete', logicalId, bookmarkId: 'bm-tab', status: 'pending', createdAt: 1 });
        });
        const events = [];
        runtime.mru.captureLogicalDeletion = async snapshots => { events.push(['capture', clone(snapshots)]); };
        runtime.shadowCoordinator.resolveConflict = async (conflictId, choice, options) => {
            events.push(['resolve', conflictId, choice, options]);
            return { conflictId, choice, status: 'resolved' };
        };
        const originalRemove = chrome.tabs.remove;
        chrome.tabs.remove = async ids => {
            events.push(['remove', clone(ids)]);
            return originalRemove(ids);
        };
        const response = await runtime.handleMessage({ type: 'RESOLVE_BOOKMARK_CONFLICT', conflictId: 'tab-conflict', choice: 'delete-logical', confirmed: true });
        assert.equal(response.ok, true);
        assert.deepEqual(response.result, { conflictId: 'tab-conflict', choice: 'delete-logical', status: 'resolved' });
        assert.ok(response.settings && response.status, 'envelope keeps settings/status');
        assert.deepEqual(events.map(entry => entry[0]), ['capture', 'resolve', 'remove']);
        assert.deepEqual(events[0][1], [{ logicalId, title: 'Conflict Tab', url: 'https://conflict.test/', sessionId }]);
        assert.deepEqual(events[1], ['resolve', 'tab-conflict', 'delete-logical', { confirmed: true }]);
        assert.deepEqual(events[2][1], [701]);
        assert.ok(chrome.removedTabIds.includes(701));
    }

    // Unconfirmed delete-logical is rejected without capture, tab closure, or cleanup.
    {
        const chrome = new FakeChrome({ windows: [] });
        const coordinator = createFakeShadowCoordinator({
            enabled: false,
            onResolve: ({ choice, options }) => {
                if (choice === 'delete-logical' && options.confirmed !== true) {
                    const error = new Error('delete-logical requires confirmed: true');
                    error.code = 'CONFIRMATION_REQUIRED';
                    throw error;
                }
                return { conflictId: 'unconfirmed', choice, status: 'resolved' };
            }
        });
        const { runtime } = createRuntime({ chrome, bookmarkShadow: coordinator });
        await runtime.init({ isInstallation: true });
        runtime.liveSync.stop();
        const sessionId = await seedConflictSession(runtime, 'Unconfirmed');
        const tabReceipt = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://keep.test/', title: 'Keep Tab' });
        await tabReceipt.materialized;
        chrome.addTab({ id: 702, windowId: 1, url: 'https://keep.test/', title: 'Keep Tab', active: true });
        await runtime.repository.attachLive({ nativeTabId: 702, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://keep.test/', lastKnownTitle: 'Keep Tab' }, tabReceipt.value.logicalId);
        await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', { conflictId: 'unconfirmed', type: 'delete', logicalId: tabReceipt.value.logicalId, bookmarkId: 'bm-keep', status: 'pending', createdAt: 1 });
        });
        let captures = 0;
        runtime.mru.captureLogicalDeletion = async () => { captures += 1; };
        const response = await runtime.handleMessage({ type: 'RESOLVE_BOOKMARK_CONFLICT', conflictId: 'unconfirmed', choice: 'delete-logical' });
        assert.equal(response.ok, false);
        assert.equal(response.code, 'CONFIRMATION_REQUIRED');
        assert.equal(captures, 0);
        assert.equal(chrome.removedTabIds.includes(702), false);
        assert.ok(chrome._tabs.has(702), 'unconfirmed rejection leaves native tab open');
        assert.ok(await runtime.repository.getNode(tabReceipt.value.logicalId), 'unconfirmed rejection leaves logical node intact');
    }

    // Group/folder conflict: surviving child tabs keep their logical nodes and native tabs open.
    {
        const chrome = new FakeChrome({ windows: [] });
        const coordinator = createFakeShadowCoordinator({ enabled: false });
        const { runtime } = createRuntime({ chrome, bookmarkShadow: coordinator });
        await runtime.init({ isInstallation: true });
        runtime.liveSync.stop();
        const sessionId = await seedConflictSession(runtime, 'Group Conflict');
        const outer = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Outer', color: 'blue' });
        await outer.materialized;
        const inner = await runtime.repository.createGroup({ sessionId, containerId: outer.value.logicalId, name: 'Inner', color: 'red' });
        await inner.materialized;
        const childA = await runtime.repository.createTab({ sessionId, containerId: inner.value.logicalId, url: 'https://child-a.test/', title: 'Child A' });
        await childA.materialized;
        const childB = await runtime.repository.createTab({ sessionId, containerId: outer.value.logicalId, url: 'https://child-b.test/', title: 'Child B' });
        await childB.materialized;
        chrome.addWindow({ id: 1 });
        chrome.addTab({ id: 711, windowId: 1, url: 'https://child-a.test/', title: 'Child A', active: true });
        chrome.addTab({ id: 712, windowId: 1, url: 'https://child-b.test/', title: 'Child B', active: false });
        await runtime.repository.attachLive({ nativeTabId: 711, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://child-a.test/', lastKnownTitle: 'Child A' }, childA.value.logicalId);
        await runtime.repository.attachLive({ nativeTabId: 712, windowId: 1, nativeGroupId: -1, lastKnownIndex: 1, lastKnownUrl: 'https://child-b.test/', lastKnownTitle: 'Child B' }, childB.value.logicalId);
        await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', { conflictId: 'folder-conflict', type: 'folder', logicalId: outer.value.logicalId, bookmarkId: 'bm-folder', status: 'pending', createdAt: 1 });
        });
        let captures = 0;
        runtime.mru.captureLogicalDeletion = async () => { captures += 1; };
        const response = await runtime.handleMessage({ type: 'RESOLVE_BOOKMARK_CONFLICT', conflictId: 'folder-conflict', choice: 'delete-logical', confirmed: true });
        assert.equal(response.ok, true);
        assert.equal(captures, 0, 'surviving group children are not MRU-captured');
        assert.equal(chrome.removedTabIds.includes(711), false, 'surviving child A native tab stays open');
        assert.equal(chrome.removedTabIds.includes(712), false, 'surviving child B native tab stays open');
    }

    // Session-folder conflict: deletes session, closes regular native tab, retains protected/internal tabs,
    // clears bound windows in memory + storage, and notifies session list/meta.
    {
        const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
        const { runtime } = createRuntime({ chrome });
        await runtime.init({ isInstallation: true });
        runtime.liveSync.stop();
        const sessionId = await seedConflictSession(runtime, 'Session Conflict');
        const otherSessionId = await seedConflictSession(runtime, 'Other Session');
        const makeLiveTab = async (id, url, title, session = sessionId) => {
            const receipt = await runtime.repository.createTab({ sessionId: session, containerId: session, url, title });
            await receipt.materialized;
            chrome.addTab({ id, windowId: 1, url, title, active: id === 801 });
            const link = await runtime.repository.attachLive({ nativeTabId: id, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: url, lastKnownTitle: title }, receipt.value.logicalId);
            await link.materialized;
            return receipt.value.logicalId;
        };
        await makeLiveTab(801, 'https://regular.test/', 'Regular');
        await makeLiveTab(802, 'https://protected.test/', 'Protected');
        const internalUrl = chrome.runtime.getURL('mru/popup.html?bridge=workspace');
        await makeLiveTab(803, internalUrl, 'Internal');
        runtime.sessionService.protectedBridgeTabIds.add(802);
        runtime.liveSync.addProtectedTabId(802);
        chrome.addWindow({ id: 1 });
        chrome.addWindow({ id: 2 });
        chrome.addWindow({ id: 3 });
        await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
        await runtime.sessionService.bindWindowToSession(2, sessionId, { syncLive: false, scheduleShadow: false });
        await runtime.sessionService.bindWindowToSession(3, otherSessionId, { syncLive: false, scheduleShadow: false });
        await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', { conflictId: 'session-conflict', type: 'session-folder', logicalId: sessionId, bookmarkId: 'bm-session', status: 'pending', createdAt: 1 });
        });
        chrome.sentMessages.length = 0;
        const response = await runtime.handleMessage({ type: 'RESOLVE_BOOKMARK_CONFLICT', conflictId: 'session-conflict', choice: 'delete-logical', confirmed: true });
        assert.equal(response.ok, true);
        assert.equal(response.result.status, 'resolved');
        assert.equal(await runtime.repository.getSession(sessionId), null, 'coordinator deletes the conflicted session');
        assert.ok(chrome.removedTabIds.includes(801), 'regular native tab closed');
        assert.equal(chrome.removedTabIds.includes(802), false, 'protected bridge tab retained');
        assert.equal(chrome.removedTabIds.includes(803), false, 'internal MRU tab retained');
        assert.ok(chrome._tabs.has(802) && chrome._tabs.has(803));
        assert.equal(runtime.sessionService.getWindowSession(1), null);
        assert.equal(runtime.sessionService.getWindowSession(2), null);
        assert.equal(runtime.sessionService.getWindowSession(3), otherSessionId);
        const stored = await chrome.storage.local.get('windowToSession');
        assert.deepEqual(stored.windowToSession, { 3: otherSessionId });
        assert.ok(chrome.sentMessages.some(message => message.type === 'SESSIONS_LIST_CHANGED'));
        const sessionMetaMessages = chrome.sentMessages.filter(message => message.type === 'SESSION_META');
        assert.ok(sessionMetaMessages.some(message => message.windowId === 1 && message.sessionMeta === null));
        assert.ok(sessionMetaMessages.some(message => message.windowId === 2 && message.sessionMeta === null));
        assert.equal(sumBookmarkCalls(chrome), 0, 'disabled shadow conflict resolution makes zero bookmark calls');
    }
});

test('GET_CURRENT_SESSION_STATE default returns bounded metadata with no container walk; legacy flag retains full snapshot', async () => {
    const setup = async runtimeOptions => {
        const chrome = new FakeChrome({ windows: [] });
        const { runtime } = createRuntime({ chrome, runtimeOptions });
        await runtime.init({ isInstallation: true });
        const receipt = await runtime.repository.createSession({ name: 'Bounded Session' });
        await receipt.materialized;
        const sessionId = receipt.value.sessionId;
        const tab = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://bounded.test/', title: 'Bounded Tab' });
        await tab.materialized;
        const group = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Bounded Group', color: 'blue' });
        await group.materialized;
        await runtime.sessionService.bindWindowToSession(5, sessionId, { syncLive: false, scheduleShadow: false });
        const pageRequests = [];
        const originalPage = runtime.repository.getContainerPage.bind(runtime.repository);
        runtime.repository.getContainerPage = async (...args) => {
            pageRequests.push(args);
            return originalPage(...args);
        };
        return { runtime, sessionId, pageRequests };
    };

    const { runtime, sessionId, pageRequests } = await setup();
    const response = await runtime.handleMessage({ type: 'GET_CURRENT_SESSION_STATE', windowId: 5 });
    assert.equal(response.session.sessionId, sessionId);
    assert.equal(response.session.name, 'Bounded Session');
    assert.equal(response.session.windowId, 5);
    assert.equal(response.session.logicalTabCount, 1);
    assert.equal(response.session.rootItemCount, 2);
    assert.equal(response.session.lastActiveLogicalId, null);
    assert.equal(Object.prototype.hasOwnProperty.call(response.session, 'logicalTabs'), false, 'default response has no full logicalTabs');
    assert.equal(Object.prototype.hasOwnProperty.call(response.session, 'groups'), false, 'default response has no full group map');
    assert.equal(pageRequests.length, 0, 'default GET_CURRENT_SESSION_STATE never walks containers');
    assert.deepEqual(await runtime.handleMessage({ type: 'GET_CURRENT_SESSION_STATE', windowId: 99 }), { session: null });

    const legacy = await setup({ legacyFullStateCompatibility: true });
    const legacyResponse = await legacy.runtime.handleMessage({ type: 'GET_CURRENT_SESSION_STATE', windowId: 5 });
    assert.equal(legacyResponse.session.sessionId, legacy.sessionId);
    assert.ok(Array.isArray(legacyResponse.session.logicalTabs));
    assert.equal(legacyResponse.session.logicalTabs.length, 1);
    assert.ok(legacyResponse.session.groups && typeof legacyResponse.session.groups === 'object');
    assert.ok(legacy.pageRequests.length > 0, 'explicit legacy flag retains full walk for legacy fixtures');
});

test('ADD_NEW_TAB trims URL, honors anchor placement, and falls back to direct logical creation if natural import misses', async () => {
    // Anchor + URL trimming path.
    {
        const chrome = new FakeChrome({
            windows: [{ id: 1 }],
            tabs: [
                { id: 11, windowId: 1, url: 'https://one.test/', title: 'One', active: true, groupId: -1 },
                { id: 12, windowId: 1, url: 'https://two.test/', title: 'Two', active: false, groupId: -1 }
            ]
        });
        const { runtime } = createRuntime({ chrome });
        await runtime.init({ isInstallation: true });
        const sessionId = runtime.sessionService.getWindowSession(1);
        const anchorLogicalId = runtime.repository.liveByNativeTabId.get(12);
        assert.ok(anchorLogicalId);
        const created = await runtime.handleMessage({
            type: 'ADD_NEW_TAB',
            windowId: 1,
            url: '  https://anchored.test/path  ',
            anchorLogicalId
        });
        assert.equal(created.success, true);
        assert.ok(created.logicalId);
        const createOp = chrome.tabOperations.filter(operation => operation.op === 'create').at(-1);
        assert.equal(createOp.data.url, 'https://anchored.test/path');
        const anchorTab = await chrome.tabs.get(12);
        const createdTab = await chrome.tabs.get(created.tabId);
        assert.equal(createdTab.index, anchorTab.index + 1);
        const node = await runtime.repository.getNode(created.logicalId);
        assert.equal(node.url, 'https://anchored.test/path');
        assert.equal(node.containerId, sessionId);
        const page = await runtime.repository.getContainerPage(sessionId, { limit: 20 });
        const order = page.items.map(item => item.logicalId);
        assert.equal(order.indexOf(created.logicalId), order.indexOf(anchorLogicalId) + 1);
        assert.equal(sumBookmarkCalls(chrome), 0);
    }

    // Fallback path: LiveTabSync stopped so mapping never appears; direct logical create + attachLive.
    {
        const chrome = new FakeChrome({
            windows: [{ id: 1 }],
            tabs: [{ id: 21, windowId: 1, url: 'https://base.test/', title: 'Base', active: true, groupId: -1 }]
        });
        let clockTicks = 0;
        const { runtime } = createRuntime({
            chrome,
            runtimeOptions: { clock: () => { clockTicks += 5000; return clockTicks; } }
        });
        await runtime.init({ isInstallation: true });
        const sessionId = runtime.sessionService.getWindowSession(1);
        runtime.liveSync.stop();
        const fallback = await runtime.handleMessage({
            type: 'ADD_NEW_TAB',
            windowId: 1,
            url: 'https://fallback.test/',
            title: 'Fallback Tab'
        });
        assert.equal(fallback.success, true);
        assert.ok(fallback.logicalId, 'fallback returns a real logicalId');
        assert.equal(runtime.repository.liveByNativeTabId.get(fallback.tabId), fallback.logicalId);
        const node = await runtime.repository.getNode(fallback.logicalId);
        assert.equal(node.url, 'https://fallback.test/');
        assert.equal(node.title, 'Fallback Tab');
        assert.equal(node.containerId, sessionId);
        assert.equal(sumBookmarkCalls(chrome), 0);
    }
});

test('handleTabCreated skips bridge cleanup while sessionService.switchingWindows owns the window', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const bridgeUrl = 'chrome-extension://fixture/mru/popup.html?bridge=workspace';
    chrome.addWindow({ id: 1 });
    const bridgeTab = chrome.addTab({ id: 901, windowId: 1, url: bridgeUrl, title: 'Bridge', active: true });
    const userTab = chrome.addTab({ id: 902, windowId: 1, url: 'https://user.test/', title: 'User', active: false });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    runtime.sessionService.switchingWindows.add(1);
    await runtime.handleTabCreated({ ...userTab });
    assert.equal(chrome.removedTabIds.includes(bridgeTab.id), false, 'bridge retained while session switch owns windows');
    assert.ok(chrome._tabs.has(bridgeTab.id));
    runtime.sessionService.switchingWindows.delete(1);
    await runtime.handleTabCreated({ ...userTab });
    assert.ok(chrome.removedTabIds.includes(bridgeTab.id), 'ordinary user tab replaces bridge after switch ownership clears');
});

test('onMessage listener returns true immediately, shares one core init across concurrent messages, and responds once when handler throws', async () => {
    const chrome = new FakeChrome({ windows: [] });
    const coordinator = createFakeShadowCoordinator({ enabled: true });
    const { runtime, logs } = createRuntime({ chrome, bookmarkShadow: coordinator });
    runtime.attachChromeListeners(chrome);
    const listener = [...chrome.events.onMessage.listeners][0];
    assert.equal(typeof listener, 'function');
    const responses = [];
    const firstReturn = listener({ type: 'GET_SESSION_LIST' }, {}, response => responses.push(['first', response]));
    const secondReturn = listener({ type: 'GET_SESSIONS_LIST' }, {}, response => responses.push(['second', response]));
    assert.equal(firstReturn, true);
    assert.equal(secondReturn, true);
    await waitUntil(() => responses.length === 2);
    assert.equal(responses.length, 2, 'each response delivered once');
    assert.equal(coordinator.initCalls, 1, 'concurrent messages share one core initialization');
    assert.equal(responses.find(([label]) => label === 'first')[1].sessions.length, 0);
    assert.equal(responses.find(([label]) => label === 'second')[1].sessions.length, 0);

    runtime.handleMessage = async () => { throw new Error('listener boom'); };
    const thrownResponses = [];
    const thrownReturn = listener({ type: 'ANY_MESSAGE' }, {}, response => thrownResponses.push(response));
    assert.equal(thrownReturn, true);
    await waitUntil(() => thrownResponses.length === 1);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(thrownResponses.length, 1, 'throwing handler calls sendResponse exactly once');
    assert.deepEqual(thrownResponses[0], { error: 'listener boom' });
    assert.ok(logs.some(([level, message, error]) => level === 'error' && /Message handler error/.test(String(message)) && error?.message === 'listener boom'));
});

test('RESOLVE_BOOKMARK_CONFLICT session-folder delete-logical captures MRU snapshots for all live tabs before resolve', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    runtime.liveSync.stop();
    const seedSession = async name => {
        const receipt = await runtime.repository.createSession({ name });
        await receipt.materialized;
        return receipt.value.sessionId;
    };
    const sessionId = await seedSession('Session Capture');
    const otherSessionId = await seedSession('Other Session');
    const createLiveTab = async (nativeId, windowId, title, url) => {
        const receipt = await runtime.repository.createTab({ sessionId, containerId: sessionId, url, title });
        await receipt.materialized;
        chrome.addTab({ id: nativeId, windowId, url, title, active: windowId === 1 });
        const link = await runtime.repository.attachLive({
            nativeTabId: nativeId,
            windowId,
            nativeGroupId: -1,
            lastKnownIndex: 0,
            lastKnownUrl: url,
            lastKnownTitle: title
        }, receipt.value.logicalId);
        await link.materialized;
        return receipt.value.logicalId;
    };
    const liveBound = await createLiveTab(901, 1, 'Live Bound', 'https://live-bound.test/');
    const liveInOtherWindow = await createLiveTab(902, 2, 'Live Other Window', 'https://live-other.test/');
    const savedReceipt = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://saved.test/', title: 'Saved Only' });
    await savedReceipt.materialized;
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
    await runtime.sessionService.bindWindowToSession(2, otherSessionId, { syncLive: false, scheduleShadow: false });
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'session-capture',
            type: 'session-folder',
            logicalId: sessionId,
            bookmarkId: 'bm-session-capture',
            status: 'pending',
            createdAt: 1
        });
    });
    const events = [];
    runtime.mru.captureLogicalDeletion = async snapshots => { events.push(['capture', clone(snapshots)]); };
    const originalResolve = runtime.shadowCoordinator.resolveConflict.bind(runtime.shadowCoordinator);
    runtime.shadowCoordinator.resolveConflict = async (...args) => {
        events.push(['resolve']);
        return originalResolve(...args);
    };
    const originalRemove = chrome.tabs.remove;
    chrome.tabs.remove = async ids => {
        events.push(['remove', clone(ids)]);
        return originalRemove(ids);
    };
    const response = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'session-capture',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(response.ok, true);
    assert.equal(response.result.status, 'resolved');
    assert.deepEqual(events.map(entry => entry[0]), ['capture', 'resolve', 'remove']);
    const captured = [...events[0][1]].sort((left, right) => left.logicalId.localeCompare(right.logicalId));
    const expected = [
        { logicalId: liveBound, title: 'Live Bound', url: 'https://live-bound.test/', sessionId },
        { logicalId: liveInOtherWindow, title: 'Live Other Window', url: 'https://live-other.test/', sessionId }
    ].sort((left, right) => left.logicalId.localeCompare(right.logicalId));
    assert.deepEqual(captured, expected, 'captures every live tab of the deleted session including unbound-window links');
    assert.equal(captured.some(snapshot => snapshot.logicalId === savedReceipt.value.logicalId), false, 'saved-only tabs are not captured');
    assert.deepEqual(events[2][1].slice().sort((a, b) => a - b), [901, 902]);
    assert.ok(chrome.removedTabIds.includes(901) && chrome.removedTabIds.includes(902));
    assert.equal(await runtime.repository.getSession(sessionId), null);
    assert.equal(runtime.sessionService.getWindowSession(1), null);
    assert.equal(runtime.sessionService.getWindowSession(2), otherSessionId);
});

test('RESOLVE_BOOKMARK_CONFLICT session-folder edge cases skip capture for resolved/zero-live conflicts and reject unconfirmed', async () => {
    const setup = async (name, { live = true } = {}) => {
        const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
        const { runtime } = createRuntime({ chrome });
        await runtime.init({ isInstallation: true });
        runtime.liveSync.stop();
        const receipt = await runtime.repository.createSession({ name });
        await receipt.materialized;
        const sessionId = receipt.value.sessionId;
        const tab = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: `https://${name}.test/`, title: name });
        await tab.materialized;
        if (live) {
            chrome.addTab({ id: 911, windowId: 1, url: tab.value.url, title: tab.value.title, active: true });
            const link = await runtime.repository.attachLive({
                nativeTabId: 911,
                windowId: 1,
                nativeGroupId: -1,
                lastKnownIndex: 0,
                lastKnownUrl: tab.value.url,
                lastKnownTitle: tab.value.title
            }, tab.value.logicalId);
            await link.materialized;
        }
        await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
        return { chrome, runtime, sessionId, tabLogicalId: tab.value.logicalId };
    };

    // Already-resolved conflict: no capture, no close, no binding cleanup.
    {
        const { chrome, runtime, sessionId } = await setup('AlreadyResolved');
        await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', {
                conflictId: 'session-resolved',
                type: 'session-folder',
                logicalId: sessionId,
                bookmarkId: 'bm-resolved',
                status: 'resolved',
                resolution: 'delete-logical',
                createdAt: 1
            });
        });
        let captures = 0;
        runtime.mru.captureLogicalDeletion = async () => { captures += 1; };
        const response = await runtime.handleMessage({
            type: 'RESOLVE_BOOKMARK_CONFLICT',
            conflictId: 'session-resolved',
            choice: 'delete-logical',
            confirmed: true
        });
        assert.equal(response.ok, true);
        assert.equal(response.result.alreadyResolved, true);
        assert.equal(captures, 0);
        assert.equal(chrome.removedTabIds.includes(911), false);
        assert.ok(chrome._tabs.has(911));
        assert.ok(await runtime.repository.getSession(sessionId));
        assert.equal(runtime.sessionService.getWindowSession(1), sessionId);
    }

    // Zero live tabs: no capture, session still deleted.
    {
        const { runtime, sessionId } = await setup('ZeroLive', { live: false });
        await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', {
                conflictId: 'session-zero-live',
                type: 'session-folder',
                logicalId: sessionId,
                bookmarkId: 'bm-zero',
                status: 'pending',
                createdAt: 1
            });
        });
        let captures = 0;
        runtime.mru.captureLogicalDeletion = async () => { captures += 1; };
        const response = await runtime.handleMessage({
            type: 'RESOLVE_BOOKMARK_CONFLICT',
            conflictId: 'session-zero-live',
            choice: 'delete-logical',
            confirmed: true
        });
        assert.equal(response.ok, true);
        assert.equal(captures, 0);
        assert.equal(await runtime.repository.getSession(sessionId), null);
        assert.equal(runtime.sessionService.getWindowSession(1), null);
    }

    // Unconfirmed or missing confirmed: coded envelope, no capture/close/clear.
    {
        const { chrome, runtime, sessionId, tabLogicalId } = await setup('SessionUnconfirmed');
        await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', {
                conflictId: 'session-unconfirmed',
                type: 'session-folder',
                logicalId: sessionId,
                bookmarkId: 'bm-unconfirmed',
                status: 'pending',
                createdAt: 1
            });
        });
        let captures = 0;
        runtime.mru.captureLogicalDeletion = async () => { captures += 1; };
        for (const request of [
            { conflictId: 'session-unconfirmed', choice: 'delete-logical' },
            { conflictId: 'session-unconfirmed', choice: 'delete-logical', confirmed: false }
        ]) {
            const response = await runtime.handleMessage({ type: 'RESOLVE_BOOKMARK_CONFLICT', ...request });
            assert.equal(response.ok, false);
            assert.equal(response.code, 'CONFIRMATION_REQUIRED');
            assert.match(String(response.error), /confirmed: true/);
        }
        assert.equal(captures, 0);
        assert.ok(chrome._tabs.has(911));
        assert.ok(await runtime.repository.getSession(sessionId));
        assert.ok(await runtime.repository.getNode(tabLogicalId));
        assert.equal(runtime.sessionService.getWindowSession(1), sessionId);
    }
});

test('RESOLVE_BOOKMARK_CONFLICT folder/group conflict keeps surviving child logical tabs and native tabs open', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    runtime.liveSync.stop();
    const sessionReceipt = await runtime.repository.createSession({ name: 'Folder Conflict' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    const outer = await runtime.repository.createGroup({ sessionId, containerId: sessionId, name: 'Outer', color: 'blue' });
    await outer.materialized;
    const inner = await runtime.repository.createGroup({ sessionId, containerId: outer.value.logicalId, name: 'Inner', color: 'red' });
    await inner.materialized;
    const liveChild = await runtime.repository.createTab({ sessionId, containerId: inner.value.logicalId, url: 'https://child.test/', title: 'Live Child' });
    await liveChild.materialized;
    const savedChild = await runtime.repository.createTab({ sessionId, containerId: outer.value.logicalId, url: 'https://saved-child.test/', title: 'Saved Child' });
    await savedChild.materialized;
    chrome.addWindow({ id: 1 });
    chrome.addTab({ id: 921, windowId: 1, url: 'https://child.test/', title: 'Live Child', active: true });
    const linkReceipt = await runtime.repository.attachLive({
        nativeTabId: 921,
        windowId: 1,
        nativeGroupId: -1,
        lastKnownIndex: 0,
        lastKnownUrl: 'https://child.test/',
        lastKnownTitle: 'Live Child'
    }, liveChild.value.logicalId);
    await linkReceipt.materialized;
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'folder-real',
            type: 'folder',
            logicalId: outer.value.logicalId,
            bookmarkId: 'bm-folder-real',
            status: 'pending',
            createdAt: 1
        });
    });
    let captures = 0;
    runtime.mru.captureLogicalDeletion = async () => { captures += 1; };
    const response = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'folder-real',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(response.ok, true);
    assert.equal(await runtime.repository.getNode(outer.value.logicalId), null, 'group container deleted');
    const reparentedInner = await runtime.repository.getNode(inner.value.logicalId);
    assert.ok(reparentedInner, 'nested group survives');
    assert.equal(reparentedInner.containerId, sessionId, 'nested group reparented to session root');
    const survivingLiveChild = await runtime.repository.getNode(liveChild.value.logicalId);
    assert.ok(survivingLiveChild, 'live child logical tab survives');
    assert.equal(survivingLiveChild.containerId, inner.value.logicalId);
    assert.ok(await runtime.repository.getNode(savedChild.value.logicalId), 'saved child logical tab survives');
    assert.equal((await runtime.repository.getLiveLinksForLogical(liveChild.value.logicalId)).length, 1, 'surviving child live link retained');
    assert.equal(chrome.removedTabIds.includes(921), false, 'surviving child native tab is not closed');
    assert.ok(chrome._tabs.has(921));
    assert.equal(captures, 0);
});

test('RESOLVE_BOOKMARK_CONFLICT session-folder delete-logical uses action-time committed live links without catch-up', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    runtime.liveSync.stop();
    assert.equal(typeof runtime.repository.materializePending, 'undefined', 'repository exposes no deferred materialization barrier');
    const sessionReceipt = await runtime.repository.createSession({ name: 'Committed Delete' });
    const sessionId = sessionReceipt.value.sessionId;
    const tab = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://committed-delete.test/', title: 'Committed Tab' });
    chrome.addWindow({ id: 1 });
    chrome.addTab({ id: 931, windowId: 1, url: tab.value.url, title: tab.value.title, active: true });
    await runtime.repository.attachLive({
        nativeTabId: 931,
        windowId: 1,
        nativeGroupId: -1,
        lastKnownIndex: 0,
        lastKnownUrl: tab.value.url,
        lastKnownTitle: tab.value.title
    }, tab.value.logicalId);
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'session-committed',
            type: 'session-folder',
            logicalId: sessionId,
            bookmarkId: 'bm-committed',
            status: 'pending',
            createdAt: 1
        });
    });
    let captures = 0;
    runtime.mru.captureLogicalDeletion = async () => { captures += 1; };
    const response = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'session-committed',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(response.ok, true);
    assert.equal(captures, 1);
    assert.ok(chrome.removedTabIds.includes(931));
    assert.equal(await runtime.repository.getSession(sessionId), null);
});

test('RESOLVE_BOOKMARK_CONFLICT logs MRU capture failure and still resolves deletion', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
    const { runtime, logs } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    runtime.liveSync.stop();
    const sessionReceipt = await runtime.repository.createSession({ name: 'Capture Failure' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    const tab = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://capture-fail.test/', title: 'Capture Fail Tab' });
    await tab.materialized;
    chrome.addWindow({ id: 1 });
    chrome.addTab({ id: 932, windowId: 1, url: tab.value.url, title: tab.value.title, active: true });
    const link = await runtime.repository.attachLive({
        nativeTabId: 932,
        windowId: 1,
        nativeGroupId: -1,
        lastKnownIndex: 0,
        lastKnownUrl: tab.value.url,
        lastKnownTitle: tab.value.title
    }, tab.value.logicalId);
    await link.materialized;
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'session-capture-fail',
            type: 'session-folder',
            logicalId: sessionId,
            bookmarkId: 'bm-capture-fail',
            status: 'pending',
            createdAt: 1
        });
    });
    runtime.mru.captureLogicalDeletion = async () => { throw new Error('mru capture boom'); };
    const response = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'session-capture-fail',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(response.ok, true);
    assert.equal(response.result.status, 'resolved');
    assert.ok(logs.some(([level, message, error]) => level === 'warn'
        && /capture/i.test(String(message))
        && error?.message === 'mru capture boom'));
    assert.equal(await runtime.repository.getSession(sessionId), null);
    assert.ok(chrome.removedTabIds.includes(932));
});

test('RESOLVE_BOOKMARK_CONFLICT session-folder deletion prunes deleted session from memory and stored workspace snapshots', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    runtime.liveSync.stop();
    const seedSession = async name => {
        const receipt = await runtime.repository.createSession({ name });
        await receipt.materialized;
        return receipt.value.sessionId;
    };
    const sessionId = await seedSession('Deleted Workspace Session');
    const otherSessionId = await seedSession('Kept Workspace Session');
    const tab = await runtime.repository.createTab({ sessionId, containerId: sessionId, url: 'https://workspace.test/', title: 'Workspace Tab' });
    await tab.materialized;
    chrome.addWindow({ id: 1 });
    chrome.addWindow({ id: 2 });
    chrome.addTab({ id: 941, windowId: 1, url: tab.value.url, title: tab.value.title, active: true });
    const link = await runtime.repository.attachLive({
        nativeTabId: 941,
        windowId: 1,
        nativeGroupId: -1,
        lastKnownIndex: 0,
        lastKnownUrl: tab.value.url,
        lastKnownTitle: tab.value.title
    }, tab.value.logicalId);
    await link.materialized;
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
    await runtime.sessionService.bindWindowToSession(2, otherSessionId, { syncLive: false, scheduleShadow: false });
    const initialHistory = [{
        id: 'hist-1',
        name: 'Mixed History',
        timestamp: 111,
        sessions: [{ sessionId, windowId: 1 }, { sessionId: otherSessionId, windowId: 2 }],
        windowCount: 2,
        sessionCount: 2
    }];
    const initialFavorites = [
        {
            id: 'fav-deleted',
            name: 'Deleted Only',
            timestamp: 222,
            sessions: [{ sessionId, windowId: 1 }],
            windowCount: 1,
            sessionCount: 1
        },
        {
            id: 'fav-mixed',
            name: 'Mixed Favorite',
            timestamp: 333,
            sessions: [{ sessionId, windowId: 1 }, { sessionId: otherSessionId, windowId: 2 }],
            windowCount: 2,
            sessionCount: 2
        }
    ];
    const initialLastKnown = {
        id: 'last-1',
        timestamp: 444,
        sessions: [{ sessionId, windowId: 1 }, { sessionId: otherSessionId, windowId: 2 }],
        windowCount: 2,
        sessionCount: 2,
        isTrivial: false
    };
    await chrome.storage.local.set({
        workspaceHistory: initialHistory,
        favoriteWorkspaces: initialFavorites,
        lastKnownWorkspace: initialLastKnown
    });
    runtime.sessionService.workspaceHistory = clone(initialHistory);
    runtime.sessionService.favoriteWorkspaces = clone(initialFavorites);
    runtime.sessionService.lastKnownWorkspace = clone(initialLastKnown);
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'session-workspaces',
            type: 'session-folder',
            logicalId: sessionId,
            bookmarkId: 'bm-workspaces',
            status: 'pending',
            createdAt: 1
        });
    });
    runtime.mru.captureLogicalDeletion = async () => {};
    const response = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'session-workspaces',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(response.ok, true);
    const expectedHistory = {
        ...initialHistory[0],
        sessions: [{ sessionId: otherSessionId, windowId: 2 }],
        windowCount: 1,
        sessionCount: 1
    };
    const expectedFavorite = {
        ...initialFavorites[1],
        sessions: [{ sessionId: otherSessionId, windowId: 2 }],
        windowCount: 1,
        sessionCount: 1
    };
    const expectedLastKnown = {
        ...initialLastKnown,
        sessions: [{ sessionId: otherSessionId, windowId: 2 }],
        windowCount: 1,
        sessionCount: 1
    };
    assert.deepEqual(runtime.sessionService.workspaceHistory, [expectedHistory]);
    assert.deepEqual(runtime.sessionService.favoriteWorkspaces, [expectedFavorite]);
    assert.deepEqual(runtime.sessionService.lastKnownWorkspace, expectedLastKnown);
    const stored = await chrome.storage.local.get(['workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace', 'windowToSession']);
    assert.deepEqual(stored.workspaceHistory, [expectedHistory]);
    assert.deepEqual(stored.favoriteWorkspaces, [expectedFavorite]);
    assert.deepEqual(stored.lastKnownWorkspace, expectedLastKnown);
    assert.deepEqual(stored.windowToSession, { 2: otherSessionId });
    assert.equal(JSON.stringify(stored).includes(sessionId), false, 'stored workspace snapshots no longer reference deleted session');
});

test('deleted-session binding/workspace pruning serializes behind an in-flight migration state update without losing either change', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    runtime.liveSync.stop();
    const seedSession = async name => {
        const receipt = await runtime.repository.createSession({ name });
        await receipt.materialized;
        return receipt.value.sessionId;
    };
    const deletedSessionId = await seedSession('Deleted During Migration');
    const otherSessionId = await seedSession('Kept Session');
    chrome.addWindow({ id: 1 });
    chrome.addWindow({ id: 2 });
    await runtime.sessionService.bindWindowToSession(1, deletedSessionId, { syncLive: false, scheduleShadow: false });
    await runtime.sessionService.bindWindowToSession(2, otherSessionId, { syncLive: false, scheduleShadow: false });
    await chrome.storage.local.set({
        workspaceHistory: [{
            id: 'ws-mixed',
            timestamp: 1,
            sessions: [{ sessionId: deletedSessionId, windowId: 1 }, { sessionId: otherSessionId, windowId: 2 }],
            windowCount: 2,
            sessionCount: 2
        }],
        favoriteWorkspaces: [],
        lastKnownWorkspace: {
            id: 'last-mixed',
            timestamp: 2,
            sessions: [{ sessionId: deletedSessionId, windowId: 1 }, { sessionId: otherSessionId, windowId: 2 }],
            windowCount: 2,
            sessionCount: 2,
            isTrivial: false
        }
    });
    await runtime.sessionService.init();
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'session-interleave',
            type: 'session-folder',
            logicalId: deletedSessionId,
            bookmarkId: 'bm-interleave',
            status: 'pending',
            createdAt: 1
        });
    });
    runtime.mru.captureLogicalDeletion = async () => {};

    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseResolve;
    const release = new Promise(resolve => { releaseResolve = resolve; });
    const applyPromise = runtime.sessionService.applyLegacyMigrationState(async draft => {
        enteredResolve();
        await release;
        draft.windowToSession['99'] = 'migrated-session-99';
        const baseSessions = Array.isArray(draft.lastKnownWorkspace?.sessions) ? draft.lastKnownWorkspace.sessions : [];
        const nextSessions = [...baseSessions, { sessionId: 'migrated-session-99', windowId: 99 }];
        draft.lastKnownWorkspace = {
            ...(draft.lastKnownWorkspace ?? {}),
            id: draft.lastKnownWorkspace?.id ?? 'last-interleave',
            sessions: nextSessions,
            windowCount: nextSessions.length,
            sessionCount: nextSessions.length
        };
        return { changedKeys: ['windowToSession', 'lastKnownWorkspace'] };
    });
    await entered;
    let resolveSettled = false;
    const resolvePromise = runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'session-interleave',
        choice: 'delete-logical',
        confirmed: true
    }).then(response => {
        resolveSettled = true;
        return response;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(resolveSettled, false, 'deleted-session pruning waits behind the serialized state queue');
    assert.equal(runtime.sessionService.windowToSession['1'], deletedSessionId, 'pruning must not mutate memory while migration draft is paused');
    assert.equal(runtime.sessionService.lastKnownWorkspace.sessions.some(entry => entry.sessionId === deletedSessionId), true, 'workspace pruning waits for the serialized queue instead of racing the migration draft');

    releaseResolve();
    const [applyResult, response] = await Promise.all([applyPromise, resolvePromise]);
    assert.deepEqual(applyResult.changedKeys, ['windowToSession', 'lastKnownWorkspace']);
    assert.equal(response.ok, true);
    assert.deepEqual(Object.keys(runtime.sessionService.windowToSession).sort(), ['2', '99']);
    const stored = await chrome.storage.local.get(['windowToSession', 'workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace']);
    assert.deepEqual(stored.windowToSession, { 2: otherSessionId, 99: 'migrated-session-99' });
    assert.equal(stored.windowToSession['1'], undefined, 'deleted-session binding is not resurrected by the migration draft');
    assert.deepEqual(stored.workspaceHistory[0].sessions, [{ sessionId: otherSessionId, windowId: 2 }]);
    assert.deepEqual(
        stored.lastKnownWorkspace.sessions.map(entry => entry.sessionId).sort(),
        [otherSessionId, 'migrated-session-99'].sort()
    );
    assert.deepEqual(runtime.sessionService.lastKnownWorkspace, stored.lastKnownWorkspace);
});

test('window close lastKnownWorkspace clear serializes behind migration state updates and preserves migrated additions', async () => {
    const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: false } } });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    runtime.liveSync.stop();
    const receipt = await runtime.repository.createSession({ name: 'Last Window Session' });
    await receipt.materialized;
    const sessionId = receipt.value.sessionId;
    chrome.addWindow({ id: 1 });
    await runtime.sessionService.bindWindowToSession(1, sessionId, { syncLive: false, scheduleShadow: false });
    await chrome.storage.local.set({
        favoriteWorkspaces: [],
        lastKnownWorkspace: {
            id: 'last-before-close',
            timestamp: 3,
            sessions: [{ sessionId, windowId: 1 }],
            windowCount: 1,
            sessionCount: 1,
            isTrivial: false
        }
    });
    await runtime.sessionService.init();

    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseResolve;
    const release = new Promise(resolve => { releaseResolve = resolve; });
    const applyPromise = runtime.sessionService.applyLegacyMigrationState(async draft => {
        enteredResolve();
        await release;
        const favorites = Array.isArray(draft.favoriteWorkspaces) ? draft.favoriteWorkspaces : [];
        draft.favoriteWorkspaces = [{
            id: 'migrated-favorite',
            name: 'Migrated Favorite',
            timestamp: 4,
            sessions: [{ sessionId: 'migrated-session-99', windowId: 99 }],
            windowCount: 1,
            sessionCount: 1
        }, ...favorites];
        return { changedKeys: ['favoriteWorkspaces'] };
    });
    await entered;
    let removalSettled = false;
    const removalPromise = runtime.handleWindowRemoved(1).then(() => { removalSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(removalSettled, false, 'window-close state writes wait behind the in-flight migration state update');
    assert.equal(runtime.sessionService.windowToSession['1'], sessionId, 'binding deletion is not applied outside the serialized queue');

    releaseResolve();
    await Promise.all([applyPromise, removalPromise]);
    const stored = await chrome.storage.local.get(['windowToSession', 'favoriteWorkspaces', 'lastKnownWorkspace']);
    assert.deepEqual(stored.windowToSession, {}, 'closed-window binding is removed and not resurrected by the migration draft');
    assert.equal(stored.lastKnownWorkspace, null, 'clean-shutdown clear runs after migration commits instead of being overwritten');
    assert.equal(stored.favoriteWorkspaces[0].name, 'Migrated Favorite', 'concurrent migrated workspace state survives the clear');
    assert.deepEqual(runtime.sessionService.windowToSession, {});
    assert.equal(runtime.sessionService.lastKnownWorkspace, null);
    assert.equal(runtime.sessionService.favoriteWorkspaces[0].name, 'Migrated Favorite');
});

test('ADD_NEW_TAB anchor before/after keeps native and logical order aligned', async () => {
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [
            { id: 11, windowId: 1, url: 'https://a.test/', title: 'A', active: true, groupId: -1, index: 0 },
            { id: 12, windowId: 1, url: 'https://b.test/', title: 'B', active: false, groupId: -1, index: 1 }
        ]
    });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    const sessionId = runtime.sessionService.getWindowSession(1);
    const idA = runtime.repository.liveByNativeTabId.get(11);
    const idB = runtime.repository.liveByNativeTabId.get(12);
    assert.ok(idA && idB, 'startup imports native tabs A and B');
    const before = await runtime.handleMessage({
        type: 'ADD_NEW_TAB',
        windowId: 1,
        url: 'https://before.test/',
        title: 'Before',
        anchorLogicalId: idB,
        relation: 'before'
    });
    assert.equal(before.success, true);
    assert.ok(before.logicalId);
    const nativeOrderAfterBefore = (await chrome.tabs.query({ windowId: 1 }))
        .sort((left, right) => left.index - right.index)
        .map(tab => tab.id);
    assert.deepEqual(nativeOrderAfterBefore, [11, before.tabId, 12], 'native tab inserted before anchor');
    let logicalOrder = (await runtime.repository.getContainerPage(sessionId, { limit: 20 })).items.map(item => item.logicalId);
    assert.deepEqual(logicalOrder, [idA, before.logicalId, idB], 'logical tab matches native before placement');
    assert.equal((await runtime.repository.getNode(before.logicalId)).url, 'https://before.test/');

    const after = await runtime.handleMessage({
        type: 'ADD_NEW_TAB',
        windowId: 1,
        url: 'https://after.test/',
        title: 'After',
        anchorLogicalId: idB,
        relation: 'after'
    });
    assert.equal(after.success, true);
    assert.ok(after.logicalId);
    const nativeOrderAfterAfter = (await chrome.tabs.query({ windowId: 1 }))
        .sort((left, right) => left.index - right.index)
        .map(tab => tab.id);
    assert.deepEqual(nativeOrderAfterAfter, [11, before.tabId, 12, after.tabId], 'native tab inserted after anchor');
    logicalOrder = (await runtime.repository.getContainerPage(sessionId, { limit: 20 })).items.map(item => item.logicalId);
    assert.deepEqual(logicalOrder, [idA, before.logicalId, idB, after.logicalId], 'logical tab matches native after placement');
    assert.equal((await runtime.repository.getNode(after.logicalId)).url, 'https://after.test/');
});

test('ADD_NEW_TAB explicit group container joins the existing native group and logical group', async () => {
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [
            { id: 21, windowId: 1, url: 'https://root.test/', title: 'Root', active: true, groupId: -1, index: 0 },
            { id: 22, windowId: 1, url: 'https://grouped.test/', title: 'Grouped', active: false, groupId: 777, index: 1 }
        ]
    });
    chrome.groups.set(777, { id: 777, windowId: 1, title: 'Existing', color: 'blue' });
    const { runtime } = createRuntime({ chrome });
    await runtime.init({ isInstallation: true });
    let nativeLinks = await runtime.repository.getNativeGroupLinks(1);
    if (nativeLinks.length === 0) {
        const sessionId = runtime.sessionService.getWindowSession(1);
        if (sessionId) await runtime.liveSync.syncWindowToSession(1, sessionId);
        nativeLinks = await runtime.repository.getNativeGroupLinks(1);
    }
    assert.ok(nativeLinks.some(link => link.nativeGroupId === 777), 'native group link exists for group 777');
    const targetGroupId = nativeLinks.find(link => link.nativeGroupId === 777).logicalGroupId;
    const response = await runtime.handleMessage({
        type: 'ADD_NEW_TAB',
        windowId: 1,
        url: 'https://into-group.test/',
        title: 'In Group',
        containerId: targetGroupId
    });
    assert.equal(response.success, true);
    assert.ok(response.logicalId);
    const native = await chrome.tabs.get(response.tabId);
    assert.equal(native.groupId, 777, 'native tab joins target native group');
    const node = await runtime.repository.getNode(response.logicalId);
    assert.equal(node.containerId, targetGroupId, 'logical tab joins target logical group container');
    assert.equal(node.url, 'https://into-group.test/');
});

const LEGACY_STATUS_KEYS = ['completedFolders', 'currentFolderTitle', 'error', 'migratedSessions', 'phase', 'totalFolders'];

async function settleWithin(promise, ms, label) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function seedBackgroundLegacyBookmarks(simulator) {
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const work = await simulator.create({ parentId: root.id, title: 'Work Session' });
    const workTab = await simulator.create({ parentId: work.id, title: 'Work Tab', url: 'https://legacy-work.example/' });
    const workGroup = await simulator.create({ parentId: work.id, title: 'Legacy Group [blue]' });
    await simulator.create({ parentId: workGroup.id, title: 'Grouped Work Tab', url: 'https://legacy-group.example/' });
    const personal = await simulator.create({ parentId: root.id, title: 'Personal' });
    const personalTab = await simulator.create({ parentId: personal.id, title: 'Personal Tab', url: 'https://legacy-personal.example/' });
    return { root, work, workTab, workGroup, personal, personalTab };
}

function instrumentBookmarkSimulator(simulator) {
    const calls = [];
    const methods = ['get', 'getChildren', 'getSubTree', 'getTree', 'create', 'update', 'move', 'remove', 'removeTree', 'search'];
    for (const method of methods) {
        if (typeof simulator[method] !== 'function') continue;
        const original = simulator[method].bind(simulator);
        simulator[method] = (...args) => {
            calls.push({ method, args: structuredClone(args) });
            return original(...args);
        };
    }
    let subscriptions = 0;
    for (const eventName of ['onCreated', 'onChanged', 'onMoved', 'onRemoved', 'onChildrenReordered', 'onImportBegan', 'onImportEnded']) {
        const event = simulator[eventName];
        if (!event) continue;
        const originalAdd = event.addListener.bind(event);
        event.addListener = listener => {
            subscriptions += 1;
            return originalAdd(listener);
        };
    }
    return { calls, get subscriptions() { return subscriptions; } };
}

test('startup binds open windows and serves live actions while legacy migration runs in background, reports bounded progress, and keeps window sessions independent', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const instrumentation = instrumentBookmarkSimulator(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gateHit = false;
    gateway.getSubTree = async id => {
        if (!gateHit) {
            gateHit = true;
            enteredResolve();
            await gate;
        }
        return originalGetSubTree(id);
    };

    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [{ id: 10, windowId: 1, url: 'https://live-before.example/', title: 'Live Before', active: true }],
        storage: {
            windowToSession: { '1': seeded.work.id, '101': seeded.work.id },
            bookmarkShadow: { enabled: true }
        }
    });
    const coordinator = createFakeShadowCoordinator({ enabled: true });
    const { runtime } = createRuntime({
        chrome,
        gateway,
        bookmarkShadow: coordinator,
        legacyMigration: realLegacyMigrationModule
    });
    try {
        await settleWithin(runtime.init({ isInstallation: true }), 1500, 'runtime.init() without waiting for legacy migration');
        assert.equal(runtime.initialized, true, 'core services are initialized before migration completes');

        await settleWithin(entered, 1500, 'background migration to start reading a folder subtree');
        const freshSessionId = runtime.sessionService.getWindowSession(1);
        assert.ok(freshSessionId);
        assert.notEqual(freshSessionId, seeded.work.id, 'open window is bound to a fresh UUID session, never the legacy folder id');
        const freshMeta = await runtime.handleMessage({ type: 'GET_SESSION_META', windowId: 1 });
        assert.equal(freshMeta?.sessionId, freshSessionId);
        await waitUntil(async () => (await runtime.repository.getLiveLinksForWindow(1)).length >= 1, 2000);
        const liveLogicalId = runtime.repository.liveByNativeTabId.get(10);
        assert.ok(liveLogicalId, 'initial live tab is reconciled into the fresh session immediately');
        assert.equal((await runtime.repository.getNode(liveLogicalId)).url, 'https://live-before.example/');

        const statusResponse = await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' });
        assert.equal(statusResponse.ok, true);
        const importingStatus = statusResponse.status;
        assert.equal(importingStatus.phase, 'importing');
        assert.equal(importingStatus.totalFolders, 2);
        assert.equal(importingStatus.completedFolders, 0);
        assert.equal(importingStatus.migratedSessions, 0);
        assert.equal(importingStatus.error, null);
        assert.deepEqual(Object.keys(importingStatus).sort(), LEGACY_STATUS_KEYS);

        const listWhileHeld = await runtime.handleMessage({ type: 'GET_SESSION_LIST' });
        assert.equal(listWhileHeld.sessions.length, 1, 'only the live fresh session is visible while first import is held');
        assert.equal(listWhileHeld.sessions[0].sessionId, freshSessionId);
        assert.equal(listWhileHeld.sessions.some(session => session.name === 'Work Session'), false, 'partial import stays hidden');

        const added = await runtime.handleMessage({
            type: 'ADD_NEW_TAB',
            windowId: 1,
            url: 'https://added-during-import.example/',
            title: 'Added During Import'
        });
        assert.equal(added.success, true);
        assert.ok(added.logicalId);
        await chrome.tabs.update(10, { url: 'https://live-navigated.example/', title: 'Live Navigated' });
        await waitUntil(async () => (await runtime.repository.getNode(liveLogicalId))?.url === 'https://live-navigated.example/', 2000);
        assert.equal((await runtime.repository.getNode(liveLogicalId)).title, 'Live Navigated');
        assert.equal((await runtime.repository.getNode(added.logicalId)).sessionId, freshSessionId);
        assert.equal(coordinator.calls.filter(entry => entry[0] === 'init').length, 0, 'shadow coordinator initialization is deferred until migration completes');

        const broadcastStatuses = chrome.sentMessages
            .filter(message => message?.type === 'LEGACY_MIGRATION_STATUS_CHANGED')
            .map(message => message.status);
        assert.ok(broadcastStatuses.some(status => status.phase === 'checking'), 'checking status is broadcast during discovery');
        assert.ok(broadcastStatuses.some(status => status.phase === 'importing'), 'importing status is broadcast with progress');
        for (const status of broadcastStatuses) {
            assert.deepEqual(Object.keys(status).sort(), LEGACY_STATUS_KEYS, 'broadcasts keep the bounded status payload');
        }

        releaseGate();
        await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
        const doneStatus = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
        assert.equal(doneStatus.completedFolders, 2);
        assert.equal(doneStatus.totalFolders, 2);
        assert.equal(doneStatus.migratedSessions, 2);
        assert.equal(doneStatus.currentFolderTitle, null);
        assert.equal(doneStatus.error, null);

        const sessions = (await runtime.handleMessage({ type: 'GET_SESSION_LIST' })).sessions;
        const names = sessions.map(session => session.name).sort();
        assert.equal(names.includes('Personal'), true);
        assert.equal(names.includes('Work Session'), true);
        assert.equal(sessions.length, 3);
        assert.ok(sessions.some(session => session.sessionId === freshSessionId));
        const stored = chrome.localStorage.dump();
        const checkpoint = stored['legacyMigration.v1'];
        assert.equal(checkpoint.done, true);
        assert.equal(checkpoint.bookmarkRootScanDone, true);
        assert.equal(stored.windowToSession['1'], freshSessionId, 'fresh open-window binding is never overwritten by migration');
        assert.equal(stored.windowToSession['101'], checkpoint.sessionMap[seeded.work.id]);
        assert.notEqual(freshSessionId, checkpoint.sessionMap[seeded.work.id]);
        assert.equal(runtime.sessionService.getWindowSession(1), freshSessionId);
        assert.equal((await runtime.repository.getSession(freshSessionId)).sessionId, freshSessionId);
        const freshNodes = await runtime.repository.getContainerPage(freshSessionId, { limit: 20 });
        assert.deepEqual(freshNodes.items.map(item => item.url).sort(), ['https://added-during-import.example/', 'https://live-navigated.example/'].sort());
        const importedWorkNodes = await runtime.repository.getContainerPage(checkpoint.sessionMap[seeded.work.id], { limit: 20 });
        assert.ok(importedWorkNodes.items.some(item => item.title === 'Work Tab'));
        await waitUntil(async () => coordinator.calls.some(entry => entry[0] === 'init'), 2000);
        assert.equal(coordinator.calls.filter(entry => entry[0] === 'init').length, 1, 'shadow coordinator initializes once after migration completes');

        const subtreeCalls = instrumentation.calls.filter(call => call.method === 'getSubTree');
        assert.deepEqual(
            subtreeCalls.map(call => String(call.args[0])).sort(),
            [seeded.work.id, seeded.personal.id].sort(),
            'migration reads each saved folder subtree once and never the whole root subtree'
        );
        assert.equal(instrumentation.calls.some(call => call.method === 'getSubTree' && String(call.args[0]) === seeded.root.id), false);
        assert.equal(harnessBookmarkWrites(instrumentation.calls).length, 0);
    } finally {
        releaseGate?.();
    }
});

function harnessBookmarkWrites(calls) {
    const writeMethods = new Set(['create', 'update', 'move', 'remove', 'removeTree']);
    return calls.filter(call => writeMethods.has(call.method));
}

test('background migration failure reports a bounded error status, keeps live sessions usable, preserves checkpoints, and retry completes without duplicates', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    let injectedFailure = true;
    let failureCount = 0;
    gateway.getSubTree = async id => {
        if (id === seeded.personal.id && injectedFailure) {
            injectedFailure = false;
            failureCount += 1;
            throw new Error('simulated transient bookmark failure');
        }
        return originalGetSubTree(id);
    };
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [{ id: 20, windowId: 1, url: 'https://live-error-path.example/', title: 'Live Error Path', active: true }],
        storage: {
            windowToSession: { '1': seeded.work.id, '101': seeded.work.id, '102': seeded.personal.id },
            bookmarkShadow: { enabled: true }
        }
    });
    const coordinator = createFakeShadowCoordinator({ enabled: true });
    const { runtime } = createRuntime({
        chrome,
        gateway,
        bookmarkShadow: coordinator,
        legacyMigration: realLegacyMigrationModule
    });
    await settleWithin(runtime.init({ isInstallation: true }), 1500, 'runtime.init() during failure-path test');
    const freshSessionId = runtime.sessionService.getWindowSession(1);
    assert.ok(freshSessionId);
    await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'error', 4000);
    assert.equal(failureCount, 1);
    const errorStatus = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
    assert.equal(errorStatus.phase, 'error');
    assert.deepEqual(Object.keys(errorStatus).sort(), LEGACY_STATUS_KEYS);
    assert.match(errorStatus.error, /simulated transient bookmark failure/);
    assert.equal(errorStatus.totalFolders, 2);
    assert.equal(errorStatus.completedFolders, 1);
    assert.equal(errorStatus.migratedSessions, 1);

    const sessionsAfterFailure = (await runtime.handleMessage({ type: 'GET_SESSION_LIST' })).sessions;
    assert.equal(sessionsAfterFailure.length, 2, 'fresh live session and first imported session remain available');
    assert.ok(sessionsAfterFailure.some(session => session.sessionId === freshSessionId));
    assert.ok(sessionsAfterFailure.some(session => session.name === 'Work Session'));
    assert.equal(sessionsAfterFailure.some(session => session.name === 'Personal'), false);
    assert.equal(runtime.sessionService.getWindowSession(1), freshSessionId, 'fresh binding survives failure');
    const added = await runtime.handleMessage({ type: 'ADD_NEW_TAB', windowId: 1, url: 'https://added-after-error.example/', title: 'Added After Error' });
    assert.equal(added.success, true);
    const storedAfterFailure = chrome.localStorage.dump();
    const checkpointAfterFailure = storedAfterFailure['legacyMigration.v1'];
    assert.equal(checkpointAfterFailure.done, false);
    assert.equal(checkpointAfterFailure.completedLegacyFolderIds.includes(seeded.work.id), true);
    assert.equal(checkpointAfterFailure.completedLegacyFolderIds.includes(seeded.personal.id), false);
    assert.ok(checkpointAfterFailure.sessionMap[seeded.work.id]);
    assert.equal(Boolean(checkpointAfterFailure.pendingImport), false);
    assert.equal(storedAfterFailure.windowToSession['1'], freshSessionId);
    assert.equal(coordinator.calls.filter(entry => entry[0] === 'init').length, 0, 'shadow coordinator stays fenced/disabled while migration needs retry');

    const retry = await runtime.handleMessage({ type: 'RETRY_LEGACY_MIGRATION' });
    assert.equal(retry.ok, true);
    await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
    const doneStatus = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
    assert.equal(doneStatus.completedFolders, 2);
    assert.equal(doneStatus.totalFolders, 2);
    assert.equal(doneStatus.migratedSessions, 2);
    assert.equal(doneStatus.error, null);
    const finalSessions = (await runtime.handleMessage({ type: 'GET_SESSION_LIST' })).sessions;
    assert.equal(finalSessions.length, 3);
    assert.equal(finalSessions.filter(session => session.name === 'Work Session').length, 1);
    assert.equal(finalSessions.filter(session => session.name === 'Personal').length, 1);
    assert.ok(finalSessions.some(session => session.sessionId === freshSessionId));
    const storedFinal = chrome.localStorage.dump();
    assert.equal(storedFinal.windowToSession['1'], freshSessionId);
    assert.equal(storedFinal.windowToSession['101'], storedFinal['legacyMigration.v1'].sessionMap[seeded.work.id]);
    assert.equal(storedFinal.windowToSession['102'], storedFinal['legacyMigration.v1'].sessionMap[seeded.personal.id]);
    assert.equal(storedFinal['legacyMigration.v1'].done, true);
    assert.equal(storedFinal['legacyMigration.v1'].bookmarkRootScanDone, true);
    assert.equal(coordinator.calls.filter(entry => entry[0] === 'init').length, 1, 'retry success initializes shadow once');
});

test('RESOLVE_BOOKMARK_CONFLICT returns retryable BOOKMARK_SHADOW_BUSY while migration is stalled in error and resolves after retry', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    let failOnce = true;
    gateway.getSubTree = async id => {
        if (id === seeded.work.id && failOnce) {
            failOnce = false;
            throw new Error('simulated migration error stall');
        }
        return originalGetSubTree(id);
    };
    const chrome = new FakeChrome({
        windows: [],
        storage: {
            bookmarkShadow: { enabled: true },
            windowToSession: { '101': seeded.work.id }
        }
    });
    const { runtime } = createRuntime({
        chrome,
        gateway,
        legacyMigration: realLegacyMigrationModule
    });
    await settleWithin(runtime.init({ isInstallation: true }), 1500, 'runtime.init with real coordinator migration error');
    await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'error', 3000);
    assert.equal(runtime.shadowCoordinator._isMaintenanceFenced(), true, 'migration error keeps shadow coordinator fenced for retry');

    const sessionReceipt = await runtime.repository.createSession({ name: 'Conflict During Migration Error' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'error-fenced-conflict',
            type: 'session-folder',
            logicalId: sessionId,
            bookmarkId: 'bm-error-fenced',
            status: 'pending',
            createdAt: 1
        });
    });
    runtime.mru.captureLogicalDeletion = async () => {};

    let timeoutHandle = null;
    let raced;
    try {
        raced = await Promise.race([
            runtime.handleMessage({
                type: 'RESOLVE_BOOKMARK_CONFLICT',
                conflictId: 'error-fenced-conflict',
                choice: 'delete-logical',
                confirmed: true
            }).then(response => ({ response })),
            new Promise(resolve => {
                timeoutHandle = setTimeout(() => resolve({ timedOut: true }), 250);
            })
        ]);
    } finally {
        if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    }
    assert.equal(raced.timedOut, undefined, 'RESOLVE_BOOKMARK_CONFLICT must not hang while migration error holds the shadow fence');
    assert.equal(raced.response.ok, false);
    assert.equal(raced.response.code, 'BOOKMARK_SHADOW_BUSY');
    assert.equal(raced.response.retryable, true);
    assert.ok(await runtime.repository.getSession(sessionId), 'session remains intact after the busy rejection');

    const retry = await runtime.handleMessage({ type: 'RETRY_LEGACY_MIGRATION' });
    assert.equal(retry.ok, true);
    await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
    const resolved = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'error-fenced-conflict',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.result.status, 'resolved');
    assert.equal(await runtime.repository.getSession(sessionId), null);
});

test('shadow-disabled boot with legacy bookmark state makes zero bookmark calls and enabling shadow resumes migration without hijacking live windows', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const instrumentation = instrumentBookmarkSimulator(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [{ id: 30, windowId: 1, url: 'https://live-disabled.example/', title: 'Live Disabled', active: true }],
        storage: {
            bookmarkShadow: { enabled: false },
            windowToSession: { '1': seeded.work.id, '101': seeded.work.id }
        }
    });
    const { runtime } = createRuntime({
        chrome,
        gateway,
        legacyMigration: realLegacyMigrationModule
    });
    await settleWithin(runtime.init({ isInstallation: true }), 1500, 'shadow-disabled runtime.init');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(instrumentation.calls.length, 0, 'disabled shadow boot with legacy state makes zero bookmark API calls');
    assert.equal(instrumentation.subscriptions, 0, 'disabled shadow boot subscribes zero bookmark event listeners');
    const idleStatus = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
    assert.equal(idleStatus.phase, 'idle');
    assert.deepEqual(Object.keys(idleStatus).sort(), LEGACY_STATUS_KEYS);
    const freshSessionId = runtime.sessionService.getWindowSession(1);
    assert.ok(freshSessionId);
    assert.notEqual(freshSessionId, seeded.work.id);
    const added = await runtime.handleMessage({ type: 'ADD_NEW_TAB', windowId: 1, url: 'https://added-while-disabled.example/', title: 'Added While Disabled' });
    assert.equal(added.success, true);
    assert.ok(added.logicalId);
    assert.equal(instrumentation.calls.length, 0, 'live actions while shadow is disabled make zero bookmark API calls');

    const enabled = await runtime.handleMessage({ type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: true });
    assert.equal(enabled.ok, true);
    await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
    const finalSessions = (await runtime.handleMessage({ type: 'GET_SESSION_LIST' })).sessions;
    assert.equal(finalSessions.length, 3);
    assert.ok(finalSessions.some(session => session.name === 'Work Session'));
    assert.ok(finalSessions.some(session => session.name === 'Personal'));
    assert.ok(finalSessions.some(session => session.sessionId === freshSessionId));
    const stored = chrome.localStorage.dump();
    assert.equal(stored.windowToSession['1'], freshSessionId, 'live window stays independent after migration runs on enable');
    assert.equal(stored.windowToSession['101'], stored['legacyMigration.v1'].sessionMap[seeded.work.id]);
    assert.equal(stored['legacyMigration.v1'].done, true);
    assert.ok(instrumentation.calls.length > 0, 'enabled shadow resumes bookmark-backed legacy migration');
    assert.ok(instrumentation.subscriptions > 0, 'enabled shadow initializes bookmark listeners after migration');
});

test('fresh and completed profiles keep zero-bookmark fast paths under enabled shadow and report idle status', async () => {
    // Fresh profile.
    {
        const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
        const instrumentation = instrumentBookmarkSimulator(simulator);
        const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
        const chrome = new FakeChrome({ windows: [], storage: { bookmarkShadow: { enabled: true } } });
        const { runtime } = createRuntime({ chrome, gateway, legacyMigration: realLegacyMigrationModule });
        await settleWithin(runtime.init({ isInstallation: true }), 1500, 'fresh runtime.init');
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(instrumentation.calls.length, 0, 'fresh profile reads no bookmarks');
        const status = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
        assert.equal(status.phase, 'idle');
        assert.deepEqual(Object.keys(status).sort(), LEGACY_STATUS_KEYS);
    }
    // Completed migration with bookmarkRootScanDone and existing UUID binding.
    {
        const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
        await seedBackgroundLegacyBookmarks(simulator);
        const instrumentation = instrumentBookmarkSimulator(simulator);
        const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
        const driver = new MemoryLogicalDriver();
        const repository = new LogicalRepository({ store: driver });
        await repository.init();
        const sessionReceipt = await repository.createSession({ name: 'Completed Session' });
        await sessionReceipt.materialized;
        const sessionId = sessionReceipt.value.sessionId;
        const chrome = new FakeChrome({
            windows: [{ id: 1 }],
            tabs: [{ id: 40, windowId: 1, url: 'https://completed.example/', title: 'Completed', active: true }],
            storage: {
                bookmarkShadow: { enabled: true },
                windowToSession: { '1': sessionId },
                'legacyMigration.v1': {
                    completedLegacyFolderIds: ['10', '11'],
                    done: true,
                    sessionMap: { '10': sessionId },
                    bookmarkRootScanDone: true
                }
            }
        });
        const { runtime } = createRuntime({
            chrome,
            store: driver,
            gateway,
            legacyMigration: realLegacyMigrationModule,
            runtimeOptions: { repository }
        });
        await settleWithin(runtime.init({ isInstallation: true }), 1500, 'completed runtime.init');
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(instrumentation.calls.length, 0, 'completed migration with bookmarkRootScanDone reads no bookmarks');
        const status = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
        assert.equal(status.phase, 'idle');
        assert.equal(runtime.sessionService.getWindowSession(1), sessionId, 'existing UUID binding is preserved');
        const sessions = (await runtime.handleMessage({ type: 'GET_SESSION_LIST' })).sessions;
        assert.deepEqual(sessions.map(session => session.sessionId), [sessionId]);
    }
});

test('legacy bookmark-keyed MRU visits survive background import until shadowLinks exist and resolve afterward', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gateHit = false;
    gateway.getSubTree = async id => {
        if (!gateHit) {
            gateHit = true;
            enteredResolve();
            await gate;
        }
        return originalGetSubTree(id);
    };
    const chrome = new FakeChrome({
        windows: [],
        storage: {
            windowToSession: { '101': seeded.work.id },
            bookmarkShadow: { enabled: true },
            [`mru.v1.visit.${seeded.workTab.id}`]: { bookmarkId: seeded.workTab.id, lastViewedAt: 111, sequence: 1 },
            'mru.v1.visit.999999': { bookmarkId: '999999', lastViewedAt: 50, sequence: 2 }
        }
    });
    let adapter = null;
    let capturedDeferFlag = null;
    const wiring = {
        createMruChromeAdapter(deps) {
            capturedDeferFlag = deps.deferUnmappedLegacyVisits;
            adapter = {
                recencyStore: new RecencyStore({
                    storage: deps.chrome.storage.local,
                    deferUnmappedLegacyVisits: deps.deferUnmappedLegacyVisits,
                    resolveBookmarkIdsToLogicalIds: createShadowLinkBookmarkResolver({ repository: deps.repository }),
                    logger: deps.logger
                }),
                start() {},
                async handleMessage() { return { ok: true }; },
                isInternalTab: () => false,
                isWorkspaceBridgeTab: () => false,
                async isInternalWindow() { return false; },
                isInternalWindowId: () => false,
                windowRemoved: () => false,
                stateChanged() {},
                observeLogicalVisit() {},
                async captureLogicalDeletion() {},
                async refreshWorkingSetCatalog() {}
            };
            return adapter;
        }
    };
    const { runtime } = createRuntime({
        chrome,
        gateway,
        mruWiring: wiring,
        legacyMigration: realLegacyMigrationModule
    });
    try {
        await settleWithin(runtime.init({ isInstallation: true }), 1500, 'runtime.init with legacy MRU visits');
        await settleWithin(entered, 1500, 'background migration to pause for MRU check');
        assert.equal(capturedDeferFlag, true, 'production MRU wiring defers unresolved legacy visits while background migration may still write shadowLinks');
        await adapter.recencyStore.ready();
        assert.deepEqual(adapter.recencyStore.entries(), [], 'bookmark-keyed visits are not resolved before shadowLinks exist');
        const before = chrome.localStorage.dump();
        assert.ok(before[`mru.v1.visit.${seeded.workTab.id}`], 'resolvable legacy visit key is retained during migration');
        assert.ok(before['mru.v1.visit.999999'], 'unmapped legacy visit key is retained until migration settles');
        assert.equal(adapter.recencyStore.migration.dropped, 0);

        releaseGate();
        await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
        const links = await runtime.repository.store.readAll('shadowLinks');
        const importedWorkTabLink = links.find(link => link.bookmarkId === seeded.workTab.id);
        assert.ok(importedWorkTabLink?.logicalId);
        const entries = adapter.recencyStore.entries();
        assert.deepEqual(entries.map(entry => entry.logicalId), [importedWorkTabLink.logicalId]);
        assert.equal(entries[0].lastViewedAt, 111);
        const after = chrome.localStorage.dump();
        assert.equal(after[`mru.v1.visit.${seeded.workTab.id}`], undefined, 'resolved legacy bookmark visit key is removed');
        assert.equal(after[`mru.v1.visit.${importedWorkTabLink.logicalId}`].lastViewedAt, 111, 'visit is rewritten under the imported logical id');
        assert.equal(after['mru.v1.visit.999999'], undefined, 'truly unmapped legacy visit is dropped after migration completion');
        assert.ok(adapter.recencyStore.migration.dropped >= 1);
    } finally {
        releaseGate?.();
    }
});

test('test-only startup gate holds background storage reads until released', async () => {
    const chrome = new FakeChrome({
        windows: [],
        storage: {
            '__infinitabsTestStartupGate': 'hold-until-injected',
            windowToSession: { '501': 'legacy-folder' }
        }
    });
    const { runtime } = createRuntime({ chrome });
    let settled = false;
    const initPromise = runtime.init({ isInstallation: true }).then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(settled, false, 'init waits when the test-only startup gate key is present');
    await chrome.storage.local.remove('__infinitabsTestStartupGate');
    await settleWithin(initPromise, 1500, 'init after startup gate release');
    assert.equal(settled, true);
    assert.equal(chrome.storage.local.dump().__infinitabsTestStartupGate, undefined);
});

test('reloadOnRestart with legacy lastKnownWorkspace defers startup restore until migration completes without bricking init', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gateHit = false;
    gateway.getSubTree = async id => {
        if (!gateHit) {
            gateHit = true;
            enteredResolve();
            await gate;
        }
        return originalGetSubTree(id);
    };
    const lastKnownWorkspace = {
        id: 'legacy-last-workspace',
        timestamp: 42,
        sessions: [
            { sessionId: seeded.work.id, windowId: 1 },
            { sessionId: seeded.personal.id, windowId: 2 }
        ],
        windowCount: 2,
        sessionCount: 2,
        isTrivial: false
    };
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [{ id: 10, windowId: 1, url: 'https://legacy-reload-live.example/', title: 'Legacy Reload Live', active: true }],
        storage: {
            reloadOnRestart: true,
            windowToSession: { '1': seeded.work.id },
            lastKnownWorkspace,
            bookmarkShadow: { enabled: true }
        }
    });
    const coordinator = createFakeShadowCoordinator({ enabled: true });
    const { runtime, logs } = createRuntime({
        chrome,
        gateway,
        bookmarkShadow: coordinator,
        legacyMigration: realLegacyMigrationModule
    });
    try {
        await settleWithin(runtime.init({ isStartup: true }), 1500, 'runtime.init() with legacy reloadOnRestart snapshot');
        assert.equal(runtime.initialized, true, 'legacy reloadOnRestart must not brick init before background translation');
        await settleWithin(entered, 1500, 'background legacy migration to start');
        const freshSessionId = runtime.sessionService.getWindowSession(1);
        assert.ok(freshSessionId);
        assert.notEqual(freshSessionId, seeded.work.id, 'current window is bound to a fresh session while the legacy snapshot waits for translation');
        assert.ok(chrome._windows.has(1), 'old window remains open while legacy restore is deferred');
        assert.equal(chrome._windows.size, 1);

        releaseGate();
        await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
        const checkpoint = chrome.localStorage.dump()['legacyMigration.v1'];
        const workSessionId = checkpoint.sessionMap[seeded.work.id];
        const personalSessionId = checkpoint.sessionMap[seeded.personal.id];
        assert.ok(workSessionId && personalSessionId && workSessionId !== personalSessionId);
        await waitUntil(async () => {
            const bound = runtime.sessionService.windowToSession;
            const values = Object.values(bound);
            return values.includes(workSessionId) && values.includes(personalSessionId) && !values.includes(freshSessionId);
        }, 5000);
        const restoredWindows = [...chrome._windows.values()];
        assert.equal(restoredWindows.length, 2, 'deferred restore creates one replacement window per translated session');
        assert.equal(chrome._windows.has(1), false, 'pre-restore window is closed only after translated restore succeeds');
        const boundValues = Object.values(runtime.sessionService.windowToSession);
        assert.deepEqual([...boundValues].sort(), [workSessionId, personalSessionId].sort());
        assert.equal(logs.some(([level, message]) => level === 'warn' && /startup workspace restore deferred/i.test(String(message))), true);
    } finally {
        releaseGate?.();
    }
});

test('legacy reloadOnRestart migration failure keeps fresh windows usable and retry completion runs deferred workspace restore', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    let failOnce = true;
    gateway.getSubTree = async id => {
        if (id === seeded.work.id && failOnce) {
            failOnce = false;
            throw new Error('simulated startup migration failure');
        }
        return originalGetSubTree(id);
    };
    const lastKnownWorkspace = {
        id: 'legacy-last-workspace-error',
        timestamp: 43,
        sessions: [
            { sessionId: seeded.work.id, windowId: 1 },
            { sessionId: seeded.personal.id, windowId: 2 }
        ],
        windowCount: 2,
        sessionCount: 2,
        isTrivial: false
    };
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [{ id: 11, windowId: 1, url: 'https://legacy-reload-error.example/', title: 'Legacy Reload Error', active: true }],
        storage: {
            reloadOnRestart: true,
            windowToSession: { '1': seeded.work.id },
            lastKnownWorkspace,
            bookmarkShadow: { enabled: true }
        }
    });
    const coordinator = createFakeShadowCoordinator({ enabled: true });
    const { runtime } = createRuntime({
        chrome,
        gateway,
        bookmarkShadow: coordinator,
        legacyMigration: realLegacyMigrationModule
    });
    await settleWithin(runtime.init({ isStartup: true }), 1500, 'runtime.init() with failing background migration');
    assert.equal(runtime.initialized, true);
    const freshSessionId = runtime.sessionService.getWindowSession(1);
    assert.ok(freshSessionId);
    assert.notEqual(freshSessionId, seeded.work.id);
    await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'error', 3000);
    assert.equal(chrome._windows.size, 1, 'migration failure leaves the current fresh window open');
    assert.equal(runtime.sessionService.getWindowSession(1), freshSessionId);

    const retry = await runtime.handleMessage({ type: 'RETRY_LEGACY_MIGRATION' });
    assert.equal(retry.ok, true);
    await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
    const checkpoint = chrome.localStorage.dump()['legacyMigration.v1'];
    const workSessionId = checkpoint.sessionMap[seeded.work.id];
    const personalSessionId = checkpoint.sessionMap[seeded.personal.id];
    await waitUntil(async () => {
        const values = Object.values(runtime.sessionService.windowToSession);
        return values.includes(workSessionId) && values.includes(personalSessionId);
    }, 5000);
    assert.equal(chrome._windows.size, 2);
    assert.equal(chrome._windows.has(1), false);
});

test('disabling shadow during pending recovery with a node-index read failure pauses idle, releases the fence and allows later promotion', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const driver = new MemoryLogicalDriver();
    const repository = new LogicalRepository({ store: driver });
    await repository.init();
    const sessionReceipt = await repository.createSession({ name: 'Pending Recovery Personal' });
    await sessionReceipt.materialized;
    const pendingSessionId = sessionReceipt.value.sessionId;
    const tabReceipt = await repository.createTab({
        sessionId: pendingSessionId,
        containerId: pendingSessionId,
        url: 'https://pending-recovery.example/',
        title: 'Pending Recovery Tab'
    });
    await tabReceipt.materialized;
    const pendingLogicalId = tabReceipt.value.logicalId;
    await driver.runTransaction(['shadowContainers', 'shadowLinks'], 'readwrite', tx => {
        tx.put('shadowContainers', {
            containerId: pendingSessionId,
            bookmarkContainerId: seeded.personal.id,
            baseOrderHash: null,
            status: 'ok',
            updatedAt: 1
        });
        tx.put('shadowLinks', {
            bookmarkId: 'pending-recovery-bookmark',
            logicalId: pendingLogicalId,
            kind: 'tab',
            baseTitle: 'Pending Recovery Tab',
            baseUrl: 'https://pending-recovery.example/',
            baseParentBookmarkId: seeded.personal.id,
            lastExportedRevision: 0,
            updatedAt: 1
        });
    });
    let cleanupCalls = 0;
    const originalCleanup = repository.cleanupPendingImportSession.bind(repository);
    repository.cleanupPendingImportSession = async (...args) => {
        cleanupCalls += 1;
        return originalCleanup(...args);
    };
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let failNodeReadOnce = true;
    const originalGetAllByIndex = driver.getAllByIndex.bind(driver);
    driver.getAllByIndex = async (storeName, indexName, key) => {
        if (failNodeReadOnce && storeName === 'nodes' && indexName === 'bySessionId' && key === pendingSessionId) {
            failNodeReadOnce = false;
            enteredResolve();
            await gate;
            throw new Error('injected node index read failure during disabled recovery');
        }
        return originalGetAllByIndex(storeName, indexName, key);
    };
    const chrome = new FakeChrome({
        windows: [],
        storage: {
            bookmarkShadow: { enabled: true },
            'legacyMigration.v1.pendingImport': {
                legacyFolderId: seeded.personal.id,
                bookmarkFolderId: seeded.personal.id,
                sessionId: pendingSessionId,
                startedAt: 4321
            }
        }
    });
    const { runtime, logs } = createRuntime({
        chrome,
        store: driver,
        repository,
        legacyMigration: realLegacyMigrationModule
    });
    try {
        await settleWithin(runtime.init({ isInstallation: true }), 1500, 'runtime.init with pending recovery in flight');
        await settleWithin(entered, 1500, 'pending import verification read to start');
        assert.equal(runtime.shadowCoordinator.isMaintenanceFenced(), true, 'pending migration starts with the maintenance fence active');

        const disabled = await runtime.handleMessage({ type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: false });
        assert.equal(disabled.ok, true);
        assert.equal(disabled.settings.enabled, false);
        releaseGate();

        await waitUntil(async () => ['idle', 'error'].includes((await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase), 3000);
        const pausedStatus = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
        assert.equal(pausedStatus.phase, 'idle', 'disabling shadow converts the node-read failure into a clean idle paused state');
        assert.equal(pausedStatus.error, null);
        assert.equal(pausedStatus.totalFolders, 0);
        assert.equal(runtime.shadowCoordinator.getSettings().enabled, false);
        assert.equal(runtime.shadowCoordinator.isMaintenanceFenced(), false, 'paused migration releases the maintenance fence while shadow is disabled');
        assert.ok(logs.some(([level, message]) => level === 'warn' && /pending import verification unavailable during cancellation/i.test(String(message))));
        assert.equal(cleanupCalls, 0, 'cancelled pending recovery performs no destructive cleanup');
        assert.ok(await repository.getSession(pendingSessionId), 'pending session row survives paused recovery');
        assert.ok(await driver.read('nodes', pendingLogicalId), 'pending node row survives paused recovery');
        assert.ok(await driver.read('shadowContainers', pendingSessionId), 'pending root shadow container survives paused recovery');
        assert.ok(await driver.read('shadowLinks', 'pending-recovery-bookmark'), 'pending tab shadow link survives paused recovery');
        const preservedPointer = chrome.localStorage.dump()['legacyMigration.v1.pendingImport'];
        assert.ok(preservedPointer && preservedPointer.sessionId === pendingSessionId, 'pending pointer retains the checkpointed session id');

        const enabled = await runtime.handleMessage({ type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: true });
        assert.equal(enabled.ok, true, 'shadow can be re-enabled after the paused recovery released the fence');
        await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
        const doneStatus = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
        assert.equal(doneStatus.error, null);
        assert.equal(runtime.shadowCoordinator.isMaintenanceFenced(), false, 'completed retry keeps the fence released');
        const stored = chrome.localStorage.dump();
        assert.equal(stored['legacyMigration.v1'].done, true);
        assert.equal(stored['legacyMigration.v1'].sessionMap[seeded.personal.id], pendingSessionId);
        assert.equal(Boolean(stored['legacyMigration.v1.pendingImport']), false);
        assert.equal(cleanupCalls, 0, 'complete pending import is promoted without cleanup after re-enable');
        assert.ok(await repository.getSession(pendingSessionId));
        assert.equal((await repository.listSessions()).length, 1);
    } finally {
        releaseGate?.();
    }
});

test('migration error after shadow is disabled releases the fence into a clean idle state', async () => {
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    class FailingAfterDisableMigrator {
        async prepare() { return { shouldRun: true }; }
        async execute() {
            enteredResolve();
            await gate;
            throw new Error('injected migration failure after disable');
        }
    }
    const chrome = new FakeChrome({
        windows: [],
        storage: {
            bookmarkShadow: { enabled: true },
            windowToSession: { '1': 'legacy-folder' }
        }
    });
    const { runtime, logs } = createRuntime({
        chrome,
        legacyMigration: { LegacyMigrator: FailingAfterDisableMigrator }
    });
    try {
        await settleWithin(runtime.init({ isInstallation: true }), 1500, 'runtime.init with custom failing migrator');
        await settleWithin(entered, 1500, 'custom migrator execute to start');
        assert.equal(runtime.shadowCoordinator.isMaintenanceFenced(), true);
        const disabled = await runtime.handleMessage({ type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: false });
        assert.equal(disabled.ok, true);
        assert.equal(disabled.settings.enabled, false);
        releaseGate();
        await waitUntil(async () => ['idle', 'error'].includes((await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase), 3000);
        const status = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
        assert.equal(status.phase, 'idle', 'error after disable transitions to a clean idle state instead of error-fenced');
        assert.equal(status.error, null);
        assert.equal(status.totalFolders, 0);
        assert.equal(runtime.shadowCoordinator.getSettings().enabled, false);
        assert.equal(runtime.shadowCoordinator.isMaintenanceFenced(), false, 'error after disable releases the maintenance fence');
        assert.ok(logs.some(([level, message]) => level === 'warn' && /Stopped legacy migration after error while shadow is disabled/i.test(String(message))));
    } finally {
        releaseGate?.();
    }
});

test('deferred reloadOnRestart restore keeps the captured legacy snapshot when background workspace tracking overwrites lastKnownWorkspace', async () => {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let gateHit = false;
    gateway.getSubTree = async id => {
        if (!gateHit) {
            gateHit = true;
            enteredResolve();
            await gate;
        }
        return originalGetSubTree(id);
    };
    const lastKnownWorkspace = {
        id: 'legacy-last-workspace-race',
        timestamp: 84,
        sessions: [
            { sessionId: seeded.work.id, windowId: 1 },
            { sessionId: seeded.personal.id, windowId: 2 }
        ],
        windowCount: 2,
        sessionCount: 2,
        isTrivial: false
    };
    const chrome = new FakeChrome({
        windows: [{ id: 1 }],
        tabs: [{ id: 12, windowId: 1, url: 'https://legacy-reload-race.example/', title: 'Legacy Reload Race', active: true }],
        storage: {
            reloadOnRestart: true,
            windowToSession: { '1': seeded.work.id },
            lastKnownWorkspace,
            bookmarkShadow: { enabled: true }
        }
    });
    const coordinator = createFakeShadowCoordinator({ enabled: true });
    const { runtime } = createRuntime({
        chrome,
        gateway,
        bookmarkShadow: coordinator,
        legacyMigration: realLegacyMigrationModule
    });
    try {
        await settleWithin(runtime.init({ isStartup: true }), 1500, 'runtime.init() with deferred legacy workspace race');
        await settleWithin(entered, 1500, 'background legacy migration to pause before tracking race');
        const freshSessionId = runtime.sessionService.getWindowSession(1);
        assert.ok(freshSessionId && freshSessionId !== seeded.work.id);

        // A bounds change schedules real workspace tracking while the deferred legacy snapshot is still waiting for translation.
        runtime.handleBoundsChanged({ id: 1 });
        await waitUntil(() => {
            const stored = chrome.localStorage.dump().lastKnownWorkspace;
            return stored?.sessions?.length === 1 && stored.sessions[0].sessionId === freshSessionId;
        }, 3000);

        releaseGate();
        await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
        const checkpoint = chrome.localStorage.dump()['legacyMigration.v1'];
        const workSessionId = checkpoint.sessionMap[seeded.work.id];
        const personalSessionId = checkpoint.sessionMap[seeded.personal.id];
        assert.ok(workSessionId && personalSessionId);
        await waitUntil(() => {
            const values = Object.values(runtime.sessionService.windowToSession);
            return values.includes(workSessionId) && values.includes(personalSessionId) && !values.includes(freshSessionId);
        }, 5000);

        assert.equal(chrome._windows.size, 2, 'deferred restore restores the original two-session legacy workspace despite later tracking');
        assert.equal(chrome._windows.has(1), false);
        assert.deepEqual(
            Object.values(runtime.sessionService.windowToSession).sort(),
            [workSessionId, personalSessionId].sort()
        );
        const finalWorkspace = chrome.localStorage.dump().lastKnownWorkspace;
        assert.deepEqual(
            finalWorkspace.sessions.map(entry => entry.sessionId).sort(),
            [workSessionId, personalSessionId].sort()
        );
        assert.equal(finalWorkspace.sessions.some(entry => entry.sessionId === freshSessionId), false);
    } finally {
        releaseGate?.();
    }
});

test('RESOLVE_BOOKMARK_CONFLICT leaves no MRU recovery entries when fenced before or during capture', async () => {
    const chrome = new FakeChrome({
        windows: [],
        storage: {
            bookmarkShadow: { enabled: false },
            'mru.v1.recoveryEnabled': true
        }
    });
    const { runtime } = createRuntime({
        chrome,
        mruWiring: { createMruChromeAdapter }
    });
    await runtime.init({ isInstallation: true });
    await runtime.mru.recoveryStore.ready();
    runtime.liveSync.stop();

    const sessionReceipt = await runtime.repository.createSession({ name: 'Recovery Conflict Session' });
    await sessionReceipt.materialized;
    const sessionId = sessionReceipt.value.sessionId;
    const tabReceipt = await runtime.repository.createTab({
        sessionId,
        containerId: sessionId,
        url: 'https://recovery-conflict.example/',
        title: 'Recovery Conflict Tab'
    });
    await tabReceipt.materialized;
    const logicalId = tabReceipt.value.logicalId;
    chrome.addWindow({ id: 1 });
    chrome.addTab({ id: 901, windowId: 1, url: 'https://recovery-conflict.example/', title: 'Recovery Conflict Tab', active: true });
    const linkReceipt = await runtime.repository.attachLive({
        nativeTabId: 901,
        windowId: 1,
        nativeGroupId: -1,
        lastKnownIndex: 0,
        lastKnownUrl: 'https://recovery-conflict.example/',
        lastKnownTitle: 'Recovery Conflict Tab'
    }, logicalId);
    await linkReceipt.materialized;
    await runtime.repository.store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'recovery-fenced-conflict',
            type: 'delete',
            logicalId,
            bookmarkId: 'bm-recovery-fenced',
            status: 'pending',
            createdAt: 1
        });
    });
    const recoveryStorageEntries = () => Object.entries(chrome.localStorage.dump())
        .filter(([key]) => key.startsWith('mru.v1.deleted.'));

    const realCapture = runtime.mru.captureLogicalDeletion.bind(runtime.mru);
    const captures = [];
    runtime.mru.captureLogicalDeletion = async (...args) => {
        captures.push(args);
        return realCapture(...args);
    };

    // A fence already active before the message must reject before collecting or capturing any recovery snapshot.
    await runtime.shadowCoordinator.beginExternalMaintenance('pre-existing-fence');
    let response = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'recovery-fenced-conflict',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(response.ok, false);
    assert.equal(response.code, 'BOOKMARK_SHADOW_BUSY');
    assert.equal(response.retryable, true);
    assert.equal(captures.length, 0, 'fenced conflict resolution performs no recovery capture work');
    assert.deepEqual(await recoveryStorageEntries(), []);
    runtime.shadowCoordinator.endExternalMaintenance();

    // A fence that starts while an asynchronous capture is in flight must roll back entries when resolution becomes busy.
    runtime.mru.captureLogicalDeletion = async (...args) => {
        captures.push(args);
        const records = await realCapture(...args);
        await runtime.shadowCoordinator.beginExternalMaintenance('racing-fence');
        return records;
    };
    response = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'recovery-fenced-conflict',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(response.ok, false);
    assert.equal(response.code, 'BOOKMARK_SHADOW_BUSY');
    assert.equal(response.retryable, true);
    assert.equal(captures.length, 1);
    assert.deepEqual(await runtime.mru.recoveryStore.list(), [], 'busy rejection rolls back entries captured during the racing fence');
    assert.deepEqual(await recoveryStorageEntries(), [], 'no recovery storage keys survive the busy rejection');
    assert.ok(await runtime.repository.getNode(logicalId), 'logical node remains intact after the busy rejection');
    runtime.shadowCoordinator.endExternalMaintenance();

    runtime.mru.captureLogicalDeletion = realCapture;
    response = await runtime.handleMessage({
        type: 'RESOLVE_BOOKMARK_CONFLICT',
        conflictId: 'recovery-fenced-conflict',
        choice: 'delete-logical',
        confirmed: true
    });
    assert.equal(response.ok, true);
    assert.equal(response.result.status, 'resolved');
    const recoveryEntries = await runtime.mru.recoveryStore.list();
    assert.equal(recoveryEntries.length, 1, 'successful conflict deletion captures one recovery entry');
    assert.equal(recoveryEntries[0].url, 'https://recovery-conflict.example/');
    assert.equal(recoveryEntries[0].title, 'Recovery Conflict Tab');
    assert.equal(await runtime.repository.getNode(logicalId), null);
});

async function assertShadowEnableRejectedDuringMigrationFence(mode) {
    const simulator = new ChromeBookmarkSimulator({ idPrefix: '', idStart: 10, now: () => 1000 });
    const seeded = await seedBackgroundLegacyBookmarks(simulator);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: simulator } });
    const originalGetSubTree = gateway.getSubTree.bind(gateway);
    let enteredResolve;
    const entered = new Promise(resolve => { enteredResolve = resolve; });
    let releaseGate = null;
    if (mode === 'active') {
        const gate = new Promise(resolve => { releaseGate = resolve; });
        let gateHit = false;
        gateway.getSubTree = async id => {
            if (!gateHit) {
                gateHit = true;
                enteredResolve();
                await gate;
            }
            return originalGetSubTree(id);
        };
    } else {
        let failOnce = true;
        gateway.getSubTree = async id => {
            if (failOnce) {
                failOnce = false;
                throw new Error('injected migration error fence');
            }
            return originalGetSubTree(id);
        };
    }
    const initialShadowSettings = {
        ...DEFAULT_BOOKMARK_SHADOW_SETTINGS,
        enabled: true,
        batchSize: 100,
        quietDelayMs: 120000,
        maxDelayMs: 600000
    };
    const chrome = new FakeChrome({
        windows: [],
        storage: {
            bookmarkShadow: initialShadowSettings,
            windowToSession: { '101': seeded.work.id }
        }
    });
    const { runtime } = createRuntime({
        chrome,
        gateway,
        legacyMigration: realLegacyMigrationModule
    });
    try {
        await settleWithin(runtime.init({ isInstallation: true }), 1500, `runtime.init during ${mode} migration fence`);
        if (mode === 'active') {
            await settleWithin(entered, 1500, 'active migration to pause behind fence');
        } else {
            await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'error', 3000);
        }
        assert.equal(runtime.shadowCoordinator.isMaintenanceFenced(), true, `${mode} migration fence is active`);

        const mutationCalls = [];
        const coordinator = runtime.shadowCoordinator;
        const originalSetSettings = coordinator.setSettings.bind(coordinator);
        const originalSetEnabled = coordinator.setEnabled.bind(coordinator);
        coordinator.setSettings = partial => {
            mutationCalls.push(['setSettings', clone(partial)]);
            return originalSetSettings(partial);
        };
        coordinator.setEnabled = async enabled => {
            mutationCalls.push(['setEnabled', enabled]);
            return originalSetEnabled(enabled);
        };
        const settingsBefore = clone(coordinator.getSettings());
        const storedBefore = clone(chrome.localStorage.dump().bookmarkShadow);

        for (const message of [
            { type: 'SET_BOOKMARK_SHADOW_ENABLED', enabled: true },
            { type: 'SET_BOOKMARK_SHADOW_SETTINGS', settings: { enabled: true, batchSize: 25, quietDelayMs: 20000 } }
        ]) {
            const response = await runtime.handleMessage(message);
            assert.equal(response.ok, false, `${mode}: ${message.type} does not enable shadow under an active fence`);
            assert.equal(response.code, 'BOOKMARK_SHADOW_BUSY');
            assert.equal(response.retryable, true);
        }
        assert.deepEqual(coordinator.getSettings(), settingsBefore, `${mode}: in-memory settings stay unchanged`);
        assert.deepEqual(chrome.localStorage.dump().bookmarkShadow, storedBefore, `${mode}: stored settings stay unchanged`);
        assert.deepEqual(mutationCalls, [], `${mode}: coordinator mutation APIs are not invoked while fenced`);
        if (mode === 'error') {
            const status = (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status;
            assert.equal(status.phase, 'error', 'error-fenced enabling does not restart migration');
        }
        if (mode === 'active' && releaseGate) {
            releaseGate();
            releaseGate = null;
            await waitUntil(async () => (await runtime.handleMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' })).status.phase === 'done', 5000);
        }
    } finally {
        releaseGate?.();
    }
}

test('shadow enable messages return retryable BOOKMARK_SHADOW_BUSY without mutating settings during an active migration fence', async () => {
    await assertShadowEnableRejectedDuringMigrationFence('active');
});

test('shadow enable messages return retryable BOOKMARK_SHADOW_BUSY without mutating settings or restarting during an error migration fence', async () => {
    await assertShadowEnableRejectedDuringMigrationFence('error');
});

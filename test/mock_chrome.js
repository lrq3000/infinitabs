// test/mock_chrome.js
//
// Shared Node harness for the legacy background regression scripts. Event objects retain every
// registered listener (background runtime, LiveTabSync, MRU wiring) and `listeners[name]` stays a
// dispatch function so existing tests can drive events through the public listener boundary.
// The harness also exposes production BackgroundRuntime boot helpers with an injected
// MemoryLogicalDriver; ordinary operations thus run against the real pipeline/repository without
// needing a browser IndexedDB implementation.

import { readFileSync } from 'node:fs';
import { BackgroundRuntime } from '../src/core/background-runtime.js';
import { LogicalRepository } from '../src/core/logical-repository.js';
import { MutationPipeline } from '../src/core/mutation-pipeline.js';
import { MemoryLogicalDriver } from './helpers/memory-logical-driver.js';

// Read the authoritative package version instead of pinning a release literal in the Node Chrome mock.
const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const listenerRegistry = new Map();
const sentMessages = [];
const bookmarkCallCounts = {};

const clone = value => (value === undefined ? undefined : structuredClone(value));

function makeListenerBucket(name) {
    if (!listenerRegistry.has(name)) listenerRegistry.set(name, new Set());
    const bucket = listenerRegistry.get(name);
    const dispatch = (...args) => {
        const results = [];
        for (const listener of [...bucket]) {
            try {
                results.push(listener(...args));
            } catch (error) {
                results.push(Promise.reject(error));
            }
        }
        const promises = results.filter(result => result && typeof result.then === 'function');
        if (promises.length > 0) {
            return Promise.all(promises).then(() => results.find(result => result !== undefined && !(result && typeof result.then === 'function')));
        }
        if (results.includes(true)) return true;
        return results.length > 0 ? results[results.length - 1] : undefined;
    };
    dispatch.addListener = listener => {
        if (typeof listener === 'function') bucket.add(listener);
    };
    dispatch.removeListener = listener => {
        bucket.delete(listener);
    };
    dispatch.hasListener = listener => bucket.has(listener);
    dispatch.clear = () => bucket.clear();
    dispatch.dispatch = dispatch;
    return dispatch;
}

const listeners = {};
const buckets = new Map();
function event(name) {
    if (!buckets.has(name)) {
        buckets.set(name, makeListenerBucket(name));
        listeners[name] = buckets.get(name);
    }
    return buckets.get(name);
}

export function registerListener(name, listener) {
    const bucket = event(name);
    bucket.addListener(listener);
}

export function resetMockListeners() {
    for (const bucket of buckets.values()) bucket.clear();
}

const storage = { local: {}, session: {} };
const windows = [];
const tabs = [];
const groups = new Map();
const bookmarks = [];
let nextTabId = 1;
let nextGroupId = 1;
let nextBookmarkId = 1;
let nextWindowId = 1;

function findBookmark(id) {
    const stack = [...bookmarks];
    while (stack.length) {
        const node = stack.pop();
        if (node.id === id) return node;
        if (node.children) stack.push(...node.children);
    }
    return null;
}

function normalizeBookmarkIds(ids) {
    const flat = [];
    const visit = id => {
        if (Array.isArray(id)) { id.forEach(visit); return; }
        if (id === undefined || id === null) return;
        flat.push(String(id));
    };
    visit(ids);
    return flat;
}

function bookmarkSnapshot(node, withChildren = false) {
    if (!node) return null;
    const snapshot = { id: node.id, title: node.title, parentId: node.parentId, index: node.index, url: node.url, dateAdded: node.dateAdded ?? 0 };
    for (const key of Object.keys(snapshot)) if (snapshot[key] === undefined) delete snapshot[key];
    if (withChildren && !node.url) snapshot.children = (node.children || []).map(child => bookmarkSnapshot(child, true));
    return snapshot;
}

function updateBookmarkSiblingIndices(parent) {
    if (!parent || !Array.isArray(parent.children)) return;
    parent.children.forEach((child, index) => {
        child.index = index;
        child.parentId = parent.id;
    });
}

function recordBookmarkCall(method) {
    bookmarkCallCounts[method] = (bookmarkCallCounts[method] || 0) + 1;
}

export function getBookmarkCallCounts() { return { ...bookmarkCallCounts }; }
export function resetBookmarkCallCounts() {
    for (const key of Object.keys(bookmarkCallCounts)) delete bookmarkCallCounts[key];
}
export function getSentMessages() { return structuredClone(sentMessages); }
export function resetSentMessages() { sentMessages.length = 0; }

/** Registers an existing native group record (for fixtures that seed already-grouped tabs). */
export function addNativeGroup(windowId, id, title = 'Group', color = 'grey') {
    groups.set(id, { id, windowId, title, color });
    return groups.get(id);
}

const bookmarkEvents = {
    onCreated: event('bookmarks.onCreated'),
    onChanged: event('bookmarks.onChanged'),
    onMoved: event('bookmarks.onMoved'),
    onRemoved: event('bookmarks.onRemoved'),
    onChildrenReordered: event('bookmarks.onChildrenReordered'),
    onImportBegan: event('bookmarks.onImportBegan'),
    onImportEnded: event('bookmarks.onImportEnded')
};

function emitTabCreated(tab) {
    event('tabs.onCreated').dispatch(clone(tab));
    event('tabs.onCreated').dispatch; // keep reference for callers that inspect listener
}

function fireDeferred(...args) {
    // Events are dispatched asynchronously like Chrome; no unhandled rejection escapes.
    queueMicrotask(() => {
        try {
            const result = event(...args[0]).dispatch(...args.slice(1));
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch { /* listener isolation */ }
    });
}

function cloneWindow(win, populate = false) {
    const snapshot = { id: win.id, type: win.type, state: win.state, focused: win.focused, incognito: win.incognito, top: win.top, left: win.left, width: win.width, height: win.height };
    for (const key of Object.keys(snapshot)) if (snapshot[key] === undefined) delete snapshot[key];
    if (populate) snapshot.tabs = tabs.filter(tab => tab.windowId === win.id).sort((a, b) => a.index - b.index).map(tab => clone(tab));
    return snapshot;
}

function addNativeTab(data = {}) {
    const windowId = data.windowId ?? (windows.find(win => win.type === 'normal')?.id ?? windows[0]?.id ?? 1);
    let win = windows.find(candidate => candidate.id === windowId);
    if (!win) {
        win = { id: windowId, type: 'normal', state: 'normal', focused: false, incognito: false };
        windows.push(win);
    }
    const siblings = tabs.filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index);
    const id = data.id !== undefined ? data.id : nextTabId++;
    if (typeof id === 'number' && id >= nextTabId) nextTabId = id + 1;
    const requestedIndex = data.index === undefined ? siblings.length : Math.max(0, Math.min(data.index, siblings.length));
    const tab = {
        id,
        windowId,
        url: data.url ?? data.pendingUrl ?? 'about:blank',
        title: data.title ?? '',
        active: data.active ?? siblings.length === 0,
        index: requestedIndex,
        groupId: data.groupId ?? -1,
        pinned: Boolean(data.pinned),
        favIconUrl: data.favIconUrl
    };
    if (data.pendingUrl !== undefined) tab.pendingUrl = data.pendingUrl;
    if (tab.active) for (const other of siblings) other.active = false;
    tabs.push(tab);
    const ordered = tabs.filter(candidate => candidate.windowId === windowId).sort((a, b) => a.index - b.index);
    // Keep explicit array order stable around insertion by placing after siblings with smaller index.
    const insertionIndex = requestedIndex;
    const without = ordered.filter(candidate => candidate.id !== tab.id);
    without.splice(Math.min(insertionIndex, without.length), 0, tab);
    without.forEach((candidate, index) => { candidate.index = index; });
    return tab;
}

function updateGroupRecord(groupId, windowId, patch = {}) {
    const existing = groups.get(groupId) || { id: groupId, windowId, title: '', color: 'grey' };
    Object.assign(existing, patch);
    if (existing.windowId === undefined) existing.windowId = windowId;
    groups.set(groupId, existing);
    return existing;
}

function getTabOrThrow(id) {
    const tab = tabs.find(candidate => candidate.id === id);
    if (!tab) throw new Error(`No tab with id: ${id}`);
    return tab;
}

global.chrome = {
    runtime: {
        id: undefined,
        onInstalled: event('onInstalled'),
        onStartup: event('onStartup'),
        onSuspend: event('onSuspend'),
        onMessage: event('onMessage'),
        sendMessage: async msg => {
            sentMessages.push(clone(msg));
            return undefined;
        },
        getURL: path => `chrome-extension://mock-extension/${path}`,
        getManifest: () => ({ version: packageVersion })
    },
    commands: {
        getAll: async () => [],
        onCommand: event('commands.onCommand')
    },
    windows: {
        onCreated: event('windows.onCreated'),
        onRemoved: event('windows.onRemoved'),
        onBoundsChanged: event('windows.onBoundsChanged'),
        onFocusChanged: event('windows.onFocusChanged'),
        getAll: async (options = {}) => windows.map(win => cloneWindow(win, Boolean(options?.populate))),
        get: async (id, options = {}) => {
            const win = windows.find(candidate => candidate.id === id);
            if (!win) throw new Error(`No window with id: ${id}`);
            return cloneWindow(win, Boolean(options?.populate));
        },
        getLastFocused: async () => windows.find(win => win.focused) ?? windows[0] ?? null,
        getCurrent: async () => windows[0] ?? null,
        create: async (data = {}) => {
            const win = { id: data.id ?? nextWindowId++, type: data.type ?? 'normal', state: data.state ?? 'normal', focused: data.focused ?? true, incognito: Boolean(data.incognito), top: data.top, left: data.left, width: data.width, height: data.height };
            if (typeof win.id === 'number' && win.id >= nextWindowId) nextWindowId = win.id + 1;
            windows.push(win);
            if (win.focused) for (const other of windows) if (other !== win) other.focused = false;
            const snapshot = cloneWindow(win);
            event('windows.onCreated').dispatch(clone(snapshot));
            return snapshot;
        },
        update: async (id, data = {}) => {
            const win = windows.find(candidate => candidate.id === id);
            if (!win) throw new Error(`No window with id: ${id}`);
            if (data.focused === true) for (const other of windows) other.focused = other === win;
            Object.assign(win, data);
            return cloneWindow(win);
        },
        remove: async id => {
            const index = windows.findIndex(candidate => candidate.id === id);
            if (index === -1) throw new Error(`No window with id: ${id}`);
            const closingTabs = tabs.filter(tab => tab.windowId === id);
            for (const tab of closingTabs) {
                const tabIndex = tabs.indexOf(tab);
                if (tabIndex !== -1) tabs.splice(tabIndex, 1);
                event('tabs.onRemoved').dispatch(tab.id, { windowId: id, isWindowClosing: true });
            }
            const [win] = windows.splice(index, 1);
            event('windows.onRemoved').dispatch(win.id);
        }
    },
    tabs: {
        onCreated: event('tabs.onCreated'),
        onUpdated: event('tabs.onUpdated'),
        onRemoved: event('tabs.onRemoved'),
        onMoved: event('tabs.onMoved'),
        onActivated: event('tabs.onActivated'),
        onAttached: event('tabs.onAttached'),
        onDetached: event('tabs.onDetached'),
        query: async (queryInfo = {}) => tabs.filter(tab => {
            if (queryInfo.windowId !== undefined && queryInfo.windowId !== null && tab.windowId !== queryInfo.windowId) return false;
            if (queryInfo.active !== undefined && Boolean(tab.active) !== Boolean(queryInfo.active)) return false;
            if (queryInfo.groupId !== undefined && tab.groupId !== queryInfo.groupId) return false;
            if (queryInfo.index !== undefined && tab.index !== queryInfo.index) return false;
            if (queryInfo.url !== undefined && tab.url !== queryInfo.url) return false;
            if (queryInfo.lastFocusedWindow && !windows.find(win => win.id === tab.windowId)?.focused) return false;
            return true;
        }).sort((a, b) => a.windowId - b.windowId || a.index - b.index).map(tab => clone(tab)),
        get: async id => clone(getTabOrThrow(id)),
        create: async (data = {}) => {
            const tab = addNativeTab(data);
            const snapshot = clone(tab);
            event('tabs.onCreated').dispatch(clone(snapshot));
            if (tab.active) event('tabs.onActivated').dispatch({ tabId: tab.id, windowId: tab.windowId });
            return snapshot;
        },
        update: async (tabId, updateProperties = {}) => {
            const tab = getTabOrThrow(tabId);
            const changeInfo = {};
            if (updateProperties.active !== undefined) {
                const nextActive = Boolean(updateProperties.active);
                if (nextActive) {
                    for (const other of tabs) if (other.windowId === tab.windowId) other.active = other === tab;
                } else {
                    tab.active = false;
                }
            }
            for (const key of ['url', 'title', 'groupId', 'favIconUrl', 'pinned']) {
                if (updateProperties[key] !== undefined && tab[key] !== updateProperties[key]) {
                    tab[key] = updateProperties[key];
                    changeInfo[key] = updateProperties[key];
                }
            }
            if (Object.keys(changeInfo).length > 0) event('tabs.onUpdated').dispatch(tabId, clone(changeInfo), clone(tab));
            if (updateProperties.active === true) event('tabs.onActivated').dispatch({ tabId, windowId: tab.windowId });
            return clone(tab);
        },
        remove: async ids => {
            const idList = normalizeBookmarkIds(ids).map(id => (/^\d+$/.test(id) ? Number(id) : id));
            for (const id of idList) {
                const index = tabs.findIndex(tab => tab.id === id);
                if (index === -1) continue;
                const [tab] = tabs.splice(index, 1);
                event('tabs.onRemoved').dispatch(tab.id, { windowId: tab.windowId, isWindowClosing: false });
                const remaining = tabs.filter(candidate => candidate.windowId === tab.windowId).sort((a, b) => a.index - b.index);
                remaining.forEach((candidate, idx) => { candidate.index = idx; });
                if (tab.active && remaining.length > 0) {
                    const replacement = remaining[Math.min(index, remaining.length - 1)];
                    replacement.active = true;
                    event('tabs.onActivated').dispatch({ tabId: replacement.id, windowId: replacement.windowId });
                }
            }
        },
        move: async (ids, moveInfo = {}) => {
            const idList = normalizeBookmarkIds(ids).map(id => (/^\d+$/.test(id) ? Number(id) : id));
            const moved = [];
            for (const id of idList) {
                const tab = getTabOrThrow(id);
                const windowTabs = tabs.filter(candidate => candidate.windowId === tab.windowId).sort((a, b) => a.index - b.index);
                const fromIndex = tab.index;
                const targetIndex = moveInfo.index === -1 ? windowTabs.length : moveInfo.index;
                windowTabs.splice(windowTabs.indexOf(tab), 1);
                const insertion = Math.max(0, Math.min(targetIndex, windowTabs.length));
                windowTabs.splice(insertion, 0, tab);
                // Replace the window's tabs in array with reordered list preserving array slot.
                windowTabs.forEach((candidate, index) => { candidate.index = index; });
                event('tabs.onMoved').dispatch(id, { windowId: tab.windowId, fromIndex, toIndex: tab.index });
                moved.push(clone(tab));
            }
            return moved;
        },
        group: async ({ tabIds, groupId } = {}) => {
            const idList = normalizeBookmarkIds(tabIds).map(id => (/^\d+$/.test(id) ? Number(id) : id));
            let nativeGroupId = groupId;
            if (nativeGroupId === undefined) {
                nativeGroupId = nextGroupId++;
                updateGroupRecord(nativeGroupId, getTabOrThrow(idList[0]).windowId, { title: '', color: 'grey' });
                event('tabGroups.onCreated').dispatch(clone(groups.get(nativeGroupId)));
            }
            const added = [];
            for (const id of idList) {
                const tab = getTabOrThrow(id);
                if (tab.groupId === nativeGroupId) continue;
                tab.groupId = nativeGroupId;
                added.push(tab);
                event('tabs.onUpdated').dispatch(tab.id, { groupId: nativeGroupId }, clone(tab));
            }
            return nativeGroupId;
        },
        ungroup: async ids => {
            const idList = normalizeBookmarkIds(ids).map(id => (/^\d+$/.test(id) ? Number(id) : id));
            for (const id of idList) {
                const tab = tabs.find(candidate => candidate.id === id);
                if (!tab || tab.groupId === -1) continue;
                tab.groupId = -1;
                event('tabs.onUpdated').dispatch(tab.id, { groupId: -1 }, clone(tab));
            }
        }
    },
    tabGroups: {
        onCreated: event('tabGroups.onCreated'),
        onUpdated: event('tabGroups.onUpdated'),
        onRemoved: event('tabGroups.onRemoved'),
        get: async groupId => {
            const group = groups.get(groupId);
            if (!group) throw new Error(`No group with id: ${groupId}`);
            return clone(group);
        },
        update: async (groupId, data = {}) => {
            const group = updateGroupRecord(groupId, tabs.find(tab => tab.groupId === groupId)?.windowId ?? windows[0]?.id, data);
            event('tabGroups.onUpdated').dispatch(clone(group));
            return clone(group);
        }
    },
    storage: {
        local: {
            get: async keys => {
                if (keys === undefined || keys === null) return clone(storage.local);
                const keyList = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
                const result = {};
                for (const key of keyList) if (Object.prototype.hasOwnProperty.call(storage.local, key)) result[key] = clone(storage.local[key]);
                return result;
            },
            set: async items => {
                const changes = {};
                for (const [key, value] of Object.entries(items)) {
                    changes[key] = { oldValue: clone(storage.local[key]), newValue: clone(value) };
                    storage.local[key] = clone(value);
                }
                event('storage.onChanged').dispatch(clone(changes), 'local');
            },
            remove: async keys => {
                for (const key of Array.isArray(keys) ? keys : [keys]) delete storage.local[key];
            },
            clear: async () => { for (const key of Object.keys(storage.local)) delete storage.local[key]; }
        },
        session: {
            get: async keys => {
                if (keys === undefined || keys === null) return clone(storage.session);
                const keyList = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
                const result = {};
                for (const key of keyList) if (Object.prototype.hasOwnProperty.call(storage.session, key)) result[key] = clone(storage.session[key]);
                return result;
            },
            set: async items => { Object.assign(storage.session, clone(items)); },
            remove: async keys => { for (const key of Array.isArray(keys) ? keys : [keys]) delete storage.session[key]; }
        },
        onChanged: event('storage.onChanged')
    },
    bookmarks: {
        ...bookmarkEvents,
        search: async query => {
            recordBookmarkCall('search');
            if (!query || query.title === undefined) return [];
            return bookmarks.filter(node => node.title === query.title).map(node => bookmarkSnapshot(node, false));
        },
        get: async idOrList => {
            recordBookmarkCall('get');
            const ids = normalizeBookmarkIds(idOrList);
            const nodes = ids.map(findBookmark).filter(Boolean).map(node => bookmarkSnapshot(node, true));
            return nodes;
        },
        getChildren: async id => {
            recordBookmarkCall('getChildren');
            const node = findBookmark(String(id));
            if (!node) return [];
            return (node.children || []).slice().sort((a, b) => a.index - b.index).map(child => bookmarkSnapshot(child, false));
        },
        getSubTree: async id => {
            recordBookmarkCall('getSubTree');
            const node = findBookmark(String(id));
            return node ? [bookmarkSnapshot(node, true)] : [];
        },
        getTree: async () => {
            recordBookmarkCall('getTree');
            const roots = bookmarks.filter(node => node.parentId === undefined || node.parentId === null || node.parentId === '0');
            return [{ id: '0', title: '', children: roots.map(node => bookmarkSnapshot(node, true)) }];
        },
        create: async data => {
            recordBookmarkCall('create');
            const id = data.id !== undefined ? String(data.id) : String(nextBookmarkId++);
            const parent = data.parentId !== undefined ? findBookmark(String(data.parentId)) : null;
            const node = {
                id,
                title: data.title ?? '',
                parentId: data.parentId !== undefined ? String(data.parentId) : undefined,
                url: data.url,
                dateAdded: Date.now(),
                index: 0,
                children: data.url === undefined ? [] : undefined
            };
            if (parent) {
                if (!Array.isArray(parent.children)) parent.children = [];
                const insertion = data.index === undefined ? parent.children.length : Math.max(0, Math.min(data.index, parent.children.length));
                parent.children.splice(insertion, 0, node);
                updateBookmarkSiblingIndices(parent);
            }
            bookmarks.push(node);
            event('bookmarks.onCreated').dispatch(node.id, bookmarkSnapshot(node, true));
            return bookmarkSnapshot(node, true);
        },
        update: async (id, changes) => {
            recordBookmarkCall('update');
            const node = findBookmark(String(id));
            if (!node) throw new Error(`Bookmark not found: ${id}`);
            if (changes.title !== undefined) node.title = changes.title;
            if (changes.url !== undefined) node.url = changes.url;
            event('bookmarks.onChanged').dispatch(node.id, clone(changes));
            return bookmarkSnapshot(node, false);
        },
        move: async (id, destination = {}) => {
            recordBookmarkCall('move');
            const node = findBookmark(String(id));
            if (!node) throw new Error(`Bookmark not found: ${id}`);
            const oldParent = findBookmark(String(node.parentId));
            const oldParentId = oldParent?.id ?? null;
            let oldIndex = node.index;
            if (oldParent?.children) {
                const idx = oldParent.children.indexOf(node);
                if (idx !== -1) oldParent.children.splice(idx, 1);
                oldIndex = idx;
                updateBookmarkSiblingIndices(oldParent);
            }
            const newParent = destination.parentId !== undefined ? findBookmark(String(destination.parentId)) : oldParent;
            if (newParent) {
                node.parentId = newParent.id;
                if (!Array.isArray(newParent.children)) newParent.children = [];
                let requested = destination.index;
                if (requested === undefined) requested = newParent === oldParent ? oldIndex : newParent.children.length;
                if (newParent === oldParent && oldIndex < requested) requested -= 1;
                const insertion = Math.max(0, Math.min(requested, newParent.children.length));
                newParent.children.splice(insertion, 0, node);
                updateBookmarkSiblingIndices(newParent);
            }
            event('bookmarks.onMoved').dispatch(node.id, {
                parentId: node.parentId,
                index: node.index,
                oldParentId,
                oldIndex
            });
            return bookmarkSnapshot(node, false);
        },
        remove: async id => {
            recordBookmarkCall('remove');
            const node = findBookmark(String(id));
            if (!node) return;
            if (!node.url && Array.isArray(node.children) && node.children.length > 0) {
                throw new Error('Can not remove non-empty bookmark folder');
            }
            const parent = findBookmark(String(node.parentId));
            if (parent?.children) {
                const idx = parent.children.indexOf(node);
                if (idx !== -1) parent.children.splice(idx, 1);
                updateBookmarkSiblingIndices(parent);
            }
            const globalIndex = bookmarks.indexOf(node);
            if (globalIndex !== -1) bookmarks.splice(globalIndex, 1);
            event('bookmarks.onRemoved').dispatch(node.id, { parentId: node.parentId, index: node.index, node: bookmarkSnapshot(node, true) });
        },
        removeTree: async id => {
            recordBookmarkCall('removeTree');
            const removeRecursive = nodeId => {
                const node = findBookmark(String(nodeId));
                if (!node) return;
                for (const child of [...(node.children || [])]) removeRecursive(child.id);
                const parent = findBookmark(String(node.parentId));
                if (parent?.children) {
                    const idx = parent.children.indexOf(node);
                    if (idx !== -1) parent.children.splice(idx, 1);
                    updateBookmarkSiblingIndices(parent);
                }
                const globalIndex = bookmarks.indexOf(node);
                if (globalIndex !== -1) bookmarks.splice(globalIndex, 1);
                event('bookmarks.onRemoved').dispatch(node.id, { parentId: node.parentId, index: node.index, node: bookmarkSnapshot(node, true) });
            };
            removeRecursive(id);
        }
    },
    sidePanel: {
        setPanelBehavior: async () => {}
    }
};

// Driver-facing helper for tests that want to inspect or mutate mock state.
export function getMockState() {
    return { storage, windows, tabs, groups, bookmarks };
}

// Test-only aliases used by the legacy fixtures; production code never reads these.
global.self = {
    crypto: {
        randomUUID: () => crypto.randomUUID()
    }
};
if (!global.crypto) global.crypto = globalThis.crypto;
global.importScripts = () => {};
global.formatGroupTitle = function (title, color) {
    return `${title || 'Group'} [${color || 'grey'}]`;
};
global.parseGroupTitle = function (fullTitle) {
    const match = /^(.*?) \[([a-z]+)\]$/.exec(fullTitle || '');
    return match ? { name: match[1].trim(), color: match[2].toLowerCase() } : { name: fullTitle, color: 'grey' };
};

// --- Production BackgroundRuntime boot helpers with injected in-memory store ---

export function createBackgroundStore() {
    return new MemoryLogicalDriver();
}

/**
 * Seeds one logical session/tabs/live links in a MemoryLogicalDriver before BackgroundRuntime
 * initialization. Returns the seed callback result; the seed repository and pipeline are closed
 * so a fresh runtime pipeline replays/materializes persisted driver state.
 */
let seedSequence = 0;

export async function seedCoreRepository(store, seed) {
    const pipeline = new MutationPipeline({ store, maxBatchSize: 64 });
    const prefix = ++seedSequence;
    let counter = 0;
    const repository = new LogicalRepository({
        store,
        pipeline,
        cacheSize: 128,
        createUuid: () => `${prefix}-seed-${++counter}`,
        clock: () => 1000 + counter
    });
    await repository.init();
    const result = await seed(repository);
    await repository.materializePending();
    await pipeline.close();
    return result;
}

/** Seeds one flat logical session (optionally with live-link attachments and lastActive). */
export async function seedLogicalSession(store, {
    name = 'Seeded',
    windowId = null,
    tabs = [],
    lastActiveIndex = null
} = {}) {
    return seedCoreRepository(store, async repository => {
        const sessionReceipt = await repository.createSession({ name });
        await sessionReceipt.materialized;
        const sessionId = sessionReceipt.value.sessionId;
        const nodes = [];
        for (const [index, spec] of tabs.entries()) {
            const receipt = await repository.createTab({
                sessionId,
                containerId: spec.containerId ?? sessionId,
                url: spec.url,
                title: spec.title
            });
            await receipt.materialized;
            nodes.push(receipt.value);
            if (spec.liveTabId !== undefined && spec.liveTabId !== null) {
                const attach = await repository.attachLive({
                    nativeTabId: spec.liveTabId,
                    windowId: spec.windowId ?? windowId ?? 1,
                    nativeGroupId: spec.groupId ?? -1,
                    lastKnownIndex: spec.index ?? index,
                    lastKnownUrl: spec.url,
                    lastKnownTitle: spec.title
                }, receipt.value.logicalId);
                await attach.materialized;
            }
        }
        if (lastActiveIndex !== null && lastActiveIndex !== undefined && nodes[lastActiveIndex]) {
            const activeReceipt = await repository.setLastActiveLogical(sessionId, nodes[lastActiveIndex].logicalId);
            await activeReceipt.materialized;
        }
        return { sessionId, nodes };
    });
}

/**
 * Creates a production BackgroundRuntime wired to the shared mock chrome and an injected
 * MemoryLogicalDriver, registers the exact production Chrome event listeners, and optionally
 * initializes it. Returns the runtime so tests drive public messages/events only.
 */
export async function startBackgroundForTest({
    store = createBackgroundStore(),
    initialize = false,
    initOptions = { isInstallation: true },
    ...runtimeOptions
} = {}) {
    resetMockListeners();
    const runtime = new BackgroundRuntime({
        chrome: global.chrome,
        store,
        ...runtimeOptions
    });
    runtime.attachChromeListeners(global.chrome);
    if (initialize) await runtime.init(initOptions);
    return runtime;
}

export { listeners, storage, bookmarks, tabs, windows, groups };

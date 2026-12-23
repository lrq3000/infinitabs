import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { MemoryStorage } from './storage-fixture.mjs';

const silentLogger = { warn: () => {}, error: () => {}, info: () => {}, log: () => {} };

// Repository-backed browser double for MRU tests. Logical identity and live links are real core records;
// chrome.bookmarks is a tripwire proxy so any legacy bookmark access fails loudly and is counted.
export class BrowserFixture {
    static async create() {
        const fixture = new BrowserFixture();
        await fixture.#initialize();
        return fixture;
    }

    constructor() {
        this.windows = new Map([
            [1, { id: 1, type: 'normal', focused: true, incognito: false }],
            [2, { id: 2, type: 'normal', focused: false, incognito: false }]
        ]);
        this.tabs = new Map([
            [11, { id: 11, windowId: 1, active: true, url: 'https://a.test', title: 'A', groupId: -1 }],
            [22, { id: 22, windowId: 2, active: true, url: 'https://c.test', title: 'C', groupId: -1 }]
        ]);
        this.windowToSession = { 1: 'session-s', 2: 'session-other' };
        this.listeners = {};
        this.messages = [];
        this.bookmarkCalls = [];
        this.nextNativeTabId = 100;
        const uuidQueue = ['session-s', 'session-other', 'session-closed', 'logical-a', 'logical-b', 'logical-c', 'logical-d'];
        let generated = 0;
        this.createUuid = () => uuidQueue.length ? uuidQueue.shift() : `generated-${++generated}`;
        const event = name => ({ addListener: fn => { (this.listeners[name] ??= []).push(fn); } });
        const bookmarkTrap = new Proxy({}, {
            get: (_target, prop) => {
                this.bookmarkCalls.push(String(prop));
                if (['onCreated', 'onRemoved', 'onChanged', 'onMoved'].includes(prop)) return event(`bookmark-${String(prop)}`);
                throw new Error(`chrome.bookmarks.${String(prop)} must not be accessed by MRU`);
            },
            set: (_target, prop) => {
                this.bookmarkCalls.push(`set:${String(prop)}`);
                throw new Error(`chrome.bookmarks.${String(prop)} must not be written by MRU`);
            },
            has: (_target, prop) => {
                this.bookmarkCalls.push(`has:${String(prop)}`);
                throw new Error('chrome.bookmarks must not be probed by MRU');
            },
            ownKeys: () => {
                this.bookmarkCalls.push('ownKeys');
                throw new Error('chrome.bookmarks must not be enumerated by MRU');
            }
        });
        this.chrome = {
            runtime: { id: 'fixture', getURL: path => `chrome-extension://fixture/${path}`, sendMessage: async message => { this.messages.push(message); } },
            storage: { local: new MemoryStorage(), session: new MemoryStorage() },
            bookmarks: bookmarkTrap,
            windows: {
                getLastFocused: async () => [...this.windows.values()].find(window => window.focused) || [...this.windows.values()][0],
                get: async id => { const value = this.windows.get(id); if (!value) throw new Error('Window closed'); return structuredClone(value); },
                getAll: async () => [...this.windows.values()].map(win => ({ ...win, tabs: [...this.tabs.values()].filter(tab => tab.windowId === win.id).map(tab => ({ ...tab })) })),
                update: async (id, values) => { if (values.focused) for (const win of this.windows.values()) win.focused = false; Object.assign(this.windows.get(id), values); },
                create: async values => {
                    const id = Math.max(...this.windows.keys()) + 1;
                    if (values.focused) for (const win of this.windows.values()) win.focused = false;
                    this.windows.set(id, { id, type: values.type || 'normal', focused: Boolean(values.focused), incognito: false });
                    const tab = { id: id * 100, windowId: id, url: values.url, active: true, groupId: -1, title: '' };
                    this.tabs.set(tab.id, tab);
                    return { ...this.windows.get(id), tabs: [{ ...tab }] };
                },
                remove: async id => {
                    this.windows.delete(id);
                    for (const tab of [...this.tabs.values()]) if (tab.windowId === id) this.tabs.delete(tab.id);
                    // Mirror background windows.onRemoved cleanup: a removed window cannot leave a stale live binding behind.
                    if (this.windowToSession && Object.prototype.hasOwnProperty.call(this.windowToSession, String(id))) delete this.windowToSession[String(id)];
                    if (Object.prototype.hasOwnProperty.call(this.windowToSession, id)) delete this.windowToSession[id];
                    for (const listener of this.listeners['windows-removed'] || []) { try { listener(id); } catch { /* Fixture listener errors do not affect remove semantics. */ } }
                },
                onFocusChanged: event('focus'),
                onRemoved: event('windows-removed')
            },
            tabs: {
                get: async id => { const tab = this.tabs.get(id); if (!tab) throw new Error('Tab closed'); return { ...tab }; },
                update: async (id, values) => {
                    const tab = this.tabs.get(id); if (!tab) throw new Error('Tab closed');
                    if (values.active) for (const other of this.tabs.values()) if (other.windowId === tab.windowId) other.active = false;
                    Object.assign(tab, values); return { ...tab };
                },
                query: async query => [...this.tabs.values()].filter(tab => (query.windowId === undefined || query.windowId === tab.windowId) && (query.active === undefined || query.active === tab.active)).map(tab => ({ ...tab })),
                remove: async id => {
                    for (const tabId of [id].flat()) {
                        const tab = this.tabs.get(tabId);
                        if (!tab) continue;
                        this.tabs.delete(tabId);
                        if (tab.active) {
                            const sibling = [...this.tabs.values()].find(candidate => candidate.windowId === tab.windowId);
                            if (sibling) sibling.active = true;
                        }
                    }
                }
            },
            commands: { onCommand: event('command'), getAll: async () => [{ name: 'open-mru-switcher', shortcut: 'Ctrl+Down' }] }
        };
    }

    async #initialize() {
        this.driver = new MemoryLogicalDriver();
        this.pipeline = new MutationPipeline({ store: this.driver, maxBatchSize: 64 });
        this.repository = new LogicalRepository({
            store: this.driver,
            pipeline: this.pipeline,
            cacheSize: 64,
            createUuid: this.createUuid,
            clock: () => Date.now()
        });
        await this.repository.init();
        this.sessions = {};
        this.sessions.s = await this.#createSession('Source');
        this.sessions.other = await this.#createSession('Other');
        this.sessions.closed = await this.#createSession('Saved');
        this.tabsByLogicalId = {};
        this.tabsByLogicalId.a = await this.#createTab(this.sessions.s.sessionId, 'A', 'https://a.test');
        this.tabsByLogicalId.b = await this.#createTab(this.sessions.s.sessionId, 'B', 'https://b.test');
        this.tabsByLogicalId.c = await this.#createTab(this.sessions.other.sessionId, 'C', 'https://c.test');
        this.tabsByLogicalId.d = await this.#createTab(this.sessions.closed.sessionId, 'D', 'https://d.test');
        this.logicalIds = Object.fromEntries(Object.entries(this.tabsByLogicalId).map(([name, node]) => [name, node.logicalId]));
        await this.attach(11, this.logicalIds.a);
        await this.attach(22, this.logicalIds.c);
        this.liveSync = {
            protectedTabIds: new Set(),
            addProtectedTabId(nativeTabId) { this.protectedTabIds.add(nativeTabId); },
            removeProtectedTabId(nativeTabId) { this.protectedTabIds.delete(nativeTabId); },
            focusOrMountLogicalTab: (windowId, logicalId) => this.mount(windowId, logicalId),
            unmountLogicalIds: logicalIds => this.unmountLogicalIds(logicalIds)
        };
    }

    async #createSession(name) {
        const receipt = await this.repository.createSession({ name });
        await receipt.materialized;
        return receipt.value;
    }

    async #createTab(sessionId, title, url) {
        const receipt = await this.repository.createTab({ sessionId, containerId: sessionId, url, title, anchorLogicalId: null, relation: 'after' });
        await receipt.materialized;
        return receipt.value;
    }

    createTab(sessionId, title, url) {
        return this.#createTab(sessionId, title, url);
    }

    async createSession(name) {
        return this.#createSession(name);
    }

    async attach(nativeTabId, logicalId, windowId) {
        const tab = this.tabs.get(nativeTabId);
        const receipt = await this.repository.attachLive({
            nativeTabId,
            windowId: windowId ?? tab?.windowId ?? 1,
            groupId: tab?.groupId ?? -1,
            index: 0,
            url: tab?.url ?? '',
            title: tab?.title ?? ''
        }, logicalId);
        await receipt.materialized;
    }

    async detach(nativeTabId, expectedLogicalId = null) {
        const receipt = await this.repository.detachLive(nativeTabId, { expectedLogicalId });
        await receipt.materialized;
    }

    async updateTab(logicalId, patch) {
        const receipt = await this.repository.updateTabMetadata(logicalId, patch);
        if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
    }

    async moveTab(logicalId, targetSessionId) {
        const receipt = await this.repository.moveNodes([logicalId], targetSessionId, { endOfContainer: true });
        if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
    }

    async deleteNodes(logicalIds) {
        const receipt = await this.repository.deleteNodes(logicalIds);
        if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
    }

    async bind(windowId, sessionId) {
        // SessionService.bindWindowToSession persists the mapping; the fixture keeps the same observable bound-window contract without duplicating its live sync.
        this.windowToSession[windowId] = sessionId;
    }

    async mount(windowId, logicalId) {
        const node = await this.repository.getNode(logicalId);
        if (!node) throw new Error(`Logical tab missing: ${logicalId}`);
        const links = await this.repository.getLiveLinksForLogical(logicalId);
        let tabId = null;
        let mounted = false;
        for (const link of links) {
            if (!this.tabs.has(link.nativeTabId)) {
                await this.detach(link.nativeTabId, logicalId);
                continue;
            }
            tabId = link.nativeTabId;
            break;
        }
        if (tabId === null) {
            const id = this.nextNativeTabId++;
            this.tabs.set(id, { id, windowId, url: node.url, title: node.title, active: false, groupId: -1 });
            tabId = id;
            await this.attach(tabId, logicalId, windowId);
            mounted = true;
        }
        const tab = this.tabs.get(tabId);
        for (const other of this.tabs.values()) if (other.windowId === tab.windowId) other.active = other.id === tabId;
        for (const win of this.windows.values()) win.focused = win.id === tab.windowId;
        return { action: mounted ? 'mounted' : 'focused', tabId, logicalId };
    }

    async unmountLogicalIds(logicalIds) {
        const unmountedIds = [];
        for (const logicalId of logicalIds) {
            const links = await this.repository.getLiveLinksForLogical(logicalId);
            for (const link of links) {
                if (this.tabs.has(link.nativeTabId)) await this.chrome.tabs.remove(link.nativeTabId);
                await this.detach(link.nativeTabId, logicalId);
            }
            if (links.length) unmountedIds.push(logicalId);
        }
        return { unmountedIds, failedIds: [] };
    }

    async nodesInContainer(containerId) {
        const page = await this.repository.getContainerPage(containerId, { limit: 500 });
        return page.items;
    }

    options(overrides = {}) {
        return {
            chrome: this.chrome,
            repository: this.repository,
            liveSync: this.liveSync,
            initialize: async () => {},
            windowToSessionRef: () => this.windowToSession,
            getWindowSessionId: windowId => this.windowToSession[String(windowId)] ?? null,
            focusOrMount: this.mount.bind(this),
            bindSession: this.bind.bind(this),
            logger: silentLogger,
            ...overrides
        };
    }
}

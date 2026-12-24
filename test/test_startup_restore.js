// Repository-backed startup, workspace restore, worker wake, and new-empty-session regressions.
// Adapted from the bookmark-backed legacy suite: each subprocess runs one case in a fresh
// module/global environment, but the production BackgroundRuntime now uses an injected
// MemoryLogicalDriver (IndexedDB-compatible schema) and real Chrome API mock events. Oracles
// assert stable UUID logicalIds, UUID session bindings, logical node survival, and zero
// chrome.bookmarks.getSubTree calls / bookmark mutations on ordinary paths.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const clone = value => (value === undefined ? undefined : structuredClone(value));

class StartupFixture {
    async prepare({
        reload = true,
        blank = false,
        pending = false,
        layout = null,
        attachLive = null,
        lastActiveIndex = null
    } = {}) {
        const mock = await import('./mock_chrome.js');
        this.mock = mock;
        mock.resetMockListeners();
        this.listeners = mock.listeners;
        // Clear persisted storage/local+session between browser lifetimes inside subprocess.
        const localDump = await chrome.storage.local.get(null);
        if (Object.keys(localDump).length > 0) await chrome.storage.local.remove(Object.keys(localDump));
        const sessionDump = await chrome.storage.session.get(null);
        if (Object.keys(sessionDump).length > 0) await chrome.storage.session.remove(Object.keys(sessionDump));

        this.windows = new Map();
        this.tabs = new Map();
        this.groups = new Map();
        this.events = new Set();
        this.hooks = {};
        this.nextWindow = 1;
        this.nextTab = 10;
        this.nextGroup = 100;
        this.worker = 0;
        this.logs = [];
        this.store = mock.createBackgroundStore();
        this.runtime = null;

        this.windows.set(1, { id: 1, type: 'normal', state: 'normal', focused: true, incognito: false });
        // Raw native tab snapshot map (tabs.get returns snapshots like Chrome).
        this.rawTabs = new Map();
        this.installChromeOverrides();
        chrome.runtime.getURL = file => `chrome-extension://fixture/${file}`;

        const defaultLayout = [
            { title: 'Saved A', url: 'https://example.test/a' },
            { title: 'Saved B', url: 'https://example.test/b' },
            ...(blank ? [{ title: 'Saved blank', url: 'about:blank' }] : [])
        ];
        const effectiveLayout = layout ?? defaultLayout;
        const shouldAttach = attachLive !== null ? attachLive : !reload && !pending;
        // Create native tabs for attach mode before seeding so liveLinks carry their native IDs.
        const attachSpecs = [];
        if (shouldAttach) {
            let tabIndex = 0;
            const collect = (specs, parentGroup = null) => {
                for (const spec of specs) {
                    if (spec.children) {
                        collect(spec.children, null);
                        continue;
                    }
                    const native = this.addTab(1, pending ? (spec.pendingUrl || spec.url) : spec.url, {
                        pendingUrl: pending ? spec.url : undefined,
                        title: pending ? '' : spec.title,
                        active: tabIndex === 0,
                        index: tabIndex,
                        groupId: -1
                    });
                    attachSpecs.push({ url: spec.url, tabId: native.id, title: spec.title, pendingUrl: pending ? spec.url : undefined });
                    tabIndex += 1;
                }
            };
            collect(effectiveLayout);
        }
        this.sessionId = await mock.seedCoreRepository(this.store, async repository => {
            const sessionReceipt = await repository.createSession({ name: 'Saved Session' });
            await sessionReceipt.materialized;
            const sessionId = sessionReceipt.value.sessionId;
            const created = [];
            const createList = async (containerId, specs) => {
                for (const spec of specs) {
                    if (spec.children) {
                        const groupReceipt = await repository.createGroup({
                            sessionId,
                            containerId,
                            name: spec.name ?? 'Saved group',
                            color: spec.color ?? 'blue'
                        });
                        await groupReceipt.materialized;
                        await createList(groupReceipt.value.logicalId, spec.children);
                        continue;
                    }
                    const receipt = await repository.createTab({
                        sessionId,
                        containerId,
                        url: spec.url,
                        title: spec.title ?? spec.url
                    });
                    await receipt.materialized;
                    created.push({ node: receipt.value, spec });
                }
            };
            await createList(sessionId, effectiveLayout);
            // Attach live links for attach mode in created order matching attachSpecs.
            for (let index = 0; index < attachSpecs.length; index += 1) {
                const target = attachSpecs[index];
                const match = created.find(entry => entry.spec.url === target.url && (entry.spec.title ?? entry.spec.url) === target.title);
                if (!match) continue;
                const attach = await repository.attachLive({
                    nativeTabId: target.tabId,
                    windowId: 1,
                    nativeGroupId: -1,
                    lastKnownIndex: index,
                    lastKnownUrl: target.url,
                    lastKnownTitle: target.title || target.url
                }, match.node.logicalId);
                await attach.materialized;
            }
            const activeIndex = lastActiveIndex ?? 0;
            const activeNode = created[activeIndex]?.node;
            if (activeNode) {
                const activeReceipt = await repository.setLastActiveLogical(sessionId, activeNode.logicalId);
                await activeReceipt.materialized;
            }
            return sessionId;
        });
        this.initialLogicalIds = (await this.store.readAll('nodes')).map(node => node.logicalId).sort();
        this.windowToSession = { 1: this.sessionId };
        this.snapshot = { id: 'last', sessions: [{ sessionId: this.sessionId, windowId: 1 }], isTrivial: false };
        const storageValues = {
            windowToSession: this.windowToSession,
            reloadOnRestart: reload,
            lastKnownWorkspace: this.snapshot,
            workspaceHistory: [this.snapshot]
        };
        if (!shouldAttach && this.windows.has(1)) {
            // Browser-startup simulation: the previous browser process owned window 1 but its
            // native tabs are gone; the replacement window will mount the target logical tab.
            chrome.storage.local.set && await chrome.storage.local.set(storageValues);
        } else {
            await chrome.storage.local.set(storageValues);
        }
        await this.loadWorker();
        return this;
    }

    installChromeOverrides() {
        const fixture = this;
        chrome.windows.getAll = async (options = {}) => [...fixture.windows.values()].map(win => ({
            ...clone(win),
            ...(options?.populate ? { tabs: [...fixture.tabs.values()].filter(tab => tab.windowId === win.id).sort((a, b) => a.index - b.index).map(tab => clone(tab)) } : {})
        }));
        chrome.windows.get = async id => {
            if (!fixture.windows.has(id)) throw new Error(`Window ${id} has closed`);
            return clone(fixture.windows.get(id));
        };
        chrome.windows.create = async (data = {}) => {
            if (fixture.hooks.createWindow) await fixture.hooks.createWindow(data);
            const win = fixture.addWindow(data);
            const createdTabs = [];
            if (data.url) {
                const tab = fixture.addTab(win.id, data.url, { active: true, index: 0 });
                createdTabs.push(clone(tab));
                fixture.emit('windows.onCreated', clone(win));
                fixture.emit('tabs.onCreated', clone(tab));
                fixture.emit('tabs.onActivated', { tabId: tab.id, windowId: win.id });
            } else {
                fixture.emit('windows.onCreated', clone(win));
            }
            return { ...clone(win), tabs: createdTabs };
        };
        chrome.windows.update = async (id, changes = {}) => {
            const win = fixture.windows.get(id);
            if (!win) throw new Error(`Window ${id} has closed`);
            if (changes.focused === true) for (const other of fixture.windows.values()) other.focused = other === win;
            Object.assign(win, changes);
            return clone(win);
        };
        chrome.windows.remove = async id => {
            if (fixture.hooks.removeWindow) await fixture.hooks.removeWindow(id);
            if (!fixture.windows.has(id)) throw new Error(`Window ${id} has closed`);
            const closingTabs = [...fixture.tabs.values()].filter(tab => tab.windowId === id);
            for (const tab of closingTabs) {
                fixture.tabs.delete(tab.id);
                fixture.rawTabs.delete(tab.id);
                fixture.emit('tabs.onRemoved', tab.id, { windowId: id, isWindowClosing: true });
            }
            fixture.windows.delete(id);
            fixture.emit('windows.onRemoved', id);
        };
        chrome.tabs.query = async (query = {}) => {
            if (fixture.hooks.query) await fixture.hooks.query(query);
            const list = [...fixture.tabs.values()]
                .filter(tab => {
                    if (query.windowId !== undefined && query.windowId !== null && tab.windowId !== query.windowId) return false;
                    if (query.active !== undefined && Boolean(tab.active) !== Boolean(query.active)) return false;
                    if (query.groupId !== undefined && tab.groupId !== query.groupId) return false;
                    if (query.index !== undefined && tab.index !== query.index) return false;
                    if (query.url !== undefined && tab.url !== query.url) return false;
                    if (query.lastFocusedWindow && !fixture.windows.get(tab.windowId)?.focused) return false;
                    return true;
                })
                .sort((a, b) => a.windowId - b.windowId || a.index - b.index || a.id - b.id)
                .map(tab => clone(tab));
            return list;
        };
        chrome.tabs.get = async id => {
            if (fixture.hooks.tab) await fixture.hooks.tab(id);
            const tab = fixture.tabs.get(id);
            if (!tab) throw new Error(`No tab with id ${id}`);
            return clone(tab);
        };
        chrome.tabs.create = async (data = {}) => {
            const windowId = data.windowId ?? [...fixture.windows.keys()].find(id => fixture.windows.get(id).type === 'normal') ?? 1;
            const tab = fixture.addTab(windowId, data.url, data);
            const snapshot = clone(tab);
            fixture.emit('tabs.onCreated', snapshot);
            if (tab.active) fixture.emit('tabs.onActivated', { tabId: tab.id, windowId });
            return snapshot;
        };
        chrome.tabs.update = async (id, data = {}) => {
            const tab = fixture.tabs.get(id);
            if (!tab) throw new Error(`No tab with id ${id}`);
            const changeInfo = {};
            if (data.active === true) {
                for (const other of fixture.tabs.values()) if (other.windowId === tab.windowId) other.active = other.id === id;
            }
            if (data.active === false) tab.active = false;
            for (const key of ['url', 'title', 'groupId', 'favIconUrl']) {
                if (data[key] !== undefined) {
                    tab[key] = data[key];
                    changeInfo[key] = data[key];
                }
            }
            if (Object.keys(changeInfo).length > 0) fixture.emit('tabs.onUpdated', id, clone(changeInfo), clone(tab));
            if (data.active === true) fixture.emit('tabs.onActivated', { tabId: id, windowId: tab.windowId });
            return clone(tab);
        };
        chrome.tabs.remove = async ids => {
            for (const id of [].concat(ids)) {
                if (fixture.hooks.removeTab) await fixture.hooks.removeTab(id);
                const tab = fixture.tabs.get(id);
                if (!tab) continue;
                fixture.tabs.delete(id);
                fixture.rawTabs.delete(id);
                fixture.emit('tabs.onRemoved', id, { windowId: tab.windowId, isWindowClosing: false });
                const remaining = [...fixture.tabs.values()].filter(candidate => candidate.windowId === tab.windowId).sort((a, b) => a.index - b.index);
                remaining.forEach((candidate, index) => { candidate.index = index; });
                if (tab.active && remaining.length > 0) {
                    remaining[0].active = true;
                    fixture.emit('tabs.onActivated', { tabId: remaining[0].id, windowId: tab.windowId });
                }
            }
        };
        chrome.tabs.move = async (ids, info = {}) => {
            const selected = [].concat(ids);
            const first = fixture.tabs.get(selected[0]);
            if (!first) return [];
            const windowTabs = [...fixture.tabs.values()].filter(tab => tab.windowId === first.windowId).sort((a, b) => a.index - b.index);
            let targetIndex = info.index === -1 ? windowTabs.length : Math.max(0, info.index ?? windowTabs.length);
            for (const id of selected) {
                const tab = fixture.tabs.get(id);
                if (!tab) continue;
                const current = windowTabs.findIndex(candidate => candidate.id === id);
                const [moved] = windowTabs.splice(current, 1);
                windowTabs.splice(Math.min(targetIndex, windowTabs.length), 0, moved);
                targetIndex += 1;
                fixture.emit('tabs.onMoved', id, { windowId: tab.windowId, fromIndex: current, toIndex: moved.index });
            }
            windowTabs.forEach((tab, index) => { tab.index = index; });
            return selected.map(id => clone(fixture.tabs.get(id))).filter(Boolean);
        };
        chrome.tabs.group = async ({ tabIds, groupId } = {}) => {
            const ids = [].concat(tabIds);
            let nativeGroupId = groupId;
            if (nativeGroupId === undefined) {
                nativeGroupId = fixture.nextGroup++;
                const first = fixture.tabs.get(ids[0]);
                fixture.groups.set(nativeGroupId, { id: nativeGroupId, windowId: first?.windowId, title: '', color: 'grey' });
                fixture.emit('tabGroups.onCreated', clone(fixture.groups.get(nativeGroupId)));
            }
            for (const id of ids) {
                const tab = fixture.tabs.get(id);
                if (!tab) continue;
                const old = tab.groupId;
                tab.groupId = nativeGroupId;
                if (old !== nativeGroupId) fixture.emit('tabs.onUpdated', id, { groupId: nativeGroupId }, clone(tab));
            }
            return nativeGroupId;
        };
        chrome.tabs.ungroup = async ids => {
            if (fixture.hooks.ungroup) await fixture.hooks.ungroup(ids);
            for (const id of [].concat(ids)) {
                const tab = fixture.tabs.get(id);
                if (!tab) continue;
                const old = tab.groupId;
                tab.groupId = -1;
                if (old !== -1) fixture.emit('tabs.onUpdated', id, { groupId: -1 }, clone(tab));
            }
        };
        chrome.tabGroups.get = async groupId => {
            if (fixture.hooks.groupGet) await fixture.hooks.groupGet(groupId);
            const group = fixture.groups.get(groupId);
            if (!group) throw new Error(`No group with id ${groupId}`);
            return clone(group);
        };
        chrome.tabGroups.update = async (groupId, changes = {}) => {
            const group = fixture.groups.get(groupId) || { id: groupId, windowId: 1, title: '', color: 'grey' };
            Object.assign(group, changes);
            fixture.groups.set(groupId, group);
            fixture.emit('tabGroups.onUpdated', clone(group));
            return clone(group);
        };
    }

    addWindow(data = {}) {
        const id = data.id ?? ++this.nextWindow;
        if (typeof id === 'number' && id >= this.nextWindow) this.nextWindow = id + 1;
        const win = { id, type: data.type ?? 'normal', state: data.state ?? 'normal', focused: data.focused ?? false, incognito: Boolean(data.incognito), top: data.top, left: data.left, width: data.width, height: data.height };
        this.windows.set(id, win);
        return win;
    }

    addTab(windowId, url, data = {}) {
        const id = data.id ?? ++this.nextTab;
        if (typeof id === 'number' && id >= this.nextTab) this.nextTab = id + 1;
        const siblings = [...this.tabs.values()].filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index);
        const requestedIndex = data.index === undefined ? siblings.length : Math.max(0, Math.min(data.index, siblings.length));
        for (const sibling of siblings) if (data.active) sibling.active = false;
        const tab = {
            id,
            windowId,
            url,
            title: data.title ?? '',
            active: data.active ?? siblings.length === 0,
            index: requestedIndex,
            groupId: data.groupId ?? -1,
            pinned: false,
            ...(data.pendingUrl !== undefined ? { pendingUrl: data.pendingUrl } : {})
        };
        this.tabs.set(id, tab);
        const ordered = [...this.tabs.values()].filter(candidate => candidate.windowId === windowId).sort((a, b) => a.index - b.index || a.id - b.id);
        ordered.forEach((candidate, index) => { candidate.index = index; });
        return tab;
    }

    emit(name, ...args) {
        const dispatcher = this.listeners[name];
        if (typeof dispatcher !== 'function') return Promise.resolve(undefined);
        const result = Promise.resolve().then(() => dispatcher(...args));
        this.events.add(result);
        result.finally(() => this.events.delete(result)).catch(() => {});
        return result;
    }

    async drain() {
        for (let round = 0; round < 20; round += 1) {
            await new Promise(resolve => setTimeout(resolve, 10));
            if (this.events.size === 0) {
                await Promise.resolve();
                if (this.events.size === 0) return;
            }
            await Promise.allSettled([...this.events]);
        }
    }

    async loadWorker() {
        const { BackgroundRuntime } = await import('../src/core/background-runtime.js');
        this.mock.resetMockListeners();
        this.worker += 1;
        const logger = {
            log: (...args) => this.logs.push(['log', ...args]),
            warn: (...args) => this.logs.push(['warn', ...args]),
            error: (...args) => this.logs.push(['error', ...args])
        };
        this.runtime = new BackgroundRuntime({
            chrome,
            store: this.store,
            logger,
            // Startup fixture's sessionSnapshot helper asserts the legacy full logicalTabs view.
            legacyFullStateCompatibility: true
        });
        this.runtime.attachChromeListeners(chrome);
        return this.runtime;
    }

    async ready() {
        // Send an initialization-only message and wait for core readiness.
        return this.send({ type: 'GET_SESSION_META', windowId: 1 });
    }

    send(message) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Message timed out: ${message.type}`)), 6000);
            this.listeners.onMessage(message, {}, response => {
                clearTimeout(timer);
                resolve(clone(response));
            });
        });
    }

    async session(windowId = 1) {
        const response = await this.send({ type: 'GET_CURRENT_SESSION_STATE', windowId });
        return response.session;
    }

    async meta(windowId = 1) {
        return this.send({ type: 'GET_SESSION_META', windowId });
    }

    async repositoryNodes(sessionId) {
        const nodes = await this.runtime.repository.store.readAll('nodes');
        return nodes.filter(node => node.sessionId === sessionId);
    }

    async logicalRows(sessionId) {
        return this.runtime.logicalSearch
            ? this.flattenLegacy(sessionId)
            : null;
    }

    async flattenSession(sessionId) {
        const rows = [];
        const decorate = item => {
            const live = this.runtime.repository.liveByLogicalId?.get?.(item.logicalId);
            return { ...item, liveTabIds: live ? [...live].sort((a, b) => a - b) : [] };
        };
        const walk = async containerId => {
            const page = await this.runtime.repository.getContainerPage(containerId, { limit: 200 });
            for (const item of page.items) {
                rows.push(decorate(item));
                if (item.kind === 'group') await walk(item.logicalId);
            }
        };
        await walk(sessionId);
        return rows;
    }

    async restored() {
        await this.drain();
        assert.equal(this.windows.has(1), false, 'Successful replacement closes the original window');
        const liveWindow = [...this.windows.keys()][0];
        assert.ok(liveWindow !== undefined, 'A replacement window exists');
        const session = await this.session(liveWindow);
        assert.equal(session.sessionId, this.sessionId, 'Replacement window keeps the persisted UUID session');
        const rows = await this.flattenSession(this.sessionId);
        const liveRows = rows.filter(row => row.kind === 'tab' && (row.liveTabIds || []).length > 0);
        assert.equal(liveRows.length, 1, `Restore mounts exactly one target logical tab: ${JSON.stringify({ rows, windows: [...this.windows.keys()], tabs: [...this.tabs.values()], logs: this.logs.filter(entry => entry[0] === 'error' || entry[0] === 'warn') })}`);
        assert.equal(liveRows[0].liveTabIds.length, 1);
        const native = await chrome.tabs.get(liveRows[0].liveTabIds[0]);
        assert.equal(native.url, liveRows[0].url);
        const ids = rows.map(row => row.logicalId).sort();
        assert.deepEqual(ids, this.initialLogicalIds, 'Restore keeps logical identities stable');
        return { liveWindow, session, rows };
    }

    bookmarkCallTotal() {
        const counts = this.mock.getBookmarkCallCounts();
        return Object.values(counts).reduce((sum, count) => sum + count, 0);
    }
}

const cases = {
    async 'restored workspace mounts last active logical tab with stable identities and zero bookmark reads'() {
        const f = await new StartupFixture().prepare({ reload: true, layout: [
            { title: 'Saved A', url: 'https://example.test/a' },
            { title: 'Saved B', url: 'https://example.test/b' }
        ], lastActiveIndex: 1 });
        f.mock.resetBookmarkCallCounts();
        await f.listeners.onStartup();
        const { liveWindow, rows } = await f.restored();
        const mounted = rows.find(row => row.kind === 'tab' && row.liveTabIds.length === 1);
        assert.equal(mounted.title, 'Saved B', 'lastActiveLogicalId target is mounted');
        assert.equal(f.bookmarkCallTotal(), 0, 'startup restore makes zero bookmark API calls');
        const meta = await f.meta(liveWindow);
        assert.equal(meta.sessionId, f.sessionId);
    },

    async 'failed original closure rolls back and retries without duplicating logical nodes'() {
        const f = await new StartupFixture().prepare({ reload: true });
        f.mock.resetBookmarkCallCounts();
        f.hooks.removeWindow = async id => { if (id === 1) throw new Error('Original window refuses closure'); };
        await assert.rejects(() => f.listeners.onStartup(), /Original window refuses closure/);
        await f.drain();
        assert.equal(f.windows.has(1), true, 'Original window retained after failed replacement close');
        assert.deepEqual((await f.runtime.repository.store.readAll('nodes')).map(node => node.logicalId).sort(), f.initialLogicalIds,
            'Failed restore does not duplicate or lose logical records');
        const stored = await chrome.storage.local.get('windowToSession');
        assert.deepEqual(stored.windowToSession, { 1: f.sessionId });
        f.hooks.removeWindow = null;
        await f.listeners.onStartup();
        await f.restored();
        assert.equal(f.bookmarkCallTotal(), 0);
    },

    async 'transient window create failure retries restoration via later message'() {
        const f = await new StartupFixture().prepare({ reload: true });
        const originalCreate = chrome.windows.create;
        let fail = true;
        chrome.windows.create = async data => {
            if (fail) { fail = false; throw new Error('Transient startup failure'); }
            return originalCreate(data);
        };
        await assert.rejects(() => f.listeners.onStartup(), /Transient startup failure/);
        await f.drain();
        assert.equal(f.windows.has(1), true);
        await f.ready();
        await f.restored();
    },

    async 'second replacement failure restores original primary bindings'() {
        const f = await new StartupFixture().prepare({ reload: false });
        const secondSessionId = await f.mock.seedCoreRepository(f.store, async repository => {
            const receipt = await repository.createSession({ name: 'Second saved session' });
            await receipt.materialized;
            const tab = await repository.createTab({ sessionId: receipt.value.sessionId, containerId: receipt.value.sessionId, url: 'https://example.test/c', title: 'C' });
            await tab.materialized;
            return receipt.value.sessionId;
        });
        const secondWindow = f.addWindow({ id: 2 });
        await chrome.storage.local.set({ windowToSession: { 1: f.sessionId, 2: secondSessionId } });
        await f.listeners.onInstalled({ reason: 'update' });
        await f.drain();
        const before = await f.session(1);
        const snapshot = { id: 'two', sessions: [{ sessionId: f.sessionId, windowId: 1 }, { sessionId: secondSessionId, windowId: 2 }] };
        const originalCreate = chrome.windows.create;
        let creates = 0;
        chrome.windows.create = async data => {
            if (++creates === 2) throw new Error('Second replacement creation failed');
            return originalCreate(data);
        };
        const response = await f.send({ type: 'RESTORE_WORKSPACE', snapshot });
        await f.drain();
        assert.ok(response.error, JSON.stringify(response));
        assert.equal((await f.session(1)).sessionId, before.sessionId);
        assert.equal(f.windows.has(1), true);
        assert.deepEqual([...f.windows.keys()].sort(), [1, 2]);
        const stored = await chrome.storage.local.get('windowToSession');
        assert.equal(stored.windowToSession[1], f.sessionId);
        assert.equal(stored.windowToSession[2], secondSessionId);
    },

    async 'missing session never closes original windows'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const snapshot = { id: 'missing', sessions: [{ sessionId: 'missing-session', windowId: 1 }] };
        const response = await f.send({ type: 'RESTORE_WORKSPACE', snapshot });
        await f.drain();
        assert.ok(response.error, 'Missing session is reported');
        assert.equal(f.windows.has(1), true, 'Original window remains open');
        assert.equal((await f.session(1)).sessionId, f.sessionId);
    },

    async 'multiple windows preserve groups and an empty saved session'() {
        const f = await new StartupFixture().prepare({ reload: true });
        // Seed a group with saved child and an empty second session.
        const seededGroup = await f.mock.seedCoreRepository(f.store, async repository => {
            const receipt = await repository.createSession({ name: 'Grouped saved session' });
            await receipt.materialized;
            const sessionId = receipt.value.sessionId;
            const group = await repository.createGroup({ sessionId, containerId: sessionId, name: 'Saved research', color: 'blue' });
            await group.materialized;
            const child = await repository.createTab({ sessionId, containerId: group.value.logicalId, url: 'https://example.test/a', title: 'Child A' });
            await child.materialized;
            return { sessionId, groupId: group.value.logicalId, childId: child.value.logicalId };
        });
        const emptySessionId = await f.mock.seedCoreRepository(f.store, async repository => {
            const receipt = await repository.createSession({ name: 'Empty session' });
            await receipt.materialized;
            return receipt.value.sessionId;
        });
        f.initialLogicalIds = (await f.store.readAll('nodes')).map(node => node.logicalId).sort();
        const snapshot = {
            id: 'multi',
            sessions: [
                { sessionId: f.sessionId, windowId: 1 },
                { sessionId: seededGroup.sessionId, windowId: 2 },
                { sessionId: emptySessionId, windowId: 3 }
            ]
        };
        await chrome.storage.local.set({ lastKnownWorkspace: snapshot, workspaceHistory: [snapshot] });
        await f.listeners.onStartup();
        await f.drain();
        assert.equal(f.windows.has(1), false);
        assert.equal(f.windows.size, 3);
        const bound = (await chrome.storage.local.get('windowToSession')).windowToSession;
        const windowsBySession = new Map();
        for (const [winKey, sessionId] of Object.entries(bound)) windowsBySession.set(sessionId, Number(winKey));
        assert.ok(windowsBySession.has(f.sessionId));
        assert.ok(windowsBySession.has(seededGroup.sessionId));
        assert.ok(windowsBySession.has(emptySessionId));
        const groupedRows = await f.flattenSession(seededGroup.sessionId);
        const groupRow = groupedRows.find(row => row.kind === 'group');
        const childRow = groupedRows.find(row => row.logicalId === seededGroup.childId);
        assert.ok(groupRow && groupRow.name === 'Saved research' && groupRow.color === 'blue');
        assert.equal(childRow.containerId, seededGroup.groupId);
        const emptyRows = await f.flattenSession(emptySessionId);
        assert.equal(emptyRows.length, 0, 'Empty session restores empty');
        assert.deepEqual((await f.store.readAll('nodes')).map(node => node.logicalId).sort(), f.initialLogicalIds);
    },

    async 'repeated browser lifetimes never grow sessions or duplicate logical ids'() {
        const f = await new StartupFixture().prepare({ reload: true });
        for (let restart = 0; restart < 3; restart += 1) {
            if (restart) {
                const sessionDump = await chrome.storage.session.get(null);
                if (Object.keys(sessionDump).length > 0) await chrome.storage.session.remove(Object.keys(sessionDump));
                // Browser restart: previous replacement window closed so next startup creates a new one.
                for (const id of [...f.windows.keys()]) f.windows.delete(id);
                f.tabs.clear();
                await f.loadWorker();
            }
            await f.listeners.onStartup();
            await f.drain();
            const sessions = await f.runtime.repository.listSessions();
            assert.equal(sessions.length, 1, 'Saved session count never grows across browser lifetimes');
            assert.equal(f.windows.size, 1);
            const rows = await f.flattenSession(f.sessionId);
            assert.deepEqual(rows.map(row => row.logicalId).sort(), f.initialLogicalIds);
        }
    },

    async 'startup excludes its own internal placeholder'() {
        const f = await new StartupFixture().prepare({ reload: true });
        await f.listeners.onStartup();
        const { rows } = await f.restored();
        assert.ok(rows.every(row => !(row.url || '').startsWith('chrome-extension://')), 'internal bridge/helper URLs are never saved as logical tabs');
    },

    async 'tab event before startup restores only once'() {
        const f = await new StartupFixture().prepare({ reload: true });
        const first = f.emit('tabs.onCreated', { id: 999, windowId: 1, url: 'https://example.test/pre', title: 'Pre', active: true, index: 0, groupId: -1 });
        await first;
        await f.listeners.onStartup();
        await f.restored();
        assert.equal(f.windows.size, 1);
        assert.equal(f.tabs.size, 1, 'Only the mounted replacement tab exists');
        const rows = await f.flattenSession(f.sessionId);
        assert.deepEqual(rows.map(row => row.logicalId).sort(), f.initialLogicalIds);
    },

    async 'late original tab events cannot duplicate saved logical tabs'() {
        const f = await new StartupFixture().prepare({ reload: true });
        await f.listeners.onStartup();
        await f.restored();
        // A stale event naming a closed/removed native tab must not create a logical record.
        f.emit('tabs.onCreated', { id: 888, windowId: 1, url: 'https://example.test/a', title: 'Saved A', active: false, index: 0, groupId: -1 });
        await f.drain();
        const rows = await f.flattenSession(f.sessionId);
        assert.equal(rows.length, f.initialLogicalIds.length);
        assert.deepEqual(rows.map(row => row.logicalId).sort(), f.initialLogicalIds);
    },

    async 'saved blanks and repeated URLs retain their identities'() {
        const f = await new StartupFixture().prepare({ reload: true, blank: true, layout: [
            { title: 'Saved A', url: 'https://example.test/a' },
            { title: 'Intentional second A', url: 'https://example.test/a' },
            { title: 'Saved blank', url: 'about:blank' }
        ], lastActiveIndex: 2 });
        await f.listeners.onStartup();
        const { rows } = await f.restored();
        assert.equal(rows.length, 3);
        assert.equal(rows.filter(row => row.kind === 'tab').length, 3);
        assert.equal(rows.filter(row => row.url === 'https://example.test/a').length, 2, 'Repeated URLs remain distinct logical records');
        assert.equal(rows.filter(row => row.url === 'about:blank').length, 1, 'Legitimate saved blank stays a logical record');
        assert.ok(rows.find(row => row.title === 'Saved blank').liveTabIds.length === 1, 'lastActive saved blank mounts as the target');
    },

    async 'pending URLs reconcile without extra blank logical nodes'() {
        const f = await new StartupFixture().prepare({ reload: false, pending: true, attachLive: true, layout: [
            { title: 'Pending A', url: 'https://example.test/pending-a' },
            { title: 'Pending B', url: 'https://example.test/pending-b' }
        ] });
        await f.listeners.onInstalled({ reason: 'install' });
        await f.drain();
        const rows = await f.flattenSession(f.sessionId);
        assert.equal(rows.length, 2, 'Pending navigation URLs do not create extra blank logical records');
        for (const row of rows) {
            assert.ok(!row.url.startsWith('about:blank'), 'Pending URL is used instead of inventing a blank tab');
            assert.equal(row.liveTabIds.length, 1);
        }
    },

    async 'worker wake retains restored binding and new live tabs'() {
        const f = await new StartupFixture().prepare({ reload: true });
        await f.listeners.onStartup();
        const { liveWindow } = await f.restored();
        await chrome.storage.session.set({ 'infinitabs.workspaceReady': true });
        await f.loadWorker();
        const meta = await f.meta(liveWindow);
        assert.equal(meta.sessionId, f.sessionId, 'Worker wake keeps the window binding');
        const tab = await chrome.tabs.create({ windowId: liveWindow, url: 'https://example.test/new', active: true, title: 'New Tab' });
        await f.drain();
        const rowsAfterCreate = await f.flattenSession(f.sessionId);
        const created = rowsAfterCreate.find(row => row.liveTabIds && row.liveTabIds.includes(tab.id));
        assert.ok(created, 'New tab after worker wake is attached to a logical record');
        assert.equal(rowsAfterCreate.filter(row => row.title === 'New Tab' || row.url === 'https://example.test/new').length, 1);
        await f.loadWorker();
        const awakeMeta = await f.meta(liveWindow);
        assert.equal(awakeMeta.sessionId, f.sessionId);
        const awakeRows = await f.flattenSession(f.sessionId);
        const awake = awakeRows.find(row => row.liveTabIds && row.liveTabIds.includes(tab.id));
        assert.equal(awake.logicalId, created.logicalId, 'Worker restart preserves the new tab logicalId');
        assert.equal(f.windows.has(1), false, 'Worker restart is not a browser-startup workspace restoration');
    },

    async 'installation is not browser-startup restoration'() {
        const f = await new StartupFixture().prepare({ reload: true });
        await f.listeners.onInstalled({ reason: 'update' });
        await f.drain();
        assert.equal(f.windows.has(1), true, 'Installation event does not auto-close/replace the window');
        assert.equal(f.windows.size, 1);
        assert.deepEqual((await f.runtime.repository.store.readAll('nodes')).map(node => node.logicalId).sort(), f.initialLogicalIds);
    },

    async 'late binding and tab creation share one import'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const win = f.addWindow({ id: 2 });
        const native = f.addTab(win.id, 'https://example.test/new', { active: true, title: 'New' });
        // Race window binding against a tab creation event in the newly created window.
        const binding = f.emit('windows.onCreated', clone(win));
        f.emit('tabs.onCreated', clone(native));
        await binding;
        await f.drain();
        let boundSessionId = null;
        for (let attempt = 0; attempt < 100 && !boundSessionId; attempt += 1) {
            const stored = await chrome.storage.local.get('windowToSession');
            boundSessionId = stored.windowToSession?.[String(win.id)] ?? stored.windowToSession?.[win.id] ?? null;
            if (!boundSessionId) await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.ok(boundSessionId, 'New window must be bound to a UUID session');
        await f.drain();
        const rows = await f.flattenSession(boundSessionId);
        const matching = rows.filter(row => row.liveTabIds && row.liveTabIds.includes(native.id));
        assert.equal(matching.length, 1, 'Binding sync and onCreated attach one logical record to the native tab');
    },

    async 'unrelated user window is captured during restoration'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        let userWindowId = null;
        f.hooks.createWindow = async () => {
            f.hooks.createWindow = null;
            const userWin = f.addWindow({ id: 7 });
            userWindowId = userWin.id;
            const userTab = f.addTab(userWin.id, 'https://example.test/user', { active: true, title: 'User' });
            f.emit('windows.onCreated', clone(userWin));
            f.emit('tabs.onCreated', clone(userTab));
        };
        const response = await f.send({ type: 'RESTORE_WORKSPACE', snapshot: f.snapshot });
        await f.drain();
        assert.equal(response.success, true, JSON.stringify(response));
        assert.ok(userWindowId, 'Unrelated window created during restore');
        await f.runtime.init();
        await f.drain();
        const meta = await f.meta(userWindowId);
        assert.ok(meta?.sessionId, 'Unrelated user window is bound to a session');
        const rows = await f.flattenSession(meta.sessionId);
        assert.equal(rows.filter(row => row.url === 'https://example.test/user').length, 1);
    },

    async 'clean shutdown retains the auto-reload workspace'() {
        const f = await new StartupFixture().prepare({ reload: true });
        await f.listeners.onInstalled({ reason: 'update' });
        await f.drain();
        // Simulate closing the only window; auto-reload keeps lastKnownWorkspace for restart.
        const snapshot = (await chrome.storage.local.get('lastKnownWorkspace')).lastKnownWorkspace;
        assert.ok(snapshot, 'Auto-reload retains lastKnownWorkspace');
        await chrome.windows.remove(1);
        await f.drain();
        assert.deepEqual((await chrome.storage.local.get('lastKnownWorkspace')).lastKnownWorkspace, snapshot);
    },

    async 'clean shutdown without auto-reload still clears crash status'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'update' });
        await f.drain();
        // Seed a rich workspace history and lastKnownWorkspace, then close all tracked windows.
        const snapshot = { id: 'old', sessions: [{ sessionId: f.sessionId, windowId: 1 }], isTrivial: false };
        await chrome.storage.local.set({ lastKnownWorkspace: snapshot, reloadOnRestart: false });
        await f.runtime.sessionService.init();
        await chrome.windows.remove(1);
        await f.drain();
        assert.equal((await chrome.storage.local.get('lastKnownWorkspace')).lastKnownWorkspace, null);
        const crash = await f.send({ type: 'CHECK_CRASH_STATUS' });
        assert.equal(crash.crashed, false);
    },

    async 'new empty session requires fresh confirmation and saves latest pages before unloading'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        // Create a second live logical tab in window 1 by creating a native tab.
        const secondNative = await chrome.tabs.create({ windowId: 1, url: 'https://example.test/second', active: false, title: 'Second' });
        await f.drain();
        const before = await f.flattenSession(f.sessionId);
        const liveRows = before.filter(row => (row.liveTabIds || []).length > 0);
        assert.ok(liveRows.length >= 2, `Two saved tabs are live before switch: ${JSON.stringify(before)}`);
        const initialIds = [...f.tabs.keys()];
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.sessionId };
        const prompt = await f.send(request);
        assert.deepEqual(prompt.confirmationRequired, initialIds, 'Multiple live tabs require confirmation');
        assert.deepEqual([...f.tabs.keys()], initialIds, 'Confirmation request does not unload anything');
        const sourceBefore = await f.flattenSession(f.sessionId);
        const sourceFirst = sourceBefore.find(row => (row.liveTabIds || []).includes(initialIds[0]));
        assert.ok(sourceFirst);
        // Navigate before confirming; source metadata must be checkpointed before native close.
        await chrome.tabs.update(initialIds[0], { url: 'https://example.test/navigated', title: 'Latest page' });
        await f.drain();
        const created = await f.send({ ...request, confirmedTabIds: prompt.confirmationRequired });
        assert.equal(created.success, true, JSON.stringify(created));
        assert.notEqual(created.sessionId, f.sessionId);
        const meta = await f.meta(1);
        assert.equal(meta.sessionId, created.sessionId);
        const destinationRows = await f.flattenSession(created.sessionId);
        assert.equal(destinationRows.length, 0, 'New empty session has no logical tabs');
        const sourceRows = await f.flattenSession(f.sessionId);
        const navigated = sourceRows.find(row => row.logicalId === sourceFirst.logicalId);
        assert.equal(navigated.url, 'https://example.test/navigated', 'Latest navigation is checkpointed before source unterming');
        assert.equal((await chrome.storage.local.get('windowToSession')).windowToSession[1], created.sessionId);
        assert.equal(secondNative.id !== initialIds[0], true);
        assert.equal(f.bookmarkCallTotal(), 0, 'CREATE_EMPTY_SESSION would be zero bookmark calls; reset counted startup reads if any');
    },

    async 'new empty session switches a single tab without prompting and retains source logical node'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        // Leave a single live non-internal tab in window 1.
        const liveIds = [...f.tabs.keys()];
        for (const id of liveIds.slice(1)) await chrome.tabs.remove(id);
        // Detach removed logical links cleanly.
        await f.drain();
        const singleRequest = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.sessionId };
        const response = await f.send(singleRequest);
        assert.equal(response.success, true, JSON.stringify(response));
        assert.ok(response.sessionId && response.sessionId !== f.sessionId);
        assert.equal((await f.meta(1)).sessionId, response.sessionId);
        const sourceRows = await f.flattenSession(f.sessionId);
        assert.ok(sourceRows.length >= 1, 'Source logical nodes are retained after unmount');
        assert.ok(sourceRows.every(row => (row.liveTabIds || []).length === 0), 'Source live links detached');
        const destinationRows = await f.flattenSession(response.sessionId);
        assert.equal(destinationRows.length, 0);
        assert.equal((await chrome.tabs.query({ windowId: 1 })).some(tab => !f.runtime.mru.isInternalTab(tab)), false, 'Only internal bridge/harness tabs remain after empty switch');
    },

    async 'failed destination binding keeps source binding and logical nodes'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const initialIds = [...f.tabs.keys()];
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.sessionId };
        let prompt = await f.send(request);
        if (!prompt.confirmationRequired) {
            // If only one live tab, the switch would already have succeeded; seed two live tabs first.
            await chrome.tabs.create({ windowId: 1, url: 'https://example.test/extra', active: false, title: 'Extra' });
            await f.drain();
            prompt = await f.send(request);
        }
        const originals = [...f.tabs.keys()];
        const originalSet = chrome.storage.local.set;
        chrome.storage.local.set = async values => {
            if (values.windowToSession && Object.values(values.windowToSession).some(id => id !== f.sessionId)) {
                throw new Error('Injected destination persistence failure');
            }
            return originalSet(values);
        };
        let result;
        try {
            result = await f.send({ ...request, confirmedTabIds: prompt.confirmationRequired });
        } finally {
            chrome.storage.local.set = originalSet;
        }
        assert.ok(result.error, 'Binding persistence failure must be reported');
        assert.equal((await f.meta(1)).sessionId, f.sessionId, 'Original session binding remains after failed switch');
        const stored = await chrome.storage.local.get('windowToSession');
        assert.equal(stored.windowToSession[1], f.sessionId);
        const sourceRows = await f.flattenSession(f.sessionId);
        assert.ok(sourceRows.length >= 2, 'Source logical records remain saved');
        void initialIds; void originals;
    },

    async 'new empty session never imports a delayed native tab into the wrong session binding'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        await chrome.tabs.create({ windowId: 1, url: 'https://example.test/extra', active: false, title: 'Extra' });
        await f.drain();
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.sessionId };
        const { confirmationRequired } = await f.send(request);
        const lateUrl = 'https://example.test/late';
        let lateTab = null;
        f.hooks.removeTab = async id => {
            if (lateTab || !confirmationRequired.includes(id)) return;
            lateTab = await chrome.tabs.create({ windowId: 1, url: lateUrl, active: true, title: 'Late' });
        };
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.equal(result.success, true, JSON.stringify(result));
        await f.drain();
        assert.ok(lateTab, 'Late tab created during switch');
        const meta = await f.meta(1);
        // The window is now bound to the new empty session; ensure the late native tab was not saved into the source session as live after close
        const sourceRows = await f.flattenSession(f.sessionId);
        const sourceLate = sourceRows.find(row => row.url === lateUrl);
        assert.equal(sourceLate, undefined, 'Late tab from the new window must not be imported into the previous session');
        const destinationRows = await f.flattenSession(result.sessionId);
        assert.equal(destinationRows.filter(row => row.url === lateUrl).length, 1, 'Late tab belongs to the destination session');
        assert.equal(meta.sessionId, result.sessionId);
    },

    async 'new empty session does not publish legacy STATE_UPDATED full-session broadcasts'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        f.mock.resetSentMessages();
        await chrome.tabs.create({ windowId: 1, url: 'https://example.test/extra', active: false, title: 'Extra' });
        await f.drain();
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.sessionId };
        const { confirmationRequired } = await f.send(request);
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.equal(result.success, true);
        await new Promise(resolve => setTimeout(resolve, 250));
        const sent = f.mock.getSentMessages();
        assert.equal(sent.some(message => message.type === 'STATE_UPDATED'), false, 'No legacy N-item STATE_UPDATED broadcast');
        assert.ok(sent.some(message => message.type === 'SESSIONS_LIST_CHANGED'), 'Session list changes are announced via bounded bridge message');
    },

    async 'failed workspace restore leaves history untouched after settling'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const originalCreate = chrome.windows.create;
        chrome.windows.create = async () => { throw new Error('Injected restore creation failure'); };
        try {
            const response = await f.send({ type: 'RESTORE_WORKSPACE', snapshot: f.snapshot });
            assert.ok(response.error);
        } finally {
            chrome.windows.create = originalCreate;
        }
        await new Promise(resolve => setTimeout(resolve, 1200));
        const stored = await chrome.storage.local.get('lastKnownWorkspace');
        assert.deepEqual(stored.lastKnownWorkspace, f.snapshot, 'Failed restore must not publish an intermediate workspace');
        assert.equal(f.windows.has(1), true);
    }
};

if (process.argv[2]) {
    const timer = setTimeout(() => { console.error('Startup regression deadlocked'); process.exit(1); }, 15000);
    cases[process.argv[2]]().then(() => { clearTimeout(timer); process.exit(0); }, error => {
        console.error(error);
        process.exit(1);
    });
} else {
    for (const name of Object.keys(cases)) test(name, () => {
        const result = spawnSync(process.execPath, [__filename, name], { encoding: 'utf8', timeout: 20000 });
        assert.equal(result.status, 0, `${name}\n${result.stdout}\n${result.stderr}`);
    });
}

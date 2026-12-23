// Repository-backed group lifecycle fixture for the legacy Node regression scripts.
// Native tabs/groups/events are modelled with stateful Chrome API adapters; persistent logical
// state lives in an injected MemoryLogicalDriver driven by the production BackgroundRuntime.
// Tests drive only public listeners/messages and inspect logical state / native effects.
const assert = require('node:assert/strict');

const clone = value => (value === undefined ? undefined : structuredClone(value));

class GroupLifecycleFixture {
    async prepare(count = 20) {
        const mock = await import('./mock_chrome.js');
        this.mock = mock;
        mock.resetMockListeners();
        this.listeners = mock.listeners;
        // Reset persistent mock storage between fixtures in subprocess runs.
        const localDump = await chrome.storage.local.get(null);
        if (Object.keys(localDump).length > 0) await chrome.storage.local.remove(Object.keys(localDump));
        const sessionDump = await chrome.storage.session.get(null);
        if (Object.keys(sessionDump).length > 0) await chrome.storage.session.remove(Object.keys(sessionDump));

        this.store = mock.createBackgroundStore();
        this.windows = new Map();
        this.tabs = new Map();
        this.groups = new Map();
        this.sessions = new Map();
        this.events = new Set();
        this.hooks = {};
        this.logs = [];
        this.nextId = 100;
        this.nextTab = 10;
        this.nextGroup = 500;
        this.nextWindow = 1;
        this.runtime = null;
        this.installChromeOverrides();

        for (let windowId = 1; windowId <= count; windowId += 1) {
            this.addWindow({ id: windowId, type: 'normal', focused: windowId === 1 });
        }
        for (let windowId = 1; windowId <= count; windowId += 1) {
            const sessionId = await mock.seedCoreRepository(this.store, async repository => {
                const receipt = await repository.createSession({ name: `Session ${windowId}` });
                await receipt.materialized;
                return receipt.value.sessionId;
            });
            this.sessions.set(windowId, sessionId);
        }
        const mapping = {};
        for (const [windowId, sessionId] of this.sessions) mapping[String(windowId)] = sessionId;
        await chrome.storage.local.set({ windowToSession: mapping });
        return this;
    }

    installChromeOverrides() {
        const fixture = this;
        chrome.windows.getAll = async (options = {}) => [...fixture.windows.values()].map(win => ({
            ...clone(win),
            ...(options?.populate ? { tabs: [...fixture.tabs.values()].filter(tab => tab.windowId === win.id).sort((a, b) => a.index - b.index).map(tab => clone(tab)) } : {})
        }));
        chrome.windows.get = async id => {
            const win = fixture.windows.get(id);
            if (!win) throw new Error(`Window ${id} has closed`);
            return clone(win);
        };
        chrome.windows.create = async (data = {}) => {
            const win = fixture.addWindow(data);
            let tabs = [];
            if (data.url) {
                const tab = fixture.addTab(win.id, data.url, { active: true, groupId: -1, index: 0 });
                tabs = [clone(tab)];
                fixture.emit('windows.onCreated', clone(win));
                fixture.emit('tabs.onCreated', clone(tab));
            } else {
                fixture.emit('windows.onCreated', clone(win));
            }
            return { ...clone(win), tabs };
        };
        chrome.windows.update = async (id, changes = {}) => {
            const win = fixture.windows.get(id);
            if (!win) throw new Error(`Window ${id} has closed`);
            Object.assign(win, changes);
            return clone(win);
        };
        chrome.windows.remove = async id => {
            if (fixture.hooks.removeWindow) await fixture.hooks.removeWindow(id);
            if (!fixture.windows.has(id)) throw new Error(`Window ${id} has closed`);
            for (const tab of [...fixture.tabs.values()].filter(tab => tab.windowId === id)) {
                fixture.tabs.delete(tab.id);
                fixture.emit('tabs.onRemoved', tab.id, { windowId: id, isWindowClosing: true });
            }
            fixture.windows.delete(id);
            fixture.emit('windows.onRemoved', id);
        };
        chrome.tabs.query = async (query = {}) => {
            if (fixture.hooks.query) await fixture.hooks.query(query);
            return [...fixture.tabs.values()]
                .filter(tab => {
                    if (query.windowId !== undefined && query.windowId !== null && tab.windowId !== query.windowId) return false;
                    if (query.active !== undefined && Boolean(tab.active) !== Boolean(query.active)) return false;
                    if (query.groupId !== undefined && tab.groupId !== query.groupId) return false;
                    if (query.index !== undefined && tab.index !== query.index) return false;
                    return true;
                })
                .sort((a, b) => a.windowId - b.windowId || a.index - b.index || a.id - b.id)
                .map(tab => clone(tab));
        };
        chrome.tabs.get = async id => {
            if (fixture.hooks.tab) await fixture.hooks.tab(id);
            const tab = fixture.tabs.get(id);
            if (!tab) throw new Error(`No tab with id ${id}`);
            return clone(tab);
        };
        chrome.tabs.create = async data => {
            const tab = fixture.addTab(data.windowId, data.url, data);
            const snapshot = clone(tab);
            fixture.emit('tabs.onCreated', snapshot);
            if (tab.active) fixture.emit('tabs.onActivated', { tabId: tab.id, windowId: tab.windowId });
            return snapshot;
        };
        chrome.tabs.update = async (id, data = {}) => {
            const tab = fixture.tabs.get(id);
            if (!tab) throw new Error(`No tab with id ${id}`);
            const changes = {};
            if (data.active === true) {
                for (const other of fixture.tabs.values()) if (other.windowId === tab.windowId) other.active = other.id === id;
            }
            if (data.active === false) tab.active = false;
            for (const key of ['url', 'title', 'groupId', 'favIconUrl']) {
                if (data[key] !== undefined && tab[key] !== data[key]) {
                    tab[key] = data[key];
                    changes[key] = data[key];
                }
            }
            if (Object.keys(changes).length > 0) fixture.emit('tabs.onUpdated', id, clone(changes), clone(tab));
            if (data.active === true) fixture.emit('tabs.onActivated', { tabId: id, windowId: tab.windowId });
            return clone(tab);
        };
        chrome.tabs.remove = async ids => {
            for (const id of [].concat(ids)) {
                if (fixture.hooks.removeTab) await fixture.hooks.removeTab(id);
                const tab = fixture.tabs.get(id);
                if (!tab) continue;
                fixture.tabs.delete(id);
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
            if (fixture.hooks.move) await fixture.hooks.move(ids, info);
            const selected = [].concat(ids);
            const first = fixture.tabs.get(selected[0]);
            if (!first) return [];
            const windowTabs = [...fixture.tabs.values()].filter(tab => tab.windowId === first.windowId).sort((a, b) => a.index - b.index);
            let targetIndex = info.index === -1 ? windowTabs.length : Math.max(0, info.index ?? windowTabs.length);
            const movedSnapshots = [];
            for (const id of selected) {
                const tab = fixture.tabs.get(id);
                if (!tab) continue;
                const current = windowTabs.findIndex(candidate => candidate.id === id);
                const [moved] = windowTabs.splice(current, 1);
                const insertion = Math.min(targetIndex, windowTabs.length);
                windowTabs.splice(insertion, 0, moved);
                windowTabs.forEach((candidate, index) => { candidate.index = index; });
                fixture.emit('tabs.onMoved', id, { windowId: tab.windowId, fromIndex: current, toIndex: insertion });
                movedSnapshots.push(clone(tab));
                targetIndex += 1;
            }
            return movedSnapshots;
        };
        chrome.tabs.group = async ({ tabIds, groupId } = {}) => {
            if (fixture.hooks.group) await fixture.hooks.group(tabIds, groupId);
            const ids = [].concat(tabIds);
            let nativeGroupId = groupId;
            if (nativeGroupId === undefined) {
                nativeGroupId = fixture.nextGroup++;
                const first = fixture.tabs.get(ids[0]);
                const group = { id: nativeGroupId, windowId: first?.windowId, title: '', color: 'grey' };
                fixture.groups.set(nativeGroupId, group);
                fixture.emit('tabGroups.onCreated', clone(group));
            }
            for (const id of ids) {
                const tab = fixture.tabs.get(id);
                if (!tab) continue;
                const previous = tab.groupId;
                tab.groupId = nativeGroupId;
                if (previous !== nativeGroupId) fixture.emit('tabs.onUpdated', id, { groupId: nativeGroupId }, clone(tab));
            }
            return nativeGroupId;
        };
        chrome.tabs.ungroup = async ids => {
            if (fixture.hooks.ungroup) await fixture.hooks.ungroup(ids);
            for (const id of [].concat(ids)) {
                const tab = fixture.tabs.get(id);
                if (!tab) continue;
                const previous = tab.groupId;
                tab.groupId = -1;
                if (previous !== -1) fixture.emit('tabs.onUpdated', id, { groupId: -1 }, clone(tab));
            }
        };
        chrome.tabGroups.get = async groupId => {
            if (fixture.hooks.groupGet) await fixture.hooks.groupGet(groupId);
            const group = fixture.groups.get(groupId);
            if (!group) throw new Error(`No group with id ${groupId}`);
            return clone(group);
        };
        chrome.tabGroups.update = async (groupId, changes = {}) => {
            if (fixture.hooks.groupUpdate) await fixture.hooks.groupUpdate(groupId, changes);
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

    addGroup(windowId, title = 'Saved group', color = 'blue') {
        const id = this.nextGroup++;
        const group = { id, windowId, title, color };
        this.groups.set(id, group);
        return group;
    }

    addTab(windowId, groupId = -1, updates = {}) {
        const id = updates.id ?? this.nextId++;
        if (typeof id === 'number' && id >= this.nextId) this.nextId = id + 1;
        const siblings = [...this.tabs.values()].filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index);
        const tab = {
            id,
            windowId,
            groupId: groupId ?? -1,
            index: siblings.length,
            active: siblings.length === 0,
            title: updates.title ?? `Tab ${id}`,
            url: updates.url ?? `https://example.test/${id}`,
            ...updates
        };
        for (const sibling of siblings) if (tab.active) sibling.active = false;
        this.tabs.set(id, tab);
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

    async createTab(windowId, groupId = -1, updates = {}) {
        const tab = this.addTab(windowId, groupId, updates);
        await this.emit('tabs.onCreated', clone(tab));
        return tab;
    }

    async close(id, groupFirst = false) {
        const tab = this.tabs.get(id);
        if (!tab) return;
        this.tabs.delete(id);
        const group = this.groups.get(tab.groupId);
        const remainingMembers = [...this.tabs.values()].filter(candidate => candidate.groupId === tab.groupId && candidate.windowId === tab.windowId);
        const removed = group && group.id !== -1 && remainingMembers.length === 0;
        if (removed) this.groups.delete(group.id);
        if (removed && groupFirst) await this.emit('tabGroups.onRemoved', clone(group));
        await this.emit('tabs.onRemoved', id, { windowId: tab.windowId, isWindowClosing: false });
        if (removed && !groupFirst) await this.emit('tabGroups.onRemoved', clone(group));
        const siblings = [...this.tabs.values()].filter(candidate => candidate.windowId === tab.windowId).sort((a, b) => a.index - b.index);
        siblings.forEach((candidate, index) => { candidate.index = index; });
    }

    async drain() {
        for (let round = 0; round < 20; round += 1) {
            await new Promise(resolve => setTimeout(resolve, 10));
            if (this.events.size === 0) return;
            await Promise.allSettled([...this.events]);
        }
    }

    async start() {
        const { BackgroundRuntime } = await import('../src/core/background-runtime.js');
        this.mock.resetMockListeners();
        this.logger = {
            log: (...args) => this.logs.push(['log', ...args]),
            warn: (...args) => this.logs.push(['warn', ...args]),
            error: (...args) => this.logs.push(['error', ...args])
        };
        // Fixture asserts legacy full-session snapshots; default runtime returns bounded metadata only.
        this.runtime = new BackgroundRuntime({ chrome, store: this.store, logger: this.logger, legacyFullStateCompatibility: true });
        this.runtime.attachChromeListeners(chrome);
        await this.runtime.init({ isInstallation: true });
        await this.drain();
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

    async session(windowId) {
        return (await this.send({ type: 'GET_CURRENT_SESSION_STATE', windowId })).session;
    }

    async flatten(sessionId) {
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

    async flattenWindow(windowId) {
        return this.flatten(this.sessions.get(windowId));
    }

    async logical(tab) {
        const session = await this.session(tab.windowId);
        if (!session) return undefined;
        return session.logicalTabs.find(logical => (logical.liveTabIds || []).includes(tab.id));
    }

    bookmarkCallTotal() {
        if (!this.mock) return 0;
        return Object.values(this.mock.getBookmarkCallCounts()).reduce((sum, count) => sum + count, 0);
    }

    static gate() {
        let release;
        const promise = new Promise(resolve => { release = resolve; });
        return { promise, release };
    }

    static async until(condition, message, timeout = 3000) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            const result = await condition();
            if (result) return result;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error(`Timed out: ${message}`);
    }
}

module.exports = { GroupLifecycleFixture };

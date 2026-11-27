const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

// Each case gets a fresh MV3 module/global environment. Chrome APIs are the test boundary: production initialization, import, messages and MRU remain real.
class StartupFixture {
    async prepare({ reload = true, blank = false, pending = false } = {}) {
        this.listeners = (await import('./mock_chrome.js')).listeners;
        this.windows = new Map([[1, { id: 1, type: 'normal', state: 'normal' }]]);
        this.tabs = new Map();
        this.events = new Set();
        this.hooks = {};
        this.nextWindow = 1;
        this.nextTab = 10;
        this.worker = 0;
        let bookmark = 0, logical = 0;
        const create = chrome.bookmarks.create;
        chrome.bookmarks.create = async data => structuredClone(await create({ ...data, id: String(++bookmark) }));
        for (const method of ['get', 'getSubTree', 'getChildren']) {
            const original = chrome.bookmarks[method];
            chrome.bookmarks[method] = async id => structuredClone(await original(id));
        }
        self.crypto.randomUUID = () => `startup-${++logical}`;
        chrome.runtime.getURL = file => `chrome-extension://fixture/${file}`;
        const storage = () => ({
            values: {},
            async get(keys) {
                const names = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || this.values);
                return structuredClone(Object.fromEntries(names.filter(key => key in this.values).map(key => [key, this.values[key]])));
            },
            async set(values) { Object.assign(this.values, structuredClone(values)); }
        });
        chrome.storage.local = storage();
        chrome.storage.session = storage();
        chrome.windows.getAll = async ({ populate } = {}) => [...this.windows.values()].map(win => ({
            ...win, ...(populate ? { tabs: [...this.tabs.values()].filter(tab => tab.windowId === win.id).map(tab => ({ ...tab })) } : {})
        }));
        chrome.windows.get = async id => {
            assert.ok(this.windows.has(id), `Window ${id} has closed`);
            return { ...this.windows.get(id) };
        };
        chrome.windows.create = async data => {
            const win = this.addWindow(data);
            const tab = this.addTab(win.id, data.url || 'chrome://newtab/');
            this.emit('windows.onCreated', { ...win });
            this.emit('tabs.onCreated', { ...tab });
            if (this.hooks.created) await this.hooks.created(win);
            return { ...win, tabs: [{ ...tab }] };
        };
        chrome.windows.update = async (id, data) => Object.assign(this.windows.get(id), data);
        chrome.windows.remove = async id => {
            if (this.hooks.remove) await this.hooks.remove(id);
            for (const tab of [...this.tabs.values()]) if (tab.windowId === id) {
                this.tabs.delete(tab.id);
                this.emit('tabs.onRemoved', tab.id, { windowId: id, isWindowClosing: true });
            }
            this.windows.delete(id);
            this.emit('windows.onRemoved', id);
        };
        chrome.tabs.query = async query => {
            if (this.hooks.query) await this.hooks.query(query);
            return [...this.tabs.values()].filter(tab => Object.entries(query).every(([key, value]) =>
                key === 'url' ? tab.url === value : tab[key] === value)).map(tab => ({ ...tab }));
        };
        chrome.tabs.get = async id => {
            if (!this.tabs.has(id)) throw new Error(`Tab ${id} has closed`);
            return { ...this.tabs.get(id) };
        };
        chrome.tabs.create = async data => {
            const tab = this.addTab(data.windowId, data.url, data);
            this.emit('tabs.onCreated', { ...tab });
            return { ...tab };
        };
        chrome.tabs.remove = async ids => {
            for (const id of [ids].flat()) {
                const tab = this.tabs.get(id);
                if (!tab) continue;
                this.tabs.delete(id);
                this.emit('tabs.onRemoved', id, { windowId: tab.windowId, isWindowClosing: false });
            }
        };
        chrome.tabs.update = async (id, data) => {
            const tab = this.tabs.get(id);
            Object.assign(tab, data);
            this.emit('tabs.onUpdated', id, data, { ...tab });
            return { ...tab };
        };
        this.root = await chrome.bookmarks.create({ title: 'InfiniTabs Sessions' });
        this.folder = await chrome.bookmarks.create({ parentId: this.root.id, title: 'Saved [windowId:1]' });
        for (const url of ['https://example.test/a', 'https://example.test/b', ...(blank ? ['about:blank'] : [])]) {
            await chrome.bookmarks.create({ parentId: this.folder.id, title: url, url });
            this.addTab(1, pending ? '' : url, pending ? { pendingUrl: url } : {});
        }
        this.original = await this.saved();
        this.snapshot = { id: 'last', sessions: [{ sessionId: this.folder.id, windowId: 1 }], isTrivial: false };
        await chrome.storage.local.set({ windowToSession: { 1: this.folder.id }, reloadOnRestart: reload,
            lastKnownWorkspace: this.snapshot, workspaceHistory: [this.snapshot] });
        await this.loadWorker();
        return this;
    }

    addWindow(data = {}) {
        const win = { id: ++this.nextWindow, type: 'normal', state: 'normal', ...data };
        this.windows.set(win.id, win);
        return win;
    }

    addTab(windowId, url, data = {}) {
        const siblings = [...this.tabs.values()].filter(tab => tab.windowId === windowId);
        const tab = { id: ++this.nextTab, windowId, url, title: url || 'Loading', active: !siblings.length,
            index: siblings.length, groupId: -1, ...data };
        this.tabs.set(tab.id, tab);
        return tab;
    }

    emit(name, ...args) {
        const result = Promise.resolve(this.listeners[name]?.(...args));
        this.events.add(result);
        result.finally(() => this.events.delete(result)).catch(() => {});
        return result;
    }

    async drain() {
        while (this.events.size) await Promise.all([...this.events]);
    }

    async loadWorker() { await import(`../src/background.js?startup-test=${++this.worker}`); }
    saved() { return chrome.bookmarks.getChildren(this.folder.id); }
    send(message) { return new Promise(resolve => this.listeners.onMessage(message, {}, resolve)); }
    async session(windowId) { return (await this.send({ type: 'GET_CURRENT_SESSION_STATE', windowId })).session; }

    async restored() {
        await this.drain();
        assert.deepEqual(await this.saved(), this.original, 'Restoration must not add, remove, rename or reorder saved bookmarks');
        assert.equal(this.windows.has(1), false, 'Successful replacement closes the original window');
        const liveWindow = [...this.windows.keys()][0];
        const session = await this.session(liveWindow);
        assert.equal(session.sessionId, this.folder.id);
        assert.ok(session.logicalTabs.every(tab => tab.liveTabIds.length === 0), 'All saved tabs, including legitimate blanks, remain unmounted');
        return { liveWindow, session };
    }
}

const cases = {
    async 'failed original closure rolls back before delayed startup imports resume'() {
        const f = await new StartupFixture().prepare();
        f.hooks.remove = async id => { if (id === 1) throw new Error('Original window refuses closure'); };
        const first = f.emit('tabs.onCreated', { ...f.tabs.values().next().value });
        const failure = await first.then(() => null, error => error);
        await Promise.allSettled([...f.events]);
        assert.deepEqual(await f.saved(), f.original, 'A failed close must not import the same restored native tab again');
        assert.ok(failure, 'An incomplete replacement must be reported, not marked successful');
        assert.deepEqual([...f.windows.keys()], [1], 'Discard only our empty replacement; retain the original native window');
        f.hooks.remove = null;
        await f.listeners.onStartup();
        await f.restored();
    },
    async 'second replacement failure restores original primary bindings'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'update' });
        const before = structuredClone(await f.session(1));
        const second = await chrome.bookmarks.create({ parentId: f.root.id, title: 'Second saved session' });
        await chrome.bookmarks.create({ parentId: second.id, title: 'C', url: 'https://example.test/c' });
        const snapshot = { id: 'two', sessions: [...f.snapshot.sessions, { sessionId: second.id, windowId: 999 }] };
        const create = chrome.windows.create;
        let creates = 0;
        chrome.windows.create = async data => {
            if (++creates === 2) throw new Error('Second replacement creation failed');
            return create(data);
        };
        const response = await f.send({ type: 'RESTORE_WORKSPACE', snapshot });
        await f.drain();
        assert.ok(response.error);
        assert.deepEqual(await f.session(1), before, 'Rollback must restore the original owner and mounted logical identities');
        assert.deepEqual([...f.windows.keys()], [1]);
        assert.deepEqual((await chrome.storage.local.get('windowToSession')).windowToSession, { 1: f.folder.id });
        await f.loadWorker();
        await f.session(1);
        await new Promise(resolve => setTimeout(resolve, 2100));
        const last = (await chrome.storage.local.get('lastKnownWorkspace')).lastKnownWorkspace;
        assert.deepEqual(last.sessions.map(session => [session.sessionId, session.windowId]), [[f.folder.id, 1]],
            'Worker reconstruction/history must not resurrect a failed replacement mapping');
    },
    async 'restored workspace supports MRU context and mounting'() {
        const f = await new StartupFixture().prepare();
        await f.listeners.onStartup();
        const { liveWindow } = await f.restored();
        const context = await f.send({ type: 'MRU_CONTEXT', sourceWindowId: liveWindow });
        assert.equal(context.error, undefined, 'A bound normal workspace bridge is a valid browsing source');
        assert.equal(context.sourceSessionId, f.folder.id);
        const response = await f.send({ type: 'MRU_ACTIVATE', ...context, key: `tab:${f.original[0].id}` });
        await f.drain();
        assert.equal(response.success, true, JSON.stringify(response));
        const session = await f.session(liveWindow);
        assert.equal(session.logicalTabs.filter(tab => tab.liveTabIds.length).length, 1);
        assert.deepEqual(await f.saved(), f.original);
        assert.ok([...f.tabs.values()].every(tab => !tab.url.includes('bridge=workspace')));
    },
    async 'transient startup failure retries unmounted restoration'() {
        const f = await new StartupFixture().prepare();
        const create = chrome.windows.create;
        chrome.windows.create = async () => { throw new Error('Transient startup failure'); };
        await assert.rejects(f.listeners.onStartup(), /Transient startup failure/);
        chrome.windows.create = create;
        await f.send({ type: 'GET_CURRENT_SESSION_STATE', windowId: 1 });
        await f.restored();
        assert.equal((await chrome.bookmarks.getChildren(f.root.id)).length, 1,
            'The retry request for a now-closed old window must not create an orphan session');
    },
    async 'typing a URL into the workspace bridge creates one logical tab'() {
        const f = await new StartupFixture().prepare();
        await f.listeners.onStartup();
        const { liveWindow } = await f.restored();
        const bridge = [...f.tabs.values()].find(tab => tab.windowId === liveWindow);
        await chrome.tabs.update(bridge.id, { url: 'https://example.test/typed', title: 'Typed navigation' });
        await f.drain();
        const session = await f.session(liveWindow);
        const adopted = session.logicalTabs.filter(tab => tab.liveTabIds.includes(bridge.id));
        assert.equal(adopted.length, 1, 'Navigating the internal placeholder must not leave a real user page untracked');
        assert.equal(adopted[0].url, 'https://example.test/typed');
        assert.equal((await f.saved()).length, 3);
    },
    async 'partial original closure keeps replacements for already closed owners'() {
        const f = await new StartupFixture().prepare({ reload: false });
        const secondWindow = f.addWindow();
        const second = await chrome.bookmarks.create({ parentId: f.root.id, title: `Second [windowId:${secondWindow.id}]` });
        await chrome.bookmarks.create({ parentId: second.id, title: 'C', url: 'https://example.test/c' });
        const native = f.addTab(secondWindow.id, 'https://example.test/c');
        await chrome.storage.local.set({ windowToSession: { 1: f.folder.id, [secondWindow.id]: second.id } });
        await f.listeners.onInstalled({ reason: 'update' });
        const beforeSecond = structuredClone(await f.session(secondWindow.id));
        const snapshot = { id: 'two', sessions: [...f.snapshot.sessions, { sessionId: second.id, windowId: secondWindow.id }] };
        f.hooks.remove = async id => { if (id === secondWindow.id) throw new Error('Second original refuses closure'); };
        const result = await f.send({ type: 'RESTORE_WORKSPACE', snapshot });
        await f.drain();
        assert.ok(result.error);
        assert.equal(f.windows.has(1), false);
        assert.deepEqual(await f.session(secondWindow.id), beforeSecond);
        assert.equal(f.tabs.has(native.id), true);
        const mapping = (await chrome.storage.local.get('windowToSession')).windowToSession;
        assert.equal(f.windows.size, 2, 'Retain the first replacement and the second original, with no redundant bridge');
        assert.deepEqual(Object.values(mapping).sort(), [f.folder.id, second.id].sort());
        for (const [windowId, sessionId] of Object.entries(mapping)) {
            assert.equal((await f.session(Number(windowId))).sessionId, sessionId);
        }
    },
    async 'multiple windows preserve groups and an empty saved session'() {
        const f = await new StartupFixture().prepare();
        const group = await chrome.bookmarks.create({ parentId: f.folder.id, title: 'Saved research [blue]' });
        await chrome.bookmarks.create({ parentId: group.id, title: 'Same URL in a group', url: 'https://example.test/a' });
        f.original = await f.saved();
        const originalEmpty = f.addWindow();
        f.addTab(originalEmpty.id, 'about:blank');
        const empty = await chrome.bookmarks.create({ parentId: f.root.id, title: `Empty [windowId:${originalEmpty.id}]` });
        f.snapshot.sessions.push({ sessionId: empty.id, windowId: originalEmpty.id });
        await chrome.storage.local.set({ lastKnownWorkspace: f.snapshot, workspaceHistory: [f.snapshot],
            windowToSession: { 1: f.folder.id, [originalEmpty.id]: empty.id } });
        await f.listeners.onStartup();
        await f.restored();
        assert.equal(f.windows.size, 2);
        assert.equal(f.windows.has(originalEmpty.id), false);
        const sessions = await Promise.all([...f.windows.keys()].map(id => f.session(id)));
        assert.deepEqual(sessions.find(session => session.sessionId === empty.id).logicalTabs, []);
        assert.equal(sessions.find(session => session.sessionId === f.folder.id).groups[group.id].title, 'Saved research [blue]');
    },
    async 'repeated browser lifetimes never grow saved sessions'() {
        const f = await new StartupFixture().prepare();
        for (let restart = 0; restart < 3; restart++) {
            if (restart) {
                chrome.storage.session.values = {}; // A browser lifetime boundary, not a worker suspension.
                await f.loadWorker();
            }
            await f.listeners.onStartup();
            await f.restored();
            assert.equal(f.windows.size, 1);
        }
        assert.equal(f.nextWindow, 4);
    },
    async 'startup excludes its own placeholder'() {
        const f = await new StartupFixture().prepare();
        await f.listeners.onStartup();
        await f.restored();
    },
    async 'tab event before startup restores only once'() {
        const f = await new StartupFixture().prepare();
        const first = f.emit('tabs.onCreated', { ...f.tabs.values().next().value });
        await first;
        await f.listeners.onStartup();
        await f.restored();
        assert.equal(f.nextWindow, 2, 'Late runtime startup must not restore the workspace a second time');
    },
    async 'late original tab events cannot duplicate saved URLs'() {
        const f = await new StartupFixture().prepare();
        f.hooks.remove = async id => {
            if (id === 1) for (const tab of f.tabs.values()) if (tab.windowId === 1) f.emit('tabs.onCreated', { ...tab });
        };
        await f.listeners.onStartup();
        await f.restored();
    },
    async 'saved blanks and repeated URLs retain their identities'() {
        const f = await new StartupFixture().prepare({ blank: true });
        await chrome.bookmarks.create({ parentId: f.folder.id, title: 'Intentional second A', url: 'https://example.test/a' });
        f.original = await f.saved();
        await f.listeners.onStartup();
        await f.restored();
    },
    async 'pending URLs reconcile without extra blank bookmarks'() {
        const f = await new StartupFixture().prepare({ reload: false, pending: true });
        await f.listeners.onStartup();
        await f.drain();
        assert.deepEqual(await f.saved(), f.original, 'Use the pending navigation URL instead of inventing blank saved tabs');
        const session = await f.session(1);
        assert.ok(session.logicalTabs.every(tab => tab.liveTabIds.length === 1));
    },
    async 'worker wake retains restored binding and new live tabs'() {
        const f = await new StartupFixture().prepare();
        await f.listeners.onStartup();
        const { liveWindow } = await f.restored();
        await f.loadWorker();
        const session = await f.session(liveWindow);
        assert.equal(session.sessionId, f.folder.id, 'A bridge-only window must retain its session across worker suspension');
        const tab = await chrome.tabs.create({ windowId: liveWindow, url: 'https://example.test/new' });
        await f.drain();
        const after = await f.session(liveWindow);
        assert.equal(after.logicalTabs.filter(logical => logical.liveTabIds.includes(tab.id)).length, 1);
        assert.ok([...f.tabs.values()].every(native => !native.url.includes('bridge=workspace')), 'A real tab replaces the workspace bridge');
        await f.loadWorker();
        const awake = await f.session(liveWindow);
        assert.equal(awake.logicalTabs.filter(logical => logical.liveTabIds.includes(tab.id)).length, 1);
        assert.equal(f.nextWindow, 2, 'Worker restart must not trigger browser-startup restoration');
    },
    async 'installation is not browser-startup restoration'() {
        const f = await new StartupFixture().prepare();
        await f.listeners.onInstalled({ reason: 'update' });
        await f.drain();
        assert.equal(f.windows.has(1), true);
        assert.deepEqual(await f.saved(), f.original);
    },
    async 'late binding and tab creation share one import'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const win = f.addWindow();
        const native = f.addTab(win.id, 'https://example.test/new');
        f.hooks.query = async query => {
            if (query.windowId !== win.id || query.active !== undefined) return;
            f.hooks.query = null;
            f.emit('tabs.onCreated', { ...native });
        };
        await f.session(win.id);
        await f.drain();
        const session = await f.session(win.id);
        assert.equal(session.logicalTabs.length, 1, 'Initial reconciliation and onCreated must not save the same native tab twice');
        assert.deepEqual(session.logicalTabs[0].liveTabIds, [native.id]);
    },
    async 'unrelated user window is captured during restoration'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        let user;
        f.hooks.created = async () => {
            f.hooks.created = null;
            user = await chrome.windows.create({ url: 'https://example.test/user' });
        };
        await f.send({ type: 'RESTORE_WORKSPACE', snapshot: f.snapshot });
        await f.drain();
        const session = await f.session(user.id);
        assert.equal(session.logicalTabs.length, 1);
        assert.equal(session.logicalTabs[0].url, 'https://example.test/user');
    },
    async 'missing session never closes original windows'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const snapshot = { id: 'missing', sessions: [{ sessionId: 'missing', windowId: 1 }] };
        const response = await f.send({ type: 'RESTORE_WORKSPACE', snapshot });
        await f.drain();
        assert.ok(response.error, 'Restoration must report an unavailable saved session');
        assert.equal(f.windows.has(1), true, 'Failure must retain original tabs/windows');
        assert.deepEqual((await chrome.storage.local.get('lastKnownWorkspace')).lastKnownWorkspace, f.snapshot);
    },
    async 'clean shutdown retains the auto-reload workspace'() {
        const f = await new StartupFixture().prepare();
        await f.listeners.onInstalled({ reason: 'update' });
        await chrome.windows.remove(1);
        await f.drain();
        assert.deepEqual((await chrome.storage.local.get('lastKnownWorkspace')).lastKnownWorkspace, f.snapshot);
    },
    async 'clean shutdown without auto-reload still clears crash status'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'update' });
        await chrome.windows.remove(1);
        await f.drain();
        assert.equal((await chrome.storage.local.get('lastKnownWorkspace')).lastKnownWorkspace, null);
    },
    async 'new empty session requires fresh confirmation and saves the latest pages before unloading'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const original = await f.session(1);
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: original.sessionId };
        const initialIds = [...f.tabs.keys()];
        const prompt = await f.send(request);
        assert.deepEqual(prompt?.confirmationRequired, initialIds);
        assert.deepEqual([...f.tabs.keys()], initialIds, 'A request for confirmation must not unload anything');
        assert.deepEqual((await f.send({ type: 'GET_SESSION_LIST' })).sessions.map(session => session.sessionId), [original.sessionId]);

        const other = await chrome.windows.create({ url: 'https://example.test/other-window' });
        await f.drain();
        const late = f.addTab(1, 'https://example.test/a'); // Simulate a native tab whose import event has not arrived.
        const reprompt = await f.send({ ...request, confirmedTabIds: initialIds });
        assert.deepEqual(reprompt.confirmationRequired, [...initialIds, late.id]);
        assert.equal((await f.session(1)).sessionId, original.sessionId);

        const latest = 'https://example.test/navigated';
        await chrome.tabs.update(initialIds[1], { url: latest, title: 'Latest page' });
        const remove = chrome.tabs.remove;
        chrome.tabs.remove = async ids => {
            if ([ids].flat().includes(initialIds[1])) {
                const saved = await f.saved();
                assert.equal(saved.find(bookmark => bookmark.url === latest)?.title, 'Latest page',
                    'Debounced metadata must be durable before the browser is asked to unload');
                assert.equal(saved.filter(bookmark => bookmark.url === 'https://example.test/a').length, 2,
                    'An unimported same-URL native tab must be saved as a separate logical tab');
            }
            return remove(ids);
        };
        const created = await f.send({ ...request, confirmedTabIds: reprompt.confirmationRequired });
        assert.equal(created.success, true, created.error);
        await f.drain();
        const fresh = await f.session(1);
        assert.notEqual(fresh.sessionId, original.sessionId);
        assert.deepEqual(fresh.logicalTabs, []);
        assert.deepEqual(await chrome.bookmarks.getChildren(fresh.sessionId), []);
        assert.equal((await chrome.tabs.query({ windowId: 1 })).length, 1);
        assert.equal((await chrome.tabs.query({ windowId: other.id }))[0].url, 'https://example.test/other-window');
        assert.equal((await f.saved()).find(bookmark => bookmark.url === latest).id, f.original[1].id);
    },
    async 'new empty session switches a single tab without prompting and leaves failed saves open'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const [keep, remove] = [...f.tabs.keys()];
        await chrome.tabs.remove(remove);
        await f.drain();
        const old = await f.session(1);
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: old.sessionId };
        await chrome.tabs.update(keep, { url: 'https://example.test/failed-save' });
        const update = chrome.bookmarks.update;
        chrome.bookmarks.update = async (id, data) => {
            if (id === f.original[0].id) throw new Error('Injected bookmark write failure');
            return update(id, data);
        };
        const failed = await f.send(request);
        assert.ok(failed?.error, 'An unsuccessful bookmark write must abort the switch');
        assert.deepEqual((await chrome.tabs.query({ windowId: 1 })).map(tab => tab.id), [keep]);
        assert.equal((await f.session(1)).sessionId, old.sessionId);
        assert.equal((await f.send({ type: 'GET_SESSION_LIST' })).sessions.length, 1);

        chrome.bookmarks.update = update;
        const success = await f.send(request);
        assert.equal(success.success, true, success.error);
        assert.equal((await f.session(1)).logicalTabs.length, 0);
        assert.equal((await f.saved())[0].url, 'https://example.test/failed-save');
        assert.ok((await f.send(request)).error, 'A stale sidebar must not switch the window again');
    },
    async 'new empty session does not unload navigation that the save pass has not observed'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        const [first] = confirmationRequired;
        const create = chrome.tabs.create;
        chrome.tabs.create = async data => {
            const result = await create(data);
            // Chromium can publish a newer native URL in the inventory before the corresponding onUpdated callback arrives.
            f.tabs.get(first).url = 'https://example.test/during-switch';
            return result;
        };
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.ok(result.error, 'A stale last-saved URL cannot authorize unloading its replacement page');
        assert.deepEqual((await chrome.tabs.query({ windowId: 1 })).map(tab => tab.id), confirmationRequired);
        assert.equal((await f.session(1)).sessionId, request.sourceSessionId);
        assert.equal((await f.send({ type: 'GET_SESSION_LIST' })).sessions.length, 1);
    },
    async 'new empty session checks the canonical bookmark instead of trusting a cached acknowledgement'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        await chrome.bookmarks.remove(f.original[0].id);
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.ok(result.error, 'Deleting a bookmark elsewhere must not allow unloading an unsaved tab');
        assert.deepEqual((await chrome.tabs.query({ windowId: 1 })).map(tab => tab.id), confirmationRequired);
    },
    async 'new empty session does not authorize an unconfirmed replacement for both prior tabs'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        const replacement = await chrome.tabs.create({ windowId: 1, url: 'https://example.test/replacement' });
        await chrome.tabs.remove(confirmationRequired);
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.deepEqual(result.confirmationRequired, [replacement.id]);
        assert.equal((await f.session(1)).sessionId, f.folder.id);
        assert.deepEqual((await chrome.tabs.query({ windowId: 1 })).map(tab => tab.id), [replacement.id]);
    },
    async 'new empty session waits for an older bookmark write before unloading the reverted URL'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        const [first] = confirmationRequired;
        const update = chrome.bookmarks.update;
        const originalUrl = f.original[0].url;
        const olderUrl = 'https://example.test/older-write';
        let release, started;
        const inFlight = new Promise(resolve => { started = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        chrome.bookmarks.update = async (id, changes) => {
            if (changes.url === olderUrl) { started(); await gate; }
            return update(id, changes);
        };
        await chrome.tabs.update(first, { url: olderUrl });
        await inFlight;
        await chrome.tabs.update(first, { url: originalUrl });
        const remove = chrome.tabs.remove;
        chrome.tabs.remove = async ids => {
            if ([ids].flat().includes(first)) assert.equal((await f.saved())[0].url, originalUrl);
            return remove(ids);
        };
        const switched = f.send({ ...request, confirmedTabIds: confirmationRequired });
        // A bridge is created only after saving; the old implementation reaches it while the conflicting write is still blocked.
        const premature = await Promise.race([switched.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 50))]);
        release();
        assert.equal((await switched).success, true);
        assert.equal(premature, false, 'The switch cannot finish while the older write can still overwrite the current page');
        assert.equal((await f.saved())[0].url, originalUrl);
    },
    async 'new empty session keeps tabs open if the destination binding cannot be persisted'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        const persist = chrome.storage.local.set.bind(chrome.storage.local);
        chrome.storage.local.set = async values => {
            if (values.windowToSession?.[1] !== undefined && values.windowToSession[1] !== f.folder.id) {
                throw new Error('Injected destination persistence failure');
            }
            return persist(values);
        };
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.ok(result.error);
        assert.deepEqual((await chrome.tabs.query({ windowId: 1 })).map(tab => tab.id), confirmationRequired);
        assert.equal((await f.session(1)).sessionId, f.folder.id);
        assert.deepEqual((await chrome.storage.local.get('windowToSession')).windowToSession, { 1: f.folder.id });
    },
    async 'new empty session does not unload group membership still being saved'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        for (const id of confirmationRequired) f.tabs.get(id).groupId = 17;
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.ok(result.error);
        assert.deepEqual((await chrome.tabs.query({ windowId: 1 })).map(tab => tab.id), confirmationRequired);
    },
    async 'new empty session never imports a late native tab into the previous session'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        const remove = chrome.tabs.remove;
        const lateUrl = 'https://example.test/late';
        chrome.tabs.remove = async ids => {
            if ([ids].flat().includes(confirmationRequired[0])) {
                await chrome.tabs.create({ windowId: 1, url: lateUrl });
                // Drain the native creation callback's microtasks, without blocking the switch on a correct handoff barrier.
                await new Promise(resolve => setImmediate(resolve));
            }
            return remove(ids);
        };
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.equal(result.success, true, result.error);
        await f.drain();
        assert.deepEqual((await f.saved()).map(node => node.url), f.original.map(node => node.url));
        assert.deepEqual((await f.session(1)).logicalTabs.map(tab => tab.url), [lateUrl]);
    },
    async 'new empty session persistence survives an unrelated window binding mid-switch'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        const remove = chrome.tabs.remove;
        let other;
        chrome.tabs.remove = async ids => {
            if ([ids].flat().includes(confirmationRequired[0])) {
                other = f.addWindow();
                f.addTab(other.id, 'https://example.test/other-window');
                await f.session(other.id); // Persist an independent mapping before the new session finishes unloading.
            }
            return remove(ids);
        };
        const result = await f.send({ ...request, confirmedTabIds: confirmationRequired });
        assert.equal(result.success, true, result.error);
        const mappings = (await chrome.storage.local.get('windowToSession')).windowToSession;
        assert.equal(mappings[1], (await f.session(1)).sessionId);
        assert.equal(mappings[other.id], (await f.session(other.id)).sessionId);
    },
    async 'new empty session does not publish delayed metadata from the previous session'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const updates = [];
        chrome.runtime.sendMessage = async message => {
            if (message.type === 'STATE_UPDATED') updates.push(message.session.sessionId);
        };
        const request = { type: 'CREATE_EMPTY_SESSION', windowId: 1, sourceSessionId: f.folder.id };
        const { confirmationRequired } = await f.send(request);
        await chrome.tabs.update(confirmationRequired[0], { title: 'Renamed in Chrome' });
        assert.equal((await f.send({ ...request, confirmedTabIds: confirmationRequired })).success, true);
        const destination = (await f.session(1)).sessionId;
        await new Promise(resolve => setTimeout(resolve, 225)); // Cross the production 200 ms sidebar debounce.
        assert.equal(updates.at(-1), destination);
    },
    async 'failed binding cannot publish an intermediate workspace later'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'update' });
        const get = chrome.bookmarks.getSubTree;
        chrome.bookmarks.getSubTree = async id => {
            if (id === f.folder.id) throw new Error('Injected bookmark read failure');
            return get(id);
        };
        const response = await f.send({ type: 'RESTORE_WORKSPACE', snapshot: f.snapshot });
        assert.ok(response.error);
        await f.drain();
        await new Promise(resolve => setTimeout(resolve, 1200));
        assert.equal(f.windows.has(1), true);
        assert.deepEqual((await chrome.storage.local.get('lastKnownWorkspace')).lastKnownWorkspace, f.snapshot,
            'A failed restore must cancel pre-existing and intermediate history publication');
    },
    async 'failed import does not release another native import early'() {
        const f = await new StartupFixture().prepare({ reload: false });
        await f.listeners.onInstalled({ reason: 'install' });
        const win = f.addWindow();
        const first = f.addTab(win.id, 'https://example.test/first');
        const second = f.addTab(win.id, 'https://example.test/second');
        let releaseFirst, releaseSecond, enteredFirst = false, enteredSecond = false, firstEvent;
        const firstGate = new Promise(resolve => { releaseFirst = resolve; });
        const secondGate = new Promise(resolve => { releaseSecond = resolve; });
        const create = chrome.bookmarks.create;
        chrome.bookmarks.create = async data => {
            if (data.url === first.url && !enteredFirst) {
                enteredFirst = true;
                await firstGate;
                throw new Error('Injected first-tab import failure');
            }
            if (data.url === second.url && !enteredSecond) {
                enteredSecond = true;
                await secondGate;
            }
            return create(data);
        };
        f.hooks.query = async query => {
            if (query.windowId !== win.id || query.active !== undefined) return;
            f.hooks.query = null;
            firstEvent = f.emit('tabs.onCreated', { ...first });
            f.emit('tabs.onCreated', { ...second });
        };
        const binding = f.session(win.id);
        while (!enteredFirst || !enteredSecond) await new Promise(resolve => setImmediate(resolve));
        releaseFirst();
        await firstEvent.catch(() => {});
        // Drain the first failure's microtasks while the second import is still deliberately held. A batch must wait for ALL owned IDs, not fail-fast.
        await new Promise(resolve => setImmediate(resolve));
        releaseSecond();
        await binding;
        await f.drain();
        const session = await f.session(win.id);
        assert.equal(session.logicalTabs.length, 2, 'One failed dependency must not let reconciliation race a still-pending writer');
        assert.equal(session.logicalTabs.filter(tab => tab.liveTabIds.includes(second.id)).length, 1);
    }
};

if (process.argv[2]) {
    const timer = setTimeout(() => { console.error('Startup regression deadlocked'); process.exit(1); }, 8000);
    cases[process.argv[2]]().then(() => { clearTimeout(timer); process.exit(0); }, error => {
        console.error(error); process.exit(1);
    });
} else {
    for (const name of Object.keys(cases)) test(name, () => {
        const result = spawnSync(process.execPath, [__filename, name], { encoding: 'utf8', timeout: 12000 });
        assert.equal(result.status, 0, `${name}\n${result.stdout}\n${result.stderr}`);
    });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { MruChromeAdapter } from '../../src/mru/chrome-adapter.js';
import { BrowserFixture } from './browser-fixture.mjs';

async function fixture() {
    const browser = await BrowserFixture.create();
    const adapter = new MruChromeAdapter(browser.options()); await adapter.ready();
    return { browser, adapter };
}

async function snapshot(adapter, { sourceSessionId = 'session-s', title = 'Recovered A', url = 'https://a.test', logicalId = null } = {}) {
    await adapter.recoveryStore.configure(true);
    return adapter.recoveryStore.capture({ title, url, sourceSessionId, lastViewedAt: 1, logicalId });
}

test('public recovery settings opt in explicitly and do not recover earlier deletions', async () => {
    const { adapter } = await fixture();
    assert.equal((await adapter.handleMessage({ type: 'MRU_RECOVERY_STATUS' })).enabled, false);
    await assert.rejects(adapter.handleMessage({ type: 'MRU_RECOVERY_CONFIGURE', enabled: 'yes' }), /explicit/i);
    await adapter.recoveryStore.capture({ title: 'Before opt-in', url: 'https://old.test', lastViewedAt: 1 });
    await adapter.handleMessage({ type: 'MRU_RECOVERY_CONFIGURE', enabled: true });
    assert.deepEqual(await adapter.recoveryStore.list(), []);
    assert.equal((await adapter.handleMessage({ type: 'MRU_RECOVERY_STATUS' })).enabled, true);
});

test('recovery appends a fresh root logical tab at the source session end without merging another same-URL logical tab', async () => {
    const { browser, adapter } = await fixture();
    const record = await snapshot(adapter, { sourceSessionId: 'session-other', title: 'Recovered A', url: 'https://a.test' });
    const beforeOther = structuredClone(await browser.nodesInContainer('session-other'));
    const beforeSource = structuredClone(await browser.nodesInContainer('session-s'));
    const result = await adapter.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${record.recoveryId}` });
    assert.equal(result.success, true);
    const children = await browser.nodesInContainer('session-other');
    assert.deepEqual(children.slice(0, -1), beforeOther);
    const restored = children.at(-1);
    assert.equal(restored.containerId, 'session-other');
    assert.equal(restored.sessionId, 'session-other');
    assert.equal(restored.title, 'Recovered A');
    assert.equal(restored.url, 'https://a.test');
    assert.notEqual(restored.logicalId, 'logical-a', 'restored tab must get a fresh logical identity');
    assert.deepEqual(await browser.nodesInContainer('session-s'), beforeSource, 'restoring a deleted cross-session tab leaves the source session layout unchanged');
    assert.equal([...browser.tabs.values()].filter(tab => tab.url === 'https://a.test').length, 2);
    const mounted = [...browser.tabs.values()].find(tab => tab.url === 'https://a.test' && tab.windowId === 2);
    assert.ok(mounted, 'restored logical tab is mounted in the bound destination window');
    assert.equal(browser.windows.get(2).focused, true);
    assert.deepEqual(await adapter.recoveryStore.list(), []);
});

test('recovery whose original source session disappeared restores into the bound current session with a warning', async () => {
    const { browser, adapter } = await fixture();
    const warnings = [];
    const original = adapter.logger;
    adapter.logger = { ...original, warn: (...args) => warnings.push(args.join(' ')) };
    const record = await snapshot(adapter, { sourceSessionId: 'session-missing', title: 'Orphan', url: 'https://orphan.test' });
    const before = structuredClone(await browser.nodesInContainer('session-s'));
    const result = await adapter.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${record.recoveryId}` });
    assert.equal(result.success, true);
    const children = await browser.nodesInContainer('session-s');
    assert.deepEqual(children.slice(0, before.length), before);
    assert.equal(children.at(-1).containerId, 'session-s');
    assert.equal(children.at(-1).title, 'Orphan');
    assert.ok(warnings.some(message => /session-missing.*no longer exists/i.test(message)), warnings.join('\n'));
    assert.equal([...browser.tabs.values()].filter(tab => tab.url === 'https://orphan.test').length, 1);
});

test('a failed mount leaves a resumable identity; repeated/concurrent retry never duplicates it', async () => {
    const { browser, adapter } = await fixture();
    const record = await snapshot(adapter);
    const mount = adapter.focusOrMount;
    adapter.focusOrMount = async () => { throw new Error('temporary mount failure'); };
    const request = { sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${record.recoveryId}` };
    await assert.rejects(adapter.activate(request), /temporary mount failure/);
    const [pending] = await adapter.recoveryStore.list();
    const created = (await browser.nodesInContainer('session-s')).filter(node => node.title === 'Recovered A');
    assert.equal(created.length, 1);
    assert.equal(pending.restoredLogicalId, created[0].logicalId);
    adapter.focusOrMount = mount;
    await Promise.all([adapter.activate(request), adapter.activate(request)]);
    assert.equal((await browser.nodesInContainer('session-s')).filter(node => node.title === 'Recovered A').length, 1);
    assert.equal([...browser.tabs.values()].filter(tab => tab.url === 'https://a.test').length, 2);
    assert.deepEqual(await adapter.recoveryStore.list(), []);
});

test('disabled recovery clears existing snapshots and rejects replay', async () => {
    const { browser, adapter } = await fixture();
    const record = await snapshot(adapter);
    await adapter.handleMessage({ type: 'MRU_RECOVERY_CONFIGURE', enabled: false });
    await assert.rejects(adapter.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${record.recoveryId}` }), /recovery|available/i);
    assert.equal(JSON.stringify(browser.chrome.storage.local.values).includes('Recovered A'), false);
});

test('a session change during asynchronous selection cannot create a restored logical tab', async () => {
    const { browser, adapter } = await fixture();
    const record = await snapshot(adapter);
    const getSession = browser.repository.getSession.bind(browser.repository);
    let changed = false;
    browser.repository.getSession = async sessionId => {
        const result = await getSession(sessionId);
        if (!changed && sessionId === 'session-s') { changed = true; browser.windowToSession[1] = 'session-other'; }
        return result;
    };
    try {
        await assert.rejects(adapter.activate({ sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${record.recoveryId}` }), /session/i);
    } finally {
        browser.repository.getSession = getSession;
    }
    assert.equal((await browser.nodesInContainer('session-s')).length, 2);
    assert.equal((await adapter.recoveryStore.list()).length, 1);
});

test('explicit deletion captures viewed recovery metadata before removing the logical node', async () => {
    const { browser, adapter } = await fixture();
    await adapter.handleMessage({ type: 'MRU_RECOVERY_CONFIGURE', enabled: true });
    await adapter.observeCurrent(1);
    assert.deepEqual(adapter.recencyStore.entries().map(entry => entry.logicalId), ['logical-a']);
    await adapter.handleMessage({ type: 'MRU_DELETE', sourceWindowId: 1, sourceSessionId: 'session-s', key: 'tab:logical-a' });
    assert.equal(await browser.repository.getNode('logical-a'), null);
    const entries = await adapter.recoveryStore.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].url, 'https://a.test');
    assert.equal(entries[0].sourceSessionId, 'session-s');
    assert.equal(entries[0].logicalId, 'logical-a');
    assert.deepEqual(adapter.recencyStore.entries(), [], 'deleted logical tab visit is forgotten');
});

test('cold-worker deletion still recovers viewed metadata carried by the logical snapshot', async () => {
    const { browser, adapter } = await fixture();
    await adapter.recoveryStore.configure(true); await adapter.observeCurrent(1);
    const cold = new MruChromeAdapter(browser.options());
    await cold.captureLogicalDeletion([{ logicalId: 'logical-a', title: 'A', url: 'https://a.test', sessionId: 'session-s' }]);
    await browser.deleteNodes(['logical-a']);
    await cold.refreshCatalog();
    const entries = await cold.recoveryStore.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].url, 'https://a.test');
    assert.equal(entries[0].sourceSessionId, 'session-s');
    assert.equal(entries[0].logicalId, 'logical-a');
    assert.ok(entries[0].lastViewedAt > 0);
    assert.deepEqual(cold.recencyStore.entries(), []);
});

test('explicit deletion capture enriches partial snapshots from the repository session scope', async () => {
    const { browser, adapter } = await fixture();
    await adapter.recoveryStore.configure(true);
    await adapter.captureLogicalDeletion([{ logicalId: 'logical-a' }]);
    const entries = await adapter.recoveryStore.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].title, 'A');
    assert.equal(entries[0].url, 'https://a.test');
    assert.equal(entries[0].sourceSessionId, 'session-s');
});

test('enabling recovery cannot authorize a deletion already waiting in its handler', async () => {
    const { browser, adapter } = await fixture();
    await adapter.observeCurrent(1);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const originalReady = adapter.recencyStore.ready.bind(adapter.recencyStore);
    let first = true;
    adapter.recencyStore.ready = () => { if (first) { first = false; return gate.then(originalReady); } return originalReady(); };
    const deletion = adapter.captureLogicalDeletion([{ logicalId: 'logical-a', title: 'A', url: 'https://a.test', sessionId: 'session-s' }]);
    await adapter.recoveryStore.configure(true);
    release(); await deletion;
    assert.deepEqual(await adapter.recoveryStore.list(), []);
    assert.equal(JSON.stringify(browser.chrome.storage.local.values).includes('https://a.test'), false);
});

test('opt-out and later opt-in invalidate a previously pending deletion consent', async () => {
    const { browser, adapter } = await fixture();
    await adapter.recoveryStore.configure(true); await adapter.observeCurrent(1);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const originalReady = adapter.recencyStore.ready.bind(adapter.recencyStore);
    let first = true;
    adapter.recencyStore.ready = () => { if (first) { first = false; return gate.then(originalReady); } return originalReady(); };
    const deletion = adapter.captureLogicalDeletion([{ logicalId: 'logical-a', title: 'A', url: 'https://a.test', sessionId: 'session-s' }]);
    await adapter.recoveryStore.configure(false); await adapter.recoveryStore.configure(true);
    release(); await deletion;
    assert.deepEqual(await adapter.recoveryStore.list(), []);
    assert.equal(JSON.stringify(browser.chrome.storage.local.values).includes('https://a.test'), false);
});

test('a lost post-create journal cannot produce another logical tab after worker restart', async () => {
    const { browser, adapter } = await fixture();
    const record = await snapshot(adapter);
    const set = browser.chrome.storage.local.set.bind(browser.chrome.storage.local);
    browser.chrome.storage.local.set = async values => {
        if (Object.values(values).some(value => value?.restoredLogicalId)) throw new Error('journal unavailable');
        return set(values);
    };
    const request = { sourceWindowId: 1, sourceSessionId: 'session-s', key: `deleted:${record.recoveryId}` };
    await assert.rejects(adapter.activate(request), /created.*status|uncertain/i);
    browser.chrome.storage.local.set = set;
    const cold = new MruChromeAdapter(browser.options()); await cold.ready();
    await assert.rejects(cold.activate(request), /uncertain|inspect/i);
    assert.equal((await browser.nodesInContainer('session-s')).filter(node => node.title === 'Recovered A').length, 1);
});

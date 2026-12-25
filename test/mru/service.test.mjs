import test from 'node:test';
import assert from 'node:assert/strict';
import { RecencyStore, RecoveryStore } from '../../src/mru/store.js';
import { MemoryStorage } from './storage-fixture.mjs';
import { MruService } from '../../src/mru/service.js';

async function fixture() {
    assert.equal(typeof MruService, 'function', 'service must be implemented');
    const storage = new MemoryStorage();
    const recencyStore = new RecencyStore({ storage, clock: () => 20 });
    const recoveryStore = new RecoveryStore({ storage });
    const service = new MruService({ recencyStore, recoveryStore });
    service.setCatalog([
        { logicalId: 'a', sessionId: 's', title: 'Alpha', url: 'https://same.test', liveTabIds: [1] },
        { logicalId: 'b', sessionId: 's', title: 'Beta', url: 'https://same.test', liveTabIds: [] },
        { logicalId: 'c', sessionId: 'other', title: 'Gamma', url: 'https://other.test', liveTabIds: [3] }
    ]);
    for (const logicalId of ['a', 'b', 'c']) await service.observeView({ logicalId, isFocused: true });
    return { service, recencyStore, recoveryStore };
}

test('scope/live/current filters preserve distinct logical IDs even for duplicate URLs', async () => {
    const { service } = await fixture();
    const ids = async options => (await service.query({ sourceSessionId: 's', ...options })).items.map(x => x.logicalId);
    assert.deepEqual(await ids({}), ['b', 'a']);
    assert.deepEqual(await ids({ liveOnly: true }), ['a']);
    assert.deepEqual(await ids({ allSessions: true }), ['c', 'b', 'a']);
    assert.deepEqual(await ids({ excludeLogicalId: 'b' }), ['a']);
});

test('background/private views and returning from the switcher do not promote a tab', async () => {
    const { service, recencyStore } = await fixture();
    await service.observeView({ logicalId: 'a', isFocused: false });
    await service.observeView({ logicalId: 'b', isFocused: true, isIncognito: true });
    const before = recencyStore.entries();
    await service.observeView({ logicalId: 'c', isFocused: true });
    assert.deepEqual(recencyStore.entries(), before);
    await service.observeView({ logicalId: 'a', isFocused: true });
    assert.deepEqual(recencyStore.entries().map(x => x.logicalId), ['a', 'c', 'b']);
});

test('catalog ownership changes, relevance and paging use current canonical metadata', async () => {
    const { service } = await fixture();
    service.setCatalog([
        { logicalId: 'a', sessionId: 'other', title: 'Tab', url: '', liveTabIds: [1] },
        { logicalId: 'b', sessionId: 's', title: 'Tables guide', url: '', liveTabIds: [] },
        { logicalId: 'c', sessionId: 's', title: 'A tab guide', url: '', liveTabIds: [3] }
    ]);
    const local = await service.query({ sourceSessionId: 's' });
    assert.deepEqual(local.items.map(x => x.logicalId), ['c', 'b']);
    const first = await service.query({ allSessions: true, query: 'tab', limit: 1 });
    assert.equal(first.total, 3); assert.equal(first.items[0].logicalId, 'a');
    const next = await service.query({ allSessions: true, query: 'tab', offset: 1, limit: 1 });
    assert.equal(next.items[0].logicalId, 'b');
});

test('deleted snapshots are separate, source-scoped, keyed by recovery ID, and excluded by Live Only', async () => {
    const { service, recoveryStore } = await fixture();
    await recoveryStore.configure(true);
    await recoveryStore.capture({ title: 'Deleted', url: 'https://deleted.test', sourceSessionId: 's', lastViewedAt: 25, logicalId: 'a' });
    const all = await service.query({ sourceSessionId: 's' });
    assert.equal(all.items[0].deleted, true);
    assert.match(all.items[0].key, /^deleted:/);
    assert.equal(all.items[0].logicalId, 'a');
    assert.equal((await service.query({ sourceSessionId: 's', liveOnly: true })).items.some(x => x.deleted), false);
    assert.equal((await service.query({ sourceSessionId: 'other' })).items.some(x => x.deleted), false);
});

// Promotion belongs before pagination, not in the DOM: otherwise current consumes an extra row or reappears on every page.
test('current tab is first exactly once and counts toward normal result pages', async () => {
    const { service } = await fixture();
    const options = { sourceSessionId: 's', currentLogicalId: 'a', limit: 1 };
    const first = await service.query(options);
    const second = await service.query({ ...options, offset: 1 });
    assert.deepEqual(first.items.map(item => item.key), ['tab:a']);
    assert.deepEqual(second.items.map(item => item.key), ['tab:b']);
    assert.equal(first.total, 2); assert.equal(second.total, 2);
    assert.deepEqual((await service.query({ ...options, allSessions: true, limit: 50 })).items.map(item => item.key), ['tab:a', 'tab:c', 'tab:b']);
});

test('current-first result construction preserves exact ordering and paging across visits and deleted entries', async () => {
    const { service, recoveryStore } = await fixture();
    await recoveryStore.configure(true);
    const newestDeleted = await recoveryStore.capture({ title: 'Deleted 25', url: 'https://deleted-25.test', sourceSessionId: 's', lastViewedAt: 25, logicalId: 'deleted-25' });
    const olderDeleted = await recoveryStore.capture({ title: 'Deleted 20', url: 'https://deleted-20.test', sourceSessionId: 's', lastViewedAt: 20, logicalId: 'deleted-20' });
    const expectedKeys = ['tab:a', `deleted:${newestDeleted.recoveryId}`, 'tab:c', 'tab:b', `deleted:${olderDeleted.recoveryId}`];
    const base = { sourceSessionId: 's', allSessions: true, currentLogicalId: 'a' };
    const full = await service.query({ ...base, limit: 50 });
    assert.deepEqual(full.items.map(item => item.key), expectedKeys);
    assert.equal(full.total, expectedKeys.length);
    const pages = [];
    for (let offset = 0; offset <= expectedKeys.length + 1; offset += 2) {
        const page = await service.query({ ...base, offset, limit: 2 });
        assert.equal(page.total, expectedKeys.length, `total must stay stable at offset ${offset}`);
        pages.push({ offset, keys: page.items.map(item => item.key) });
    }
    assert.deepEqual(pages, [
        { offset: 0, keys: expectedKeys.slice(0, 2) },
        { offset: 2, keys: expectedKeys.slice(2, 4) },
        { offset: 4, keys: expectedKeys.slice(4, 6) },
        { offset: 6, keys: [] }
    ]);
    // Offset by single rows as well so the current-first prefix is checked across non-aligned page boundaries.
    for (let offset = 0; offset < expectedKeys.length; offset += 1) {
        const page = await service.query({ ...base, offset, limit: 2 });
        assert.deepEqual(page.items.map(item => item.key), expectedKeys.slice(offset, offset + 2), `paging mismatch at offset ${offset}`);
    }
    // Fractional bounds preserve Array.prototype.slice semantics of the original query implementation.
    const fractional = await service.query({ ...base, offset: 1.9, limit: 2.9 });
    assert.equal(fractional.total, expectedKeys.length);
    assert.deepEqual(fractional.items.map(item => item.key), expectedKeys.slice(1, 4));
});

test('deprecated currentBookmarkId/excludeBookmarkId input aliases are normalized at the boundary only', async () => {
    const { service } = await fixture();
    const result = await service.query({ sourceSessionId: 's', currentBookmarkId: 'a', excludeBookmarkId: 'b', limit: 5 });
    assert.deepEqual(result.items.map(item => item.key), ['tab:a']);
});

test('current tab without recency metadata is visible without manufacturing a visit', async () => {
    const { service, recencyStore } = await fixture();
    await recencyStore.forget(['a']);
    const before = recencyStore.entries();
    const result = await service.query({ sourceSessionId: 's', currentLogicalId: 'a' });
    assert.deepEqual(result.items.map(item => item.key), ['tab:a', 'tab:b']);
    assert.deepEqual(recencyStore.entries(), before);
});

test('current promotion respects search, scope, live-only, privacy, and explicit exclusion', async () => {
    const { service } = await fixture();
    const ids = async options => (await service.query({ sourceSessionId: 's', currentLogicalId: 'a', ...options })).items.map(item => item.logicalId);
    assert.deepEqual(await ids({ query: 'Beta' }), ['b']);
    assert.deepEqual(await ids({ query: 'same.test' }), ['a', 'b']);
    assert.deepEqual(await ids({ currentLogicalId: 'c' }), ['b', 'a']);
    assert.deepEqual(await ids({ currentLogicalId: 'b', liveOnly: true }), ['a']);
    assert.deepEqual(await ids({ excludeLogicalId: 'a' }), ['b']);
    assert.deepEqual(await ids({ currentLogicalId: 'gone' }), ['b', 'a']);
    service.catalog.get('a').private = true;
    assert.deepEqual(await ids({}), ['b']);
});

test('eligible current stays ahead of recovery and relevance-ranked older matches', async () => {
    const { service, recoveryStore } = await fixture();
    await recoveryStore.configure(true);
    await recoveryStore.capture({ title: 'same.test', url: 'https://deleted.test', sourceSessionId: 's', lastViewedAt: 25 });
    const result = await service.query({ sourceSessionId: 's', currentLogicalId: 'a', query: 'same.test' });
    assert.equal(result.items[0].key, 'tab:a');
    assert.equal(result.items[1].deleted, true);
    assert.equal(result.items[2].key, 'tab:b');
});

test('group nodes are never inserted into the switchable tab catalog', async () => {
    const { service } = await fixture();
    service.setCatalog([
        { logicalId: 'group-1', kind: 'group', sessionId: 's', name: 'Folder', title: undefined, url: undefined },
        { logicalId: 'tab-1', kind: 'tab', sessionId: 's', title: 'Real tab', url: 'https://real.test' }
    ]);
    assert.equal(service.catalog.has('group-1'), false);
    assert.equal(service.catalog.has('tab-1'), true);
});

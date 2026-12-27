import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStorage } from './storage-fixture.mjs';
import { RecencyStore, RecoveryStore } from '../../src/mru/store.js';
import { createShadowLinkBookmarkResolver } from '../../src/mru/wiring.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

test('A/B/A visits retain distinct logical identities in newest-first order', async () => {
    assert.equal(typeof RecencyStore, 'function', 'RecencyStore must be implemented');
    const storage = new MemoryStorage();
    const store = new RecencyStore({ storage, clock: () => 50 });
    await store.touch('logical-a'); await store.touch('logical-b'); await store.touch('logical-a');
    assert.deepEqual(store.entries().map(x => x.logicalId), ['logical-a', 'logical-b']);
    const reloaded = new RecencyStore({ storage, clock: () => 50 });
    await reloaded.ready();
    assert.deepEqual(reloaded.entries().map(x => x.logicalId), ['logical-a', 'logical-b']);
    await reloaded.touch('logical-b');
    assert.deepEqual(reloaded.entries().map(x => x.logicalId), ['logical-b', 'logical-a']);
    assert.ok(storage.values['mru.v1.visit.logical-a']);
});

test('forget removes queued visits and persistence without resurrecting records', async () => {
    assert.equal(typeof RecencyStore, 'function');
    const storage = new MemoryStorage();
    const store = new RecencyStore({ storage });
    await store.ready();
    await Promise.all([store.touch('logical-a'), store.touch('logical-a'), store.forget(['logical-a'])]);
    assert.deepEqual(store.entries(), []);
    const reloaded = new RecencyStore({ storage }); await reloaded.ready();
    assert.deepEqual(reloaded.entries(), []);
});

test('a failed storage operation does not poison subsequent writes', async () => {
    assert.equal(typeof RecencyStore, 'function');
    const storage = new MemoryStorage();
    const store = new RecencyStore({ storage }); await store.ready();
    const set = storage.set.bind(storage); storage.set = async () => { throw new Error('quota'); };
    await assert.rejects(store.touch('logical-a'), /quota/);
    storage.set = set; await store.touch('logical-b');
    const reloaded = new RecencyStore({ storage }); await reloaded.ready();
    assert.deepEqual(reloaded.entries().map(x => x.logicalId), ['logical-b']);
});

test('legacy bookmark-keyed visits migrate once to logical keys, merge duplicates and drop unmapped rows', async () => {
    const warnings = [];
    const logger = { warn: (...args) => warnings.push(args.join(' ')) };
    const storage = new MemoryStorage({
        'mru.v1.visit.10': { bookmarkId: 10, lastViewedAt: 50, sequence: 2 },
        'mru.v1.visit.11': { bookmarkId: '11', lastViewedAt: 80, sequence: 3 },
        'mru.v1.visit.logical-existing': { logicalId: 'logical-existing', lastViewedAt: 10, sequence: 1 },
        'mru.v1.visit.999': { bookmarkId: 999, lastViewedAt: 90, sequence: 4 },
        'mru.v1.visit.12': { bookmarkId: '12', lastViewedAt: 120, sequence: 5 },
        'mru.v1.deleted.keep': { recoveryId: 'keep', title: 'Other', url: 'https://other.test' }
    });
    const mapping = new Map([[10, 'logical-a'], ['11', 'logical-a'], ['12', 'logical-existing'], [999, null]]);
    const store = new RecencyStore({ storage, logger, resolveBookmarkIdsToLogicalIds: async bookmarkIds => {
        assert.ok(bookmarkIds.every(id => typeof id === 'number' || typeof id === 'string'));
        return mapping;
    } });
    await store.ready();
    assert.deepEqual(store.entries().map(x => x.logicalId), ['logical-existing', 'logical-a']);
    assert.equal(storage.values['mru.v1.visit.logical-a'].lastViewedAt, 80, 'duplicate legacy bookmark links keep the newest visit');
    assert.equal(storage.values['mru.v1.visit.logical-existing'].lastViewedAt, 120, 'an existing logical visit merges with its legacy link');
    assert.equal(storage.values['mru.v1.visit.10'], undefined);
    assert.equal(storage.values['mru.v1.visit.11'], undefined);
    assert.equal(storage.values['mru.v1.visit.12'], undefined);
    assert.equal(storage.values['mru.v1.visit.999'], undefined);
    assert.equal(store.migration.merged, 2);
    assert.equal(store.migration.dropped, 1);
    assert.ok(warnings.some(message => /dropped 1 legacy bookmark-keyed visit/i.test(message)), warnings.join('\n'));
    // Restart: there are no legacy keys left; nothing is re-migrated or duplicated.
    storage.set = async () => { throw new Error('migration must not rewrite storage on restart'); };
    storage.remove = async () => { throw new Error('migration must not remove storage on restart'); };
    const reloaded = new RecencyStore({ storage, logger });
    await reloaded.ready();
    assert.deepEqual(reloaded.entries().map(x => x.logicalId), ['logical-existing', 'logical-a']);
    assert.equal(reloaded.migration.migrated, 0);
});

test('shadowLinks resolver resolves numeric and string bookmark IDs through the store without chrome.bookmarks', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.runTransaction(['shadowLinks'], 'readwrite', tx => {
        tx.put('shadowLinks', { bookmarkId: '101', logicalId: 'logical-a', kind: 'tab' });
        tx.put('shadowLinks', { bookmarkId: 202, logicalId: 'logical-b', kind: 'tab' });
    });
    const resolve = createShadowLinkBookmarkResolver({ repository: { store: driver } });
    const resolved = await resolve([101, '101', 202, '202', 303, 'missing']);
    assert.equal(resolved.get(101), 'logical-a');
    assert.equal(resolved.get('101'), 'logical-a');
    assert.equal(resolved.get(202), 'logical-b');
    assert.equal(resolved.get('202'), 'logical-b');
    assert.equal(resolved.get(303), null);
    assert.equal(resolved.get('missing'), null);
});

test('visitFor and lastViewedAt read one logical visit without enumerating the recency history', async () => {
    const storage = new MemoryStorage();
    const store = new RecencyStore({ storage, clock: () => 50 });
    await store.ready();
    await store.touch('logical-a');
    await store.touch('logical-b');
    const entries = store.entries.bind(store);
    store.entries = () => { throw new Error('single-visit lookup must not enumerate entries'); };
    assert.equal(store.visitFor('logical-a')?.lastViewedAt, 50);
    assert.equal(store.lastViewedAt('logical-a'), 50);
    assert.equal(store.visitFor('missing'), null);
    assert.equal(store.lastViewedAt('missing'), null);
    assert.equal(store.visitFor(null), null);
    assert.equal(store.lastViewedAt(undefined), null);
    assert.deepEqual(entries().map(entry => entry.logicalId), ['logical-b', 'logical-a']);
});

test('deferred legacy bookmark visits survive until shadowLinks exist, resolve afterward, and keep completed profiles zero-bookmark', async () => {
    const warnings = [];
    const logger = { warn: (...args) => warnings.push(args.join(' ')) };
    const storage = new MemoryStorage({
        'mru.v1.visit.10': { bookmarkId: 10, lastViewedAt: 50, sequence: 2 },
        'mru.v1.visit.11': { bookmarkId: '11', lastViewedAt: 80, sequence: 3 },
        'mru.v1.visit.999': { bookmarkId: 999, lastViewedAt: 90, sequence: 4 }
    });
    const driver = new MemoryLogicalDriver();
    const resolve = createShadowLinkBookmarkResolver({ repository: { store: driver } });
    const calls = [];
    const trackingResolver = async bookmarkIds => {
        calls.push([...bookmarkIds]);
        return resolve(bookmarkIds);
    };
    const store = new RecencyStore({
        storage,
        logger,
        resolveBookmarkIdsToLogicalIds: trackingResolver,
        deferUnmappedLegacyVisits: true
    });
    await store.ready();
    assert.deepEqual(store.entries(), [], 'no logical visits exist before shadowLinks are written');
    assert.equal(calls.length, 1, 'hydration checks shadowLinks once');
    assert.ok(storage.values['mru.v1.visit.10'], 'unresolved legacy visit 10 is retained');
    assert.ok(storage.values['mru.v1.visit.11'], 'unresolved legacy visit 11 is retained');
    assert.ok(storage.values['mru.v1.visit.999'], 'unresolved legacy visit 999 is retained');
    assert.equal(store.migration.dropped, 0, 'nothing is dropped while migration is still pending');

    await driver.runTransaction(['shadowLinks'], 'readwrite', tx => {
        tx.put('shadowLinks', { bookmarkId: '10', logicalId: 'logical-ten', kind: 'tab' });
        tx.put('shadowLinks', { bookmarkId: 11, logicalId: 'logical-eleven', kind: 'tab' });
    });
    calls.length = 0;
    await store.resolvePendingLegacyVisits();
    assert.equal(calls.length, 1, 'pending legacy visits are re-resolved once against shadowLinks');
    assert.deepEqual(store.entries().map(entry => entry.logicalId), ['logical-eleven', 'logical-ten']);
    assert.equal(store.visitFor('logical-ten').lastViewedAt, 50);
    assert.equal(store.visitFor('logical-eleven').lastViewedAt, 80);
    assert.equal(storage.values['mru.v1.visit.logical-ten'].lastViewedAt, 50);
    assert.equal(storage.values['mru.v1.visit.logical-eleven'].lastViewedAt, 80);
    assert.equal(storage.values['mru.v1.visit.10'], undefined, 'resolved legacy key 10 is removed');
    assert.equal(storage.values['mru.v1.visit.11'], undefined, 'resolved legacy key 11 is removed');
    assert.ok(storage.values['mru.v1.visit.999'], 'still-unmapped legacy key survives deferral');
    assert.equal(store.migration.dropped, 0);

    await store.finalizePendingLegacyVisits({ dropUnmapped: true });
    assert.equal(storage.values['mru.v1.visit.999'], undefined, 'completion drops legacy visits that remain unmapped');
    assert.equal(store.migration.dropped, 1);
    assert.ok(warnings.some(message => /dropped 1 legacy bookmark-keyed visit/i.test(message)), warnings.join('\n'));

    // A completed/fresh reload performs no legacy resolution and no bookmark API access.
    calls.length = 0;
    storage.set = async () => { throw new Error('completed hydration must not write storage'); };
    storage.remove = async () => { throw new Error('completed hydration must not remove storage'); };
    const reloaded = new RecencyStore({
        storage,
        logger,
        resolveBookmarkIdsToLogicalIds: trackingResolver,
        deferUnmappedLegacyVisits: true
    });
    await reloaded.ready();
    assert.deepEqual(reloaded.entries().map(entry => entry.logicalId), ['logical-eleven', 'logical-ten']);
    assert.equal(calls.length, 0);
    assert.equal(reloaded.migration.migrated, 0);
});

test('disabled recovery collects nothing, including after hydration', async () => {
    assert.equal(typeof RecoveryStore, 'function');
    const storage = new MemoryStorage();
    const store = new RecoveryStore({ storage });
    await store.capture({ title: 'Private deleted title', url: 'https://example.test/deleted', sourceSessionId: 's', lastViewedAt: 1 });
    assert.deepEqual(await store.list(), []);
    assert.equal(JSON.stringify(storage.values).includes('Private deleted title'), false);
});

test('recovery is bounded separately, expires at 30 days and clears on opt-out', async () => {
    assert.equal(typeof RecoveryStore, 'function');
    let now = 1000;
    const storage = new MemoryStorage();
    const store = new RecoveryStore({ storage, clock: () => now });
    await store.configure(true);
    for (let i = 0; i < 101; i++) await store.capture({ title: `Tab ${i}`, url: `https://example.test/${i}`, sourceSessionId: 's', lastViewedAt: i, logicalId: `logical-${i}` });
    const entries = await store.list();
    assert.equal(entries.length, 100);
    assert.equal(entries.some(x => x.title === 'Tab 0'), false);
    assert.equal(entries[0].logicalId, 'logical-100');
    now += 30 * 86400000 + 1;
    assert.deepEqual(await store.list(), []);
    await store.capture({ title: 'Last title', url: 'https://example.test/last', sourceSessionId: 's', lastViewedAt: now });
    await store.configure(false);
    assert.deepEqual(await store.list(), []);
    assert.equal(JSON.stringify(storage.values).includes('Last title'), false);
});

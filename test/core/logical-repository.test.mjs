import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { buildSessionImportPlan } from '../../src/core/bookmark-importer.js';
import { resolveNativePlacement } from '../../src/core/live-placement.js';

const createUuidFactory = (prefix = 'logical') => {
    let counter = 0;
    return () => `${prefix}-${++counter}`;
};

const createClock = (start = 1000) => {
    let now = start;
    return () => ++now;
};

const createHarness = async ({
    cacheSize = 64,
    createUuid = createUuidFactory(),
    clock = createClock(),
    pipelineOptions = {},
    sharedPipeline = null,
    beforeInit = null
} = {}) => {
    let driver = new MemoryLogicalDriver();
    if (beforeInit) {
        const replacement = await beforeInit(driver);
        if (replacement) driver = replacement;
    }
    const pipeline = sharedPipeline ?? new MutationPipeline({ store: driver, maxBatchSize: 64, ...pipelineOptions });
    const repo = new LogicalRepository({ store: driver, pipeline, cacheSize, createUuid, clock });
    await repo.init();
    return { driver, pipeline, repo };
};

const flush = repo => repo.materializePending();

const orderedIds = async (repo, containerId) => {
    const nodes = await repo.store.readAll('nodes');
    return nodes.filter(node => node.containerId === containerId)
        .sort((left, right) => left.label - right.label)
        .map(node => node.logicalId);
};

const allOutbox = repo => repo.store.readAll('exportOutbox');

const createSessionAndFlush = async (repo, name = 'Session') => {
    const receipt = await repo.createSession({ name });
    await receipt.materialized;
    return receipt.value;
};

const seedRawSession = async (driver, session) => {
    await driver.runTransaction(['sessions'], 'readwrite', tx => {
        tx.put('sessions', session);
    });
};

const seedRawNodes = async (driver, nodes) => {
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        for (const node of nodes) tx.put('nodes', node);
    });
};

const waitFor = async (condition, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};

test('CRUD keeps stable logicalId, counters, revision updates and active/session metadata', async () => {
    const events = [];
    const { repo, driver } = await createHarness();
    repo.onDomainEvent(event => events.push(event));
    const session = await createSessionAndFlush(repo, 'Work');
    assert.equal(session.name, 'Work');
    assert.equal(session.logicalTabCount, 0);
    assert.equal(session.rootItemCount, 0);
    assert.equal(session.revision, 1);
    assert.ok(events.some(event => event.type === 'session-meta' && event.durabilityState === 'pending-journal'));
    const sessions = await repo.listSessions();
    assert.deepEqual(sessions, [{
        sessionId: session.sessionId,
        name: 'Work',
        lastActiveLogicalId: null,
        logicalTabCount: 0
    }]);

    const tabA = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://a.test/', title: 'A' });
    await tabA.materialized;
    const tabB = await repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://b.test/',
        title: 'B',
        anchorLogicalId: tabA.value.logicalId,
        relation: 'after'
    });
    await tabB.materialized;
    const group = await repo.createGroup({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        name: 'Reading',
        color: 'blue',
        anchorLogicalId: tabB.value.logicalId,
        relation: 'before'
    });
    await group.materialized;
    assert.equal(group.value.kind, 'group');
    assert.equal(group.value.childCount, 0);
    assert.equal(group.value.logicalTabCount, 0);
    const groupTab = await repo.createTab({
        sessionId: session.sessionId,
        containerId: group.value.logicalId,
        url: 'https://g.test/',
        title: 'Group tab'
    });
    await groupTab.materialized;

    const rootOrder = await orderedIds(repo, session.sessionId);
    assert.deepEqual(rootOrder, [tabA.value.logicalId, group.value.logicalId, tabB.value.logicalId]);
    assert.deepEqual(await orderedIds(repo, group.value.logicalId), [groupTab.value.logicalId]);
    const storedGroup = await repo.getNode(group.value.logicalId);
    assert.equal(storedGroup.childCount, 1);
    assert.equal(storedGroup.logicalTabCount, 1);
    const storedSession = await repo.getSession(session.sessionId);
    assert.equal(storedSession.rootItemCount, 3);
    assert.equal(storedSession.logicalTabCount, 3);

    const moved = await repo.moveNodes([tabB.value.logicalId], group.value.logicalId, { endOfContainer: true });
    await moved.materialized;
    const afterMoveGroup = await repo.getNode(group.value.logicalId);
    assert.equal(afterMoveGroup.childCount, 2);
    assert.equal(afterMoveGroup.logicalTabCount, 2);
    const afterMoveSession = await repo.getSession(session.sessionId);
    assert.equal(afterMoveSession.rootItemCount, 2);
    assert.equal(afterMoveSession.logicalTabCount, 3);
    const movedTab = await repo.getNode(tabB.value.logicalId);
    assert.equal(movedTab.logicalId, tabB.value.logicalId, 'logicalId remains stable across moves');
    assert.equal(movedTab.containerId, group.value.logicalId);
    assert.equal(movedTab.revision, 2);

    const updatedTab = await repo.updateTabMetadata(tabA.value.logicalId, {
        url: 'https://a.test/new',
        title: 'A renamed',
        favIconUrl: 'https://a.test/icon.png'
    });
    await updatedTab.materialized;
    assert.equal(updatedTab.value.revision, 2);
    assert.equal(updatedTab.value.title, 'A renamed');
    assert.equal((await repo.getNode(tabA.value.logicalId)).favIconUrl, 'https://a.test/icon.png');

    const updatedGroup = await repo.updateGroupMeta(group.value.logicalId, { name: 'Research', color: 'red' });
    await updatedGroup.materialized;
    assert.equal(updatedGroup.value.revision, 2);
    assert.equal(updatedGroup.value.name, 'Research');

    const renamed = await repo.updateSessionMeta(session.sessionId, { name: 'Work renamed', lastBoundWindowId: 7 });
    await renamed.materialized;
    assert.equal(renamed.value.name, 'Work renamed');
    assert.equal(renamed.value.lastBoundWindowId, 7);
    assert.equal(renamed.value.revision, 2);

    const active = await repo.setLastActiveLogical(session.sessionId, tabA.value.logicalId);
    await active.materialized;
    assert.equal((await repo.getSession(session.sessionId)).lastActiveLogicalId, tabA.value.logicalId);
    assert.ok(events.some(event => event.type === 'active-changed' && event.activeLogicalId === tabA.value.logicalId));

    const secondSessionReceipt = await repo.createSession({ name: 'Other' });
    await secondSessionReceipt.materialized;
    await assert.rejects(
        () => repo.setLastActiveLogical(secondSessionReceipt.value.sessionId, tabA.value.logicalId),
        /does not belong/
    );
    const outbox = await allOutbox(repo);
    assert.ok(outbox.find(row => row.logicalId === tabA.value.logicalId).dirtyContent);
    assert.equal(await driver.read('meta', 'lastOutboxSeq').then(record => record.value), Math.max(...outbox.map(row => row.seq)));
});

test('immediate-after placement uses the exact saved-only neighbor label and never jumps past it', async () => {
    const session = {
        sessionId: 'session-1', name: 'S', createdAt: 1, updatedAt: 1, lastActiveLogicalId: null,
        lastBoundWindowId: null, logicalTabCount: 3, rootItemCount: 3, revision: 1
    };
    const A = { logicalId: 'A', sessionId: 'session-1', kind: 'tab', containerId: 'session-1', label: 10, revision: 1, url: 'https://a', title: 'A', createdAt: 1, updatedAt: 1 };
    const S = { logicalId: 'S', sessionId: 'session-1', kind: 'tab', containerId: 'session-1', label: 12, revision: 1, url: 'https://s', title: 'S', createdAt: 1, updatedAt: 1 };
    const B = { logicalId: 'B', sessionId: 'session-1', kind: 'tab', containerId: 'session-1', label: 100, revision: 1, url: 'https://b', title: 'B', createdAt: 1, updatedAt: 1 };
    const { repo } = await createHarness({
        createUuid: createUuidFactory('new'),
        beforeInit: async driver => {
            await seedRawSession(driver, session);
            await seedRawNodes(driver, [A, S, B]);
        }
    });
    const receipt = await repo.createTab({
        sessionId: 'session-1',
        containerId: 'session-1',
        url: 'https://x',
        title: 'X',
        anchorLogicalId: 'A',
        relation: 'after'
    });
    await receipt.materialized;
    const X = receipt.value;
    assert.ok(X.label > 10 && X.label < S.label, `expected X label between A and saved S, got ${X.label}`);
    assert.equal(X.label, 11, 'midpoint between immediate neighbors 10 and 12, not between 10 and 100');
    assert.deepEqual(await orderedIds(repo, 'session-1'), ['A', X.logicalId, 'S', 'B']);
    const outbox = await repo.store.read('exportOutbox', X.logicalId);
    assert.equal(outbox.anchorLogicalId, 'A');
    assert.equal(outbox.positionRelation, 'after');
});

test('group move invariants, cycle rejection, cross-session moves and descendant session fields', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('g') });
    const session1 = await createSessionAndFlush(repo, 'One');
    const session2 = await createSessionAndFlush(repo, 'Two');
    const rootTab = await repo.createTab({ sessionId: session1.sessionId, containerId: session1.sessionId, url: 'https://root', title: 'Root' });
    await rootTab.materialized;
    const groupA = await repo.createGroup({ sessionId: session1.sessionId, containerId: session1.sessionId, name: 'A', color: 'blue' });
    await groupA.materialized;
    const child1 = await repo.createTab({ sessionId: session1.sessionId, containerId: groupA.value.logicalId, url: 'https://c1', title: 'C1' });
    await child1.materialized;
    const child2 = await repo.createTab({ sessionId: session1.sessionId, containerId: groupA.value.logicalId, url: 'https://c2', title: 'C2' });
    await child2.materialized;
    const nested = await repo.createGroup({ sessionId: session1.sessionId, containerId: groupA.value.logicalId, name: 'Nested', color: 'green' });
    await nested.materialized;
    const nestedTab = await repo.createTab({ sessionId: session1.sessionId, containerId: nested.value.logicalId, url: 'https://n', title: 'N' });
    await nestedTab.materialized;
    const attached = await repo.attachLive({ nativeTabId: 900, windowId: 1, groupId: 5, url: 'https://c1', title: 'C1', index: 0 }, child1.value.logicalId);
    await attached.materialized;

    await repo.moveNodes([groupA.value.logicalId], session1.sessionId, { endOfContainer: true });
    await flush(repo);
    assert.deepEqual(await orderedIds(repo, session1.sessionId), [rootTab.value.logicalId, groupA.value.logicalId]);

    await assert.rejects(
        () => repo.moveNodes([groupA.value.logicalId], groupA.value.logicalId, { endOfContainer: true }),
        /into itself/
    );
    await assert.rejects(
        () => repo.moveNodes([groupA.value.logicalId], nested.value.logicalId, { endOfContainer: true }),
        /descendants/
    );

    // Clear outbox to prove a group move does not dirty its descendants.
    const outboxRows = await driver.readAll('exportOutbox');
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        for (const row of outboxRows) tx.delete('exportOutbox', row.logicalId);
    });
    const beforeChildRevision = (await repo.getNode(child1.value.logicalId)).revision;
    const movedGroup = await repo.moveNodes([groupA.value.logicalId], session2.sessionId, { endOfContainer: true });
    await movedGroup.materialized;
    const group = await repo.getNode(groupA.value.logicalId);
    assert.equal(group.containerId, session2.sessionId);
    assert.equal(group.sessionId, session2.sessionId);
    assert.equal(group.revision, 2);
    assert.equal(group.childCount, 3);
    assert.equal(group.logicalTabCount, 3);
    for (const child of [child1.value.logicalId, child2.value.logicalId, nested.value.logicalId, nestedTab.value.logicalId]) {
        const node = await repo.getNode(child);
        assert.equal(node.sessionId, session2.sessionId);
        assert.equal(node.containerId, child === nestedTab.value.logicalId ? nested.value.logicalId : (child === nested.value.logicalId ? groupA.value.logicalId : groupA.value.logicalId));
    }
    assert.equal((await repo.getNode(child1.value.logicalId)).revision, beforeChildRevision, 'descendant internal session update does not revise child');
    const outboxAfterGroupMove = await allOutbox(repo);
    assert.deepEqual(outboxAfterGroupMove.map(row => row.logicalId), [groupA.value.logicalId], 'only group node receives position outbox');
    const s1 = await repo.getSession(session1.sessionId);
    const s2 = await repo.getSession(session2.sessionId);
    assert.equal(s1.rootItemCount, 1);
    assert.equal(s1.logicalTabCount, 1, 'root tab remains in session 1; moved group carried three tabs out');
    assert.equal(s2.rootItemCount, 1);
    assert.equal(s2.logicalTabCount, 3);
    const link = (await repo.getLiveLinksForLogical(child1.value.logicalId))[0];
    assert.equal(link.sessionId, session2.sessionId);
    assert.ok((await repo.getLiveLogicalIdsForSession(session2.sessionId)).has(child1.value.logicalId));
    assert.equal((await repo.getLiveLogicalIdsForSession(session1.sessionId)).size, 0);

    const movedTab = await repo.moveNodes([nestedTab.value.logicalId], session1.sessionId, { endOfContainer: true });
    await movedTab.materialized;
    const tab = await repo.getNode(nestedTab.value.logicalId);
    assert.equal(tab.containerId, session1.sessionId);
    assert.equal(tab.sessionId, session1.sessionId);
    assert.equal((await repo.getSession(session1.sessionId)).logicalTabCount, 2);
    assert.equal((await repo.getSession(session2.sessionId)).logicalTabCount, 2);
});

test('default group deletion preserves child order and emits child position outbox plus mapped group tombstone', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('d') });
    const session = await createSessionAndFlush(repo, 'Delete');
    const before = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before', title: 'Before' });
    await before.materialized;
    const group = await repo.createGroup({ sessionId: session.sessionId, containerId: session.sessionId, name: 'Folder', color: 'blue' });
    await group.materialized;
    const c1 = await repo.createTab({ sessionId: session.sessionId, containerId: group.value.logicalId, url: 'https://c1', title: 'C1' });
    await c1.materialized;
    const c2 = await repo.createTab({ sessionId: session.sessionId, containerId: group.value.logicalId, url: 'https://c2', title: 'C2' });
    await c2.materialized;
    const after = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://after', title: 'After' });
    await after.materialized;
    // Simulate that the group folder was already mirrored so deletion produces a tombstone rather than cancelling an unexported upsert.
    await driver.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
        tx.put('shadowLinks', {
            bookmarkId: 'bm-group',
            logicalId: group.value.logicalId,
            kind: 'group',
            baseTitle: 'Folder',
            baseUrl: null,
            baseParentBookmarkId: 'bm-session',
            lastExportedRevision: 1,
            updatedAt: 1
        });
        tx.delete('exportOutbox', group.value.logicalId);
    });
    const revisionBefore = (await repo.getNode(c1.value.logicalId)).revision;
    const deletion = await repo.deleteNodes([group.value.logicalId]);
    await deletion.materialized;
    assert.equal(deletion.value.length, 1);
    assert.equal(deletion.value[0].bookmarkId, 'bm-group');
    assert.equal(await repo.getNode(group.value.logicalId), null);
    assert.deepEqual(await orderedIds(repo, session.sessionId), [
        before.value.logicalId, c1.value.logicalId, c2.value.logicalId, after.value.logicalId
    ]);
    const storedC1 = await repo.getNode(c1.value.logicalId);
    const storedC2 = await repo.getNode(c2.value.logicalId);
    assert.equal(storedC1.containerId, session.sessionId);
    assert.equal(storedC2.containerId, session.sessionId);
    assert.equal(storedC1.revision, revisionBefore + 1);
    assert.equal(storedC2.revision, revisionBefore + 1);
    const outbox = await allOutbox(repo);
    const groupRow = outbox.find(row => row.logicalId === group.value.logicalId);
    assert.equal(groupRow.operation, 'delete');
    assert.equal(groupRow.bookmarkId, 'bm-group');
    assert.deepEqual(groupRow.tombstone, { title: 'Folder', url: null, parentBookmarkId: 'bm-session' });
    const c1Row = outbox.find(row => row.logicalId === c1.value.logicalId);
    const c2Row = outbox.find(row => row.logicalId === c2.value.logicalId);
    assert.equal(c1Row.dirtyPosition, true);
    assert.equal(c2Row.dirtyPosition, true);
    assert.equal(c1Row.anchorLogicalId, before.value.logicalId);
    assert.equal(c1Row.positionRelation, 'after');
    assert.equal(c2Row.anchorLogicalId, c1.value.logicalId);
    assert.equal(c2Row.positionRelation, 'after');
    const storedSession = await repo.getSession(session.sessionId);
    assert.equal(storedSession.rootItemCount, 4);
    assert.equal(storedSession.logicalTabCount, 4);

    const including = await repo.createGroup({ sessionId: session.sessionId, containerId: session.sessionId, name: 'DeleteAll', color: 'red' });
    await including.materialized;
    const inner = await repo.createTab({ sessionId: session.sessionId, containerId: including.value.logicalId, url: 'https://inner', title: 'Inner' });
    await inner.materialized;
    const deleteAll = await repo.deleteGroupIncludingChildren(including.value.logicalId);
    await deleteAll.materialized;
    assert.equal(await repo.getNode(including.value.logicalId), null);
    assert.equal(await repo.getNode(inner.value.logicalId), null);
    assert.deepEqual(await orderedIds(repo, session.sessionId), [
        before.value.logicalId, c1.value.logicalId, c2.value.logicalId, after.value.logicalId
    ]);
    assert.equal((await repo.getSession(session.sessionId)).logicalTabCount, 4);
});

test('pure relabel maintenance creates no outbox row and never increments existing revisions', async () => {
    const session = {
        sessionId: 'session-r', name: 'Relabel', createdAt: 1, updatedAt: 1, lastActiveLogicalId: null,
        lastBoundWindowId: null, logicalTabCount: 2, rootItemCount: 2, revision: 1
    };
    const A = { logicalId: 'A', sessionId: 'session-r', kind: 'tab', containerId: 'session-r', label: 10, revision: 3, url: 'https://a', title: 'A', createdAt: 1, updatedAt: 1 };
    const B = { logicalId: 'B', sessionId: 'session-r', kind: 'tab', containerId: 'session-r', label: 12, revision: 4, url: 'https://b', title: 'B', createdAt: 1, updatedAt: 1 };
    const { repo, driver } = await createHarness({
        createUuid: createUuidFactory('r'),
        beforeInit: async d => {
            await seedRawSession(d, session);
            await seedRawNodes(d, [A, B]);
        }
    });
    const firstInsert = await repo.createTab({ sessionId: 'session-r', containerId: 'session-r', url: 'https://x', title: 'X', anchorLogicalId: 'A', relation: 'after' });
    await firstInsert.materialized;
    assert.equal(firstInsert.value.label, 11);
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        for (const row of ['A', 'B', firstInsert.value.logicalId]) tx.delete('exportOutbox', row);
    });
    const before = {
        A: await repo.getNode('A'),
        B: await repo.getNode('B'),
        X: await repo.getNode(firstInsert.value.logicalId)
    };
    const secondInsert = await repo.createTab({ sessionId: 'session-r', containerId: 'session-r', url: 'https://y', title: 'Y', anchorLogicalId: 'A', relation: 'after' });
    await secondInsert.materialized;
    const after = {
        A: await repo.getNode('A'),
        B: await repo.getNode('B'),
        X: await repo.getNode(firstInsert.value.logicalId),
        Y: await repo.getNode(secondInsert.value.logicalId)
    };
    assert.deepEqual(await orderedIds(repo, 'session-r'), ['A', secondInsert.value.logicalId, firstInsert.value.logicalId, 'B']);
    assert.equal(after.A.revision, before.A.revision);
    assert.equal(after.B.revision, before.B.revision);
    assert.equal(after.X.revision, before.X.revision);
    assert.ok(after.A.label !== before.A.label || after.X.label !== before.X.label, 'relabel actually occurred');
    const outbox = await allOutbox(repo);
    assert.deepEqual(outbox.map(row => row.logicalId), [secondInsert.value.logicalId], 'only the newly inserted node is outbox-dirty');
});

test('outbox coalesces flags/anchor intent and keeps monotonic unique seqs under concurrent planning', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('c') });
    const session = await createSessionAndFlush(repo, 'Concurrent');
    const anchor = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://anchor', title: 'Anchor' });
    await anchor.materialized;
    const tabs = [];
    for (let index = 0; index < 10; index += 1) {
        const receipt = await repo.createTab({
            sessionId: session.sessionId,
            containerId: session.sessionId,
            url: `https://t${index}`,
            title: `T${index}`
        });
        await receipt.materialized;
        tabs.push(receipt.value);
    }
    // Seed an existing mapping on the first tab to check bookmarkId preservation through coalescing.
    await driver.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
        tx.put('shadowLinks', {
            bookmarkId: 'bm-tab-0', logicalId: tabs[0].logicalId, kind: 'tab', baseTitle: 'T0',
            baseUrl: 'https://t0', baseParentBookmarkId: 'bm-session', lastExportedRevision: 1, updatedAt: 1
        });
        tx.delete('exportOutbox', tabs[0].logicalId);
    });
    const firstUpdate = await repo.updateTabMetadata(tabs[0].logicalId, { url: 'https://t0/new', title: 'T0 new' });
    await firstUpdate.materialized;
    const secondUpdate = await repo.updateTabMetadata(tabs[0].logicalId, { url: 'https://t0/newer', title: 'T0 newer' });
    await secondUpdate.materialized;
    const coalescedMove = await repo.moveNodes([tabs[0].logicalId], session.sessionId, { anchorLogicalId: tabs[2].logicalId, relation: 'after' });
    await coalescedMove.materialized;
    const coalesced = await repo.store.read('exportOutbox', tabs[0].logicalId);
    assert.equal(coalesced.bookmarkId, 'bm-tab-0');
    assert.equal(coalesced.dirtyContent, true);
    assert.equal(coalesced.dirtyPosition, true);
    assert.equal(coalesced.dirtyGroupMeta, false);
    assert.equal(coalesced.anchorLogicalId, tabs[2].logicalId);
    assert.equal(coalesced.positionRelation, 'after');
    assert.equal(coalesced.revision, 4);

    const group = await repo.createGroup({ sessionId: session.sessionId, containerId: session.sessionId, name: 'Destination', color: 'blue' });
    await group.materialized;
    const movable = [];
    for (let index = 0; index < 50; index += 1) {
        const receipt = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: `https://m${index}`, title: `M${index}` });
        await receipt.materialized;
        movable.push(receipt.value);
    }
    const operations = [];
    for (let index = 0; index < 50; index += 1) {
        operations.push(repo.updateTabMetadata(tabs[index % tabs.length].logicalId, {
            url: `https://concurrent-${index}`,
            title: `Concurrent ${index}`
        }));
        operations.push(repo.moveNodes([movable[index].logicalId], group.value.logicalId, { endOfContainer: true }));
    }
    const receipts = await Promise.all(operations);
    for (const receipt of receipts) assert.ok(receipt.seq > 0);
    for (let index = 1; index < receipts.length; index += 1) {
        assert.ok(receipts[index].seq > receipts[index - 1].seq, 'receipt seqs strictly increase in call order');
    }
    await flush(repo);
    const outbox = await allOutbox(repo);
    const seqs = outbox.map(row => row.seq);
    assert.equal(new Set(seqs).size, seqs.length, 'outbox seqs are unique');
    const meta = await driver.read('meta', 'lastOutboxSeq');
    assert.equal(meta.value, Math.max(...seqs));
    assert.equal((await repo.getSession(session.sessionId)).logicalTabCount, 61);
});

test('live links maintain maps, persisted markers, transfer deltas and replacement semantics', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('l') });
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    const session = await createSessionAndFlush(repo, 'Live');
    const otherSession = await createSessionAndFlush(repo, 'Other');
    const tabA = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://a', title: 'A' });
    await tabA.materialized;
    const tabB = await repo.createTab({ sessionId: otherSession.sessionId, containerId: otherSession.sessionId, url: 'https://b', title: 'B' });
    await tabB.materialized;
    const attachA = await repo.attachLive({ id: 11, windowId: 3, groupId: -1, url: 'https://a', title: 'A', index: 0 }, tabA.value.logicalId);
    await attachA.materialized;
    let link = (await repo.getLiveLinksForLogical(tabA.value.logicalId))[0];
    assert.equal(link.nativeTabId, 11);
    assert.equal(link.sessionId, session.sessionId);
    assert.equal(link.nativeGroupId, -1);
    assert.equal(link.lastPersistedUrl, 'https://a');
    assert.equal(link.lastPersistedTitle, 'A');
    assert.equal(repo.liveByNativeTabId.get(11), tabA.value.logicalId);
    assert.ok(repo.liveByLogicalId.get(tabA.value.logicalId).has(11));
    assert.equal((await repo.getLiveLinksForWindow(3)).length, 1);
    assert.ok(events.some(event => event.type === 'live-change' && event.logicalId === tabA.value.logicalId));

    const metadata = await repo.updateTabMetadata(tabA.value.logicalId, { url: 'https://a/new', title: 'A new' });
    await metadata.materialized;
    link = await driver.read('liveLinks', 11);
    assert.equal(link.lastPersistedUrl, 'https://a/new');
    assert.equal(link.lastPersistedTitle, 'A new');

    // Moving a native attachment from A to B emits live deltas for both logical identities.
    const attachB = await repo.attachLive({ id: 11, windowId: 3, groupId: 2, url: 'https://b', title: 'B', index: 0 }, tabB.value.logicalId);
    await attachB.materialized;
    assert.equal(await repo.getLiveLinksForLogical(tabA.value.logicalId).then(rows => rows.length), 0);
    assert.equal((await repo.getLiveLinksForLogical(tabB.value.logicalId))[0].nativeTabId, 11);
    assert.equal(repo.liveByNativeTabId.get(11), tabB.value.logicalId);
    assert.equal(repo.liveByLogicalId.has(tabA.value.logicalId), false);
    const liveChanges = events.filter(event => event.type === 'live-change').slice(-2);
    assert.ok(liveChanges.some(event => event.logicalId === tabA.value.logicalId && event.liveTabIds.length === 0));
    assert.ok(liveChanges.some(event => event.logicalId === tabB.value.logicalId && event.liveTabIds.includes(11)));

    const mismatch = await repo.detachLive(11, { expectedLogicalId: tabA.value.logicalId });
    assert.equal(mismatch.value, null);
    const detached = await repo.detachLive(11, { expectedLogicalId: tabB.value.logicalId });
    await detached.materialized;
    assert.equal(detached.value, tabB.value.logicalId);
    assert.equal(await driver.read('liveLinks', 11), undefined);

    const replace = await repo.replaceLiveLinks([
        { nativeTabId: 21, logicalId: tabA.value.logicalId, windowId: 9, nativeGroupId: -1, lastKnownUrl: 'https://a/new', lastKnownTitle: 'A new', lastKnownIndex: 0 },
        { nativeTabId: 22, logicalId: tabB.value.logicalId, windowId: 9, nativeGroupId: 4, lastKnownUrl: 'https://b', lastKnownTitle: 'B', lastKnownIndex: 1 }
    ]);
    await replace.materialized;
    assert.deepEqual((await repo.getLiveLinksForWindow(9)).map(link => link.nativeTabId), [21, 22]);
    assert.equal((await repo.getLiveLinksForLogical(tabA.value.logicalId))[0].lastPersistedUrl, 'https://a/new');
    assert.equal(repo.liveByLogicalId.get(tabB.value.logicalId).has(22), true);
});

test('external-import methods preserve unrelated outbox flags, add no outbox rows and resolve after materialization', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('e') });
    const session = await createSessionAndFlush(repo, 'External');
    const anchor = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://anchor', title: 'Anchor' });
    await anchor.materialized;
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://tab', title: 'Tab' });
    await tab.materialized;
    const group = await repo.createGroup({ sessionId: session.sessionId, containerId: session.sessionId, name: 'Group', color: 'blue' });
    await group.materialized;
    await repo.attachLive({ nativeTabId: 77, windowId: 1, url: 'https://tab', title: 'Tab', index: 0 }, tab.value.logicalId);
    await flush(repo);

    // Seed existing outboxes with unrelated dirty flags to ensure external imports never clear them or newly dirty other categories.
    await driver.runTransaction(['exportOutbox', 'shadowLinks'], 'readwrite', tx => {
        tx.put('exportOutbox', {
            logicalId: tab.value.logicalId, seq: 5, operation: 'upsert', nodeKind: 'tab', bookmarkId: 'bm-tab',
            dirtyContent: true, dirtyPosition: false, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 1
        });
        tx.put('exportOutbox', {
            logicalId: group.value.logicalId, seq: 6, operation: 'upsert', nodeKind: 'group', bookmarkId: 'bm-group',
            dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null, tombstone: null, revision: 1
        });
    });
    const outboxCountBefore = (await allOutbox(repo)).length;

    // Hold the materialization transaction to prove external writes resolve only after it commits.
    await flush(repo);
    let blocked = false;
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    driver.beforeTransaction = async info => {
        if (!blocked && info.mode === 'readwrite' && info.storeNames.includes('nodes') && info.storeNames.includes('exportOutbox')) {
            blocked = true;
            await gate;
        }
    };
    let resolved = false;
    const pendingExternal = repo.applyExternalTabMetadata(tab.value.logicalId, { title: 'Imported', url: 'https://imported' });
    pendingExternal.then(() => { resolved = true; }, () => { resolved = true; });
    await waitFor(() => blocked);
    assert.equal(resolved, false, 'external metadata method waits for materialized barrier');
    releaseGate();
    await pendingExternal;
    driver.beforeTransaction = null;
    assert.equal(resolved, true);
    const importedTab = await repo.getNode(tab.value.logicalId);
    assert.equal(importedTab.revision, 2);
    assert.equal(importedTab.title, 'Imported');
    assert.equal((await driver.read('liveLinks', 77)).lastPersistedTitle, 'Imported');
    let tabOutbox = await driver.read('exportOutbox', tab.value.logicalId);
    assert.equal(tabOutbox.bookmarkId, 'bm-tab');
    assert.equal(tabOutbox.dirtyContent, true, 'preserves an already-set unrelated content flag');
    assert.equal(tabOutbox.dirtyPosition, false);
    assert.equal(tabOutbox.revision, 2);

    await repo.applyExternalGroupMetadata(group.value.logicalId, { name: 'Imported Group', color: 'red' });
    const groupNode = await repo.getNode(group.value.logicalId);
    assert.equal(groupNode.revision, 2);
    let groupOutbox = await driver.read('exportOutbox', group.value.logicalId);
    assert.equal(groupOutbox.dirtyContent, true);
    assert.equal(groupOutbox.dirtyPosition, true);
    assert.equal(groupOutbox.dirtyGroupMeta, false, 'external group metadata does not newly set dirtyGroupMeta');
    assert.equal(groupOutbox.revision, 2);

    await repo.applyExternalMove(tab.value.logicalId, session.sessionId, { anchorLogicalId: anchor.value.logicalId, relation: 'after' });
    const movedTab = await repo.getNode(tab.value.logicalId);
    assert.equal(movedTab.containerId, session.sessionId);
    assert.equal(movedTab.revision, 3);
    assert.ok((await orderedIds(repo, session.sessionId)).indexOf(tab.value.logicalId) > (await orderedIds(repo, session.sessionId)).indexOf(anchor.value.logicalId));
    tabOutbox = await driver.read('exportOutbox', tab.value.logicalId);
    assert.equal(tabOutbox.dirtyContent, true);
    assert.equal(tabOutbox.dirtyPosition, false, 'external move does not newly mark dirtyPosition');
    assert.equal(tabOutbox.anchorLogicalId, anchor.value.logicalId);
    assert.equal(tabOutbox.positionRelation, 'after');
    assert.equal((await allOutbox(repo)).length, outboxCountBefore, 'external methods add no outbox rows');

    const tabNoOutbox = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://plain', title: 'Plain' });
    await tabNoOutbox.materialized;
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        tx.delete('exportOutbox', tabNoOutbox.value.logicalId);
    });
    const beforeOutboxCount = (await allOutbox(repo)).length;
    await repo.applyExternalMove(tabNoOutbox.value.logicalId, session.sessionId, { endOfContainer: true });
    assert.equal((await allOutbox(repo)).length, beforeOutboxCount, 'external move with no existing outbox creates none');

    // Container order relabeling keeps omitted items at the end in prior relative order and does not revise nodes or dirty outbox.
    const first = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://1', title: 'One' });
    await first.materialized;
    const second = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://2', title: 'Two' });
    await second.materialized;
    const third = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://3', title: 'Three' });
    await third.materialized;
    await flush(repo);
    const revisionsBefore = new Map();
    for (const node of [first.value, second.value, third.value]) {
        revisionsBefore.set(node.logicalId, (await repo.getNode(node.logicalId)).revision);
    }
    const seqValuesBefore = new Map((await allOutbox(repo)).map(row => [row.logicalId, row.seq]));
    await repo.applyExternalContainerOrder(session.sessionId, [third.value.logicalId, first.value.logicalId]);
    const reordered = (await orderedIds(repo, session.sessionId));
    const orderAmongThree = reordered.filter(id => [first.value.logicalId, second.value.logicalId, third.value.logicalId].includes(id));
    assert.deepEqual(orderAmongThree, [third.value.logicalId, first.value.logicalId, second.value.logicalId], 'omitted node stays after supplied order');
    for (const node of [first.value, second.value, third.value]) {
        assert.equal((await repo.getNode(node.logicalId)).revision, revisionsBefore.get(node.logicalId));
        assert.equal((await allOutbox(repo)).find(row => row.logicalId === node.logicalId)?.seq, seqValuesBefore.get(node.logicalId));
    }

    const externalTab = await repo.importExternalTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://external-new',
        title: 'External New',
        anchorLogicalId: third.value.logicalId,
        relation: 'after'
    });
    assert.equal(externalTab.logicalId.startsWith('e-'), true);
    assert.equal(await driver.read('exportOutbox', externalTab.logicalId), undefined, 'importExternalTab writes no outbox row');
    assert.ok(await repo.getNode(externalTab.logicalId));
    assert.equal((await repo.getSession(session.sessionId)).logicalTabCount, 7);
});

test('importBookmarkPlan writes exact plan records in bounded batches, is restartable and creates no outbox', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('unused') });
    const subtree = {
        id: 'root-bm',
        title: 'Imported Session',
        children: [
            { id: 'bm-1', title: 'First', url: 'https://first' },
            {
                id: 'bm-g1',
                title: 'Reading [blue]',
                children: [
                    { id: 'bm-2', title: 'Second', url: 'https://second' },
                    {
                        id: 'bm-g2',
                        title: 'Nested [red]',
                        children: [{ id: 'bm-3', title: 'Third', url: 'https://third' }]
                    }
                ]
            },
            { id: 'bm-4', title: 'Fourth', url: 'https://fourth' }
        ]
    };
    const plan = buildSessionImportPlan(subtree, { createUuid: createUuidFactory('imp') });
    const result = await repo.importBookmarkPlan(plan);
    assert.equal(result.sessionId, plan.sessionPlan.sessionId);
    assert.equal(result.nodeCount, 6);
    const session = await repo.getSession(result.sessionId);
    assert.equal(session.name, 'Imported Session');
    assert.equal(session.rootItemCount, 3);
    assert.equal(session.logicalTabCount, 4);
    const nodes = (await driver.readAll('nodes')).filter(node => node.sessionId === result.sessionId);
    assert.equal(nodes.length, 6);
    for (const expected of [...plan.groupNodes, ...plan.tabNodes]) {
        const stored = nodes.find(node => node.logicalId === expected.logicalId);
        assert.ok(stored, `node ${expected.logicalId} exists`);
        assert.equal(stored.containerId, expected.containerId);
        assert.equal(stored.label, expected.label);
        assert.equal(stored.kind, expected.kind);
        if (expected.kind === 'tab') {
            assert.equal(stored.url, expected.url);
            assert.equal(stored.title, expected.title);
        }
    }
    const g1 = nodes.find(node => node.logicalId === plan.groupNodes[0].logicalId);
    assert.equal(g1.childCount, 2);
    assert.equal(g1.logicalTabCount, 2);
    const g2 = nodes.find(node => node.logicalId === plan.groupNodes[1].logicalId);
    assert.equal(g2.childCount, 1);
    assert.equal(g2.logicalTabCount, 1);
    assert.equal((await allOutbox(repo)).length, 0, 'import does not create outbox rows');
    assert.equal((await driver.readAll('shadowLinks')).length, 0, 'repository import never writes shadow tables');

    const secondImport = await repo.importBookmarkPlan(plan);
    assert.deepEqual(secondImport, result);
    assert.equal((await driver.readAll('nodes')).filter(node => node.sessionId === result.sessionId).length, 6);

    // Large plan with a simulated partial failure between 200-record write batches; retry cleans partial rows and converges.
    const bigChildren = [];
    for (let index = 0; index < 450; index += 1) {
        bigChildren.push({ id: `big-bm-${index}`, title: `Tab ${index}`, url: `https://big.test/${index}` });
    }
    const bigPlan = buildSessionImportPlan({ id: 'big-root', title: 'Big Session', children: bigChildren }, {
        createUuid: createUuidFactory('big')
    });
    let writeBatch = 0;
    driver.failNextTransaction(new Error('simulated partial import failure'), info => {
        if (info.mode !== 'readwrite' || !info.storeNames.includes('sessions') || !info.storeNames.includes('nodes')) return false;
        if (!info.operations.some(operation => operation.store === 'nodes' && operation.op === 'put')) return false;
        writeBatch += 1;
        return writeBatch === 2;
    });
    await assert.rejects(() => repo.importBookmarkPlan(bigPlan), /simulated partial import failure/);
    const partialNodes = (await driver.readAll('nodes')).filter(node => node.sessionId === bigPlan.sessionPlan.sessionId);
    assert.ok(partialNodes.length > 0 && partialNodes.length < 450, 'first batch partially committed before failure');
    const recovered = await repo.importBookmarkPlan(bigPlan);
    assert.equal(recovered.nodeCount, 450);
    const bigNodes = (await driver.readAll('nodes')).filter(node => node.sessionId === recovered.sessionId);
    assert.equal(bigNodes.length, 450);
    assert.equal((await repo.getSession(recovered.sessionId)).logicalTabCount, 450);
    assert.equal((await repo.getSession(recovered.sessionId)).rootItemCount, 450);

    const overlappingFirst = repo.importBookmarkPlan(bigPlan);
    const overlappingSecond = repo.importBookmarkPlan(bigPlan);
    await assert.rejects(() => overlappingSecond, /already in progress/);
    await overlappingFirst;
});

test('crash after durable journal commit before materialization replays exact node/liveLink/outbox state in a fresh repository', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('crash') });
    const session = await createSessionAndFlush(repo, 'Crash');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before', title: 'Before' });
    await tab.materialized;
    await repo.attachLive({ nativeTabId: 500, windowId: 1, url: 'https://before', title: 'Before', index: 0 }, tab.value.logicalId);
    await flush(repo);

    let blocked = false;
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    driver.beforeTransaction = async info => {
        if (!blocked && info.mode === 'readwrite' && info.storeNames.includes('nodes') && info.storeNames.includes('exportOutbox')) {
            blocked = true;
            await gate;
        }
    };
    const update = await repo.updateTabMetadata(tab.value.logicalId, { url: 'https://after', title: 'After' });
    await update.durable;
    await waitFor(() => blocked);
    let materialized = false;
    update.materialized.then(() => { materialized = true; }, () => { materialized = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(materialized, false, 'materialization transaction is still blocked');
    const snapshot = driver.clone();
    driver.beforeTransaction = null;
    releaseGate();
    await update.materialized;

    const freshPipeline = new MutationPipeline({ store: snapshot, maxBatchSize: 64 });
    const freshRepo = new LogicalRepository({
        store: snapshot,
        pipeline: freshPipeline,
        cacheSize: 64,
        createUuid: createUuidFactory('fresh'),
        clock: createClock(5000)
    });
    await freshRepo.init();
    const replayedNode = await snapshot.read('nodes', tab.value.logicalId);
    assert.equal(replayedNode.url, 'https://after');
    assert.equal(replayedNode.title, 'After');
    assert.equal(replayedNode.revision, 2);
    const replayedLink = await snapshot.read('liveLinks', 500);
    assert.equal(replayedLink.lastPersistedUrl, 'https://after');
    assert.equal(replayedLink.lastPersistedTitle, 'After');
    const replayedOutbox = await snapshot.read('exportOutbox', tab.value.logicalId);
    assert.equal(replayedOutbox.dirtyContent, true);
    assert.equal(replayedOutbox.dirtyPosition, true);
    assert.equal(replayedOutbox.revision, 2);
    assert.equal((await snapshot.read('meta', 'lastOutboxSeq')).value, replayedOutbox.seq);
    assert.equal((await snapshot.readAll('opJournal')).length, 0, 'replay deleted journal rows atomically');
    assert.equal((await freshRepo.getNode(tab.value.logicalId)).title, 'After');
});

test('durable rejection reloads hot cache from committed store and rethrows', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('fail') });
    const session = await createSessionAndFlush(repo, 'Failure');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://old', title: 'Old' });
    await tab.materialized;
    await flush(repo);
    driver.failNextTransaction('journal write failed', info => info.storeNames.includes('opJournal'));
    const receipt = await repo.updateTabMetadata(tab.value.logicalId, { url: 'https://bad', title: 'Bad' });
    await assert.rejects(() => receipt.durable, /journal write failed/);
    const reloaded = await repo.getNode(tab.value.logicalId);
    assert.equal(reloaded.title, 'Old');
    assert.equal(reloaded.url, 'https://old');
    assert.equal((await driver.read('nodes', tab.value.logicalId)).title, 'Old');
});

test('bounded hot cache never grows with N across 20,000 created and loaded items', async () => {
    const total = 20000;
    const session = {
        sessionId: 'large-session', name: 'Large', createdAt: 1, updatedAt: 1, lastActiveLogicalId: null,
        lastBoundWindowId: null, logicalTabCount: total, rootItemCount: total, revision: 1
    };
    const { repo, driver } = await createHarness({
        cacheSize: 16,
        createUuid: createUuidFactory('cache'),
        clock: createClock(1),
        beforeInit: async d => {
            await seedRawSession(d, session);
            await d.runTransaction(['nodes'], 'readwrite', tx => {
                for (let index = 0; index < total; index += 1) {
                    tx.put('nodes', {
                        logicalId: `large-${index}`,
                        sessionId: session.sessionId,
                        kind: 'tab',
                        containerId: session.sessionId,
                        label: (index + 1) * 1048576,
                        revision: 1,
                        url: `https://cache.test/${index}`,
                        title: `Cache ${index}`,
                        createdAt: 1,
                        updatedAt: 1
                    });
                }
            });
        }
    });
    const stored = await driver.readAll('nodes');
    assert.equal(stored.length, total);
    for (const node of stored) {
        const loaded = await repo.getNode(node.logicalId);
        assert.equal(loaded.logicalId, node.logicalId);
    }
    const statsAfterLoad = repo.getCacheStats();
    assert.ok(statsAfterLoad.nodeCacheSize <= 16, `node cache bounded after loading: ${statsAfterLoad.nodeCacheSize}`);
    assert.ok(statsAfterLoad.containerSummaryCount <= 16, `summary cache bounded after loading: ${statsAfterLoad.containerSummaryCount}`);
    // Also exercise the create path while the preloaded N records remain in the store.
    for (let index = 0; index < 20; index += 1) {
        const receipt = await repo.createTab({
            sessionId: session.sessionId,
            containerId: session.sessionId,
            url: `https://cache.test/new-${index}`,
            title: `New ${index}`
        });
        await receipt.materialized;
    }
    const statsAfterCreate = repo.getCacheStats();
    assert.ok(statsAfterCreate.nodeCacheSize <= 16);
    assert.ok(statsAfterCreate.containerSummaryCount <= 16);
    assert.equal((await repo.getSession(session.sessionId)).logicalTabCount, total + 20);
    assert.equal((await driver.readAll('nodes')).length, total + 20);
});

test('native placement examples integrate with repository ordering semantics', async () => {
    const { repo } = await createHarness({ createUuid: createUuidFactory('place') });
    const session = await createSessionAndFlush(repo, 'Placement');
    // Giraffe/bird/dog/fish/cat saved order; live giraffe, dog, cat; move cat after giraffe => [giraffe, cat, bird, dog, fish].
    const giraffe = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://giraffe', title: 'Giraffe' });
    await giraffe.materialized;
    const bird = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://bird', title: 'Bird' });
    await bird.materialized;
    const dog = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://dog', title: 'Dog' });
    await dog.materialized;
    const fish = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://fish', title: 'Fish' });
    await fish.materialized;
    const cat = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://cat', title: 'Cat' });
    await cat.materialized;
    const liveMap = new Map([
        [1, giraffe.value.logicalId],
        [2, dog.value.logicalId],
        [3, cat.value.logicalId]
    ]);
    const windowTabs = [
        { id: 1, index: 0, groupId: -1, url: 'https://giraffe' },
        { id: 3, index: 1, groupId: -1, url: 'https://cat' },
        { id: 2, index: 2, groupId: -1, url: 'https://dog' }
    ];
    const placement = await resolveNativePlacement({
        nativeTab: windowTabs[1],
        windowTabs,
        sessionId: session.sessionId,
        getNode: id => repo.getNode(id),
        getGroupNode: id => repo.getNode(id),
        liveByNativeTabId: liveMap,
        liveGroupLinks: new Map()
    });
    assert.deepEqual(placement, { containerId: session.sessionId, anchorLogicalId: giraffe.value.logicalId, relation: 'after' });
    const move = await repo.moveNodes([cat.value.logicalId], placement.containerId, placement);
    await move.materialized;
    assert.deepEqual(await orderedIds(repo, session.sessionId), [
        giraffe.value.logicalId, cat.value.logicalId, bird.value.logicalId, dog.value.logicalId, fish.value.logicalId
    ]);

    // Saved suffix inside a group: [A(live), S(saved)] + X after A => [A, X, S].
    const group = await repo.createGroup({ sessionId: session.sessionId, containerId: session.sessionId, name: 'Group', color: 'blue' });
    await group.materialized;
    const a = await repo.createTab({ sessionId: session.sessionId, containerId: group.value.logicalId, url: 'https://a', title: 'A' });
    await a.materialized;
    const saved = await repo.createTab({ sessionId: session.sessionId, containerId: group.value.logicalId, url: 'https://s', title: 'S' });
    await saved.materialized;
    const groupLinks = new Map([[`${session.sessionId}:7`, group.value.logicalId]]);
    const groupedPlacement = await resolveNativePlacement({
        nativeTab: { id: 30, index: 1, groupId: 7, windowId: 1 },
        windowTabs: [
            { id: 20, index: 0, groupId: 7, windowId: 1 },
            { id: 30, index: 1, groupId: 7, windowId: 1 }
        ],
        sessionId: session.sessionId,
        getNode: id => repo.getNode(id),
        getGroupNode: id => repo.getNode(id),
        liveByNativeTabId: new Map([[20, a.value.logicalId]]),
        liveGroupLinks: new Map([[`1:7`, group.value.logicalId]])
    });
    assert.deepEqual(groupedPlacement, { containerId: group.value.logicalId, anchorLogicalId: a.value.logicalId, relation: 'after' });
    const createdX = await repo.createTab({
        sessionId: session.sessionId,
        containerId: groupedPlacement.containerId,
        url: 'https://x',
        title: 'X',
        anchorLogicalId: groupedPlacement.anchorLogicalId,
        relation: groupedPlacement.relation
    });
    await createdX.materialized;
    assert.deepEqual(await orderedIds(repo, group.value.logicalId), [a.value.logicalId, createdX.value.logicalId, saved.value.logicalId]);

    // Right fallback with saved prefix: [S(saved), A(live), B(saved)] + X before A => [S, X, A, B].
    const prefixSession = await createSessionAndFlush(repo, 'Prefix');
    const s = await repo.createTab({ sessionId: prefixSession.sessionId, containerId: prefixSession.sessionId, url: 'https://s2', title: 'S2' });
    await s.materialized;
    const liveA = await repo.createTab({ sessionId: prefixSession.sessionId, containerId: prefixSession.sessionId, url: 'https://a2', title: 'A2' });
    await liveA.materialized;
    const b = await repo.createTab({ sessionId: prefixSession.sessionId, containerId: prefixSession.sessionId, url: 'https://b2', title: 'B2' });
    await b.materialized;
    const rightPlacement = await resolveNativePlacement({
        nativeTab: { id: 41, index: 0, groupId: -1, windowId: 2 },
        windowTabs: [
            { id: 41, index: 0, groupId: -1, windowId: 2 },
            { id: 40, index: 1, groupId: -1, windowId: 2 }
        ],
        sessionId: prefixSession.sessionId,
        getNode: id => repo.getNode(id),
        getGroupNode: id => repo.getNode(id),
        liveByNativeTabId: new Map([[40, liveA.value.logicalId]]),
        liveGroupLinks: new Map()
    });
    assert.deepEqual(rightPlacement, { containerId: prefixSession.sessionId, anchorLogicalId: liveA.value.logicalId, relation: 'before' });
    const createdBefore = await repo.createTab({
        sessionId: prefixSession.sessionId,
        containerId: rightPlacement.containerId,
        url: 'https://x2',
        title: 'X2',
        anchorLogicalId: rightPlacement.anchorLogicalId,
        relation: rightPlacement.relation
    });
    await createdBefore.materialized;
    assert.deepEqual(await orderedIds(repo, prefixSession.sessionId), [
        s.value.logicalId, createdBefore.value.logicalId, liveA.value.logicalId, b.value.logicalId
    ]);

    // Group boundary: ungrouped X after a live member of G goes after G's root group node, before later saved root items.
    const boundaryGroup = await repo.createGroup({ sessionId: prefixSession.sessionId, containerId: prefixSession.sessionId, name: 'Boundary', color: 'green' });
    await boundaryGroup.materialized;
    const member = await repo.createTab({ sessionId: prefixSession.sessionId, containerId: boundaryGroup.value.logicalId, url: 'https://member', title: 'Member' });
    await member.materialized;
    const laterSaved = await repo.createTab({ sessionId: prefixSession.sessionId, containerId: prefixSession.sessionId, url: 'https://later', title: 'Later' });
    await laterSaved.materialized;
    const boundaryPlacement = await resolveNativePlacement({
        nativeTab: { id: 61, index: 1, groupId: -1, windowId: 3 },
        windowTabs: [
            { id: 60, index: 0, groupId: 9, windowId: 3 },
            { id: 61, index: 1, groupId: -1, windowId: 3 }
        ],
        sessionId: prefixSession.sessionId,
        getNode: id => repo.getNode(id),
        getGroupNode: id => repo.getNode(id),
        liveByNativeTabId: new Map([[60, member.value.logicalId]]),
        liveGroupLinks: new Map([[`3:9`, boundaryGroup.value.logicalId]])
    });
    assert.deepEqual(boundaryPlacement, { containerId: prefixSession.sessionId, anchorLogicalId: boundaryGroup.value.logicalId, relation: 'after' });
    const boundaryX = await repo.createTab({
        sessionId: prefixSession.sessionId,
        containerId: boundaryPlacement.containerId,
        url: 'https://boundary-x',
        title: 'Boundary X',
        anchorLogicalId: boundaryPlacement.anchorLogicalId,
        relation: boundaryPlacement.relation
    });
    await boundaryX.materialized;
    const rootOrder = await orderedIds(repo, prefixSession.sessionId);
    assert.ok(rootOrder.indexOf(boundaryGroup.value.logicalId) < rootOrder.indexOf(boundaryX.value.logicalId));
    assert.ok(rootOrder.indexOf(boundaryX.value.logicalId) < rootOrder.indexOf(laterSaved.value.logicalId));
    assert.equal((await repo.getNode(boundaryX.value.logicalId)).containerId, prefixSession.sessionId);
    assert.deepEqual(await orderedIds(repo, boundaryGroup.value.logicalId), [member.value.logicalId]);
});

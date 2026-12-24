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

const armTransactionGate = (driver, predicate) => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let signalEntered;
    const entered = new Promise(resolve => { signalEntered = resolve; });
    let triggered = false;
    const previous = driver.beforeTransaction;
    driver.beforeTransaction = async info => {
        if (previous) await previous(info);
        if (!triggered && predicate(info)) {
            triggered = true;
            signalEntered(info);
            await gate;
        }
    };
    return {
        entered,
        release,
        get triggered() { return triggered; },
        clear() { driver.beforeTransaction = previous; }
    };
};

const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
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

    assert.deepEqual(result.replacedLogicalIds, [], 'first import replaces no prior session nodes');
    const secondImport = await repo.importBookmarkPlan(plan);
    assert.equal(secondImport.sessionId, result.sessionId);
    assert.equal(secondImport.nodeCount, result.nodeCount);
    assert.deepEqual(
        [...secondImport.replacedLogicalIds].sort(),
        [...plan.groupNodes, ...plan.tabNodes].map(node => node.logicalId).sort()
    );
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

test('C1 upsert-to-delete tombstone keeps parentBookmarkId and upserts adopt existing shadowLink bookmarkId', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('c1') });
    const session = await createSessionAndFlush(repo, 'C1');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://c1.test', title: 'Tab C1' });
    await tab.materialized;
    await driver.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
        tx.put('shadowLinks', {
            bookmarkId: 'bm-tab',
            logicalId: tab.value.logicalId,
            kind: 'tab',
            baseTitle: 'Tab C1',
            baseUrl: 'https://c1.test',
            baseParentBookmarkId: 'bm-session',
            lastExportedRevision: 1,
            updatedAt: 1
        });
        tx.put('exportOutbox', {
            logicalId: tab.value.logicalId,
            seq: 5,
            operation: 'upsert',
            nodeKind: 'tab',
            bookmarkId: 'bm-tab',
            dirtyContent: true,
            dirtyPosition: true,
            dirtyGroupMeta: false,
            anchorLogicalId: null,
            positionRelation: null,
            tombstone: null,
            revision: 1
        });
    });
    const deletion = await repo.deleteNodes([tab.value.logicalId]);
    await deletion.materialized;
    const tombstoneRow = await driver.read('exportOutbox', tab.value.logicalId);
    assert.equal(tombstoneRow.operation, 'delete');
    assert.equal(tombstoneRow.bookmarkId, 'bm-tab');
    assert.equal(tombstoneRow.tombstone.parentBookmarkId, 'bm-session');
    assert.equal(tombstoneRow.tombstone.title, 'Tab C1');
    assert.equal(tombstoneRow.tombstone.url, 'https://c1.test');

    const secondTab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://c1b.test', title: 'Tab C1b' });
    await secondTab.materialized;
    await driver.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
        tx.put('shadowLinks', {
            bookmarkId: 'bm-tab-2',
            logicalId: secondTab.value.logicalId,
            kind: 'tab',
            baseTitle: 'Tab C1b',
            baseUrl: 'https://c1b.test',
            baseParentBookmarkId: 'bm-session',
            lastExportedRevision: 1,
            updatedAt: 1
        });
        tx.put('exportOutbox', {
            logicalId: secondTab.value.logicalId,
            seq: 6,
            operation: 'upsert',
            nodeKind: 'tab',
            bookmarkId: null,
            dirtyContent: false,
            dirtyPosition: true,
            dirtyGroupMeta: false,
            anchorLogicalId: null,
            positionRelation: null,
            tombstone: null,
            revision: 1
        });
    });
    const update = await repo.updateTabMetadata(secondTab.value.logicalId, { title: 'Tab C1b updated', url: 'https://c1b.test/new' });
    await update.materialized;
    const upsertRow = await driver.read('exportOutbox', secondTab.value.logicalId);
    assert.equal(upsertRow.bookmarkId, 'bm-tab-2', 'upsert rows adopt bookmarkId from existing shadowLinks');
});

test('C2 external journal failure recovers committed cache before rejection without unhandled rejections', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('c2') });
    const session = await createSessionAndFlush(repo, 'C2');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://old.test', title: 'Old' });
    await tab.materialized;
    await repo.attachLive({ nativeTabId: 71, windowId: 1, url: 'https://old.test', title: 'Old', index: 0 }, tab.value.logicalId);
    await flush(repo);
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    const unhandled = [];
    const handler = reason => unhandled.push(reason);
    process.on('unhandledRejection', handler);
    try {
        driver.failNextTransaction('injected journal failure', info => info.mode === 'readwrite' && info.storeNames.includes('opJournal'));
        await assert.rejects(
            () => repo.applyExternalTabMetadata(tab.value.logicalId, { title: 'New', url: 'https://new.test' }),
            /injected journal failure/
        );
        const immediateNode = await repo.getNode(tab.value.logicalId);
        assert.equal(immediateNode.title, 'Old', 'cache is recovered before the rejection reaches the caller');
        assert.equal(immediateNode.url, 'https://old.test');
        assert.equal((await driver.read('nodes', tab.value.logicalId)).title, 'Old');
        assert.equal((await driver.read('liveLinks', 71)).lastPersistedTitle, 'Old');
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(unhandled.length, 0, 'unused durable barrier must never produce unhandledRejection');
        const corrective = events.find(event => event.type === 'node-upsert'
            && event.logicalId === tab.value.logicalId
            && event.durabilityState === 'committed');
        assert.ok(corrective, 'a committed corrective node-upsert event must be emitted after recovery');
        assert.equal(corrective.revision, 1);
        assert.equal(corrective.node.title, 'Old');
        assert.equal(corrective.corrective, true);
    } finally {
        process.off('unhandledRejection', handler);
    }
});

test('C2 multi-chunk journal failure plus later queued write reject only after recovery with no unhandled rejections', async () => {
    const seededNodes = Array.from({ length: 120 }, (_, index) => ({
        logicalId: `multi-node-${String(index).padStart(3, '0')}`,
        sessionId: 'multi-session',
        kind: 'tab',
        containerId: 'multi-session',
        label: (index + 1) * 1048576,
        revision: 3,
        url: `https://multi.test/${index}`,
        title: `Multi ${index}`
    }));
    const { repo, driver } = await createHarness({
        createUuid: createUuidFactory('multi-new'),
        beforeInit: async d => {
            await seedRawSession(d, {
                sessionId: 'multi-session', name: 'Multi', createdAt: 1, updatedAt: 1, lastActiveLogicalId: null,
                lastBoundWindowId: null, logicalTabCount: 120, rootItemCount: 120, revision: 1
            });
            await seedRawNodes(d, seededNodes);
        }
    });
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    const unhandled = [];
    const handler = reason => unhandled.push(reason);
    process.on('unhandledRejection', handler);
    try {
        driver.failNextTransaction('multi chunk journal failure', info => info.mode === 'readwrite' && info.storeNames.includes('opJournal'));
        const deletionPromise = repo.deleteSession('multi-session');
        const laterPromise = repo.createTab({
            sessionId: 'multi-session',
            containerId: 'multi-session',
            url: 'https://later.test',
            title: 'Later'
        });
        const [deletionError, laterError] = await Promise.all([
            deletionPromise.then(() => null, error => error),
            laterPromise.then(() => null, error => error)
        ]);
        assert.ok(deletionError instanceof Error);
        assert.match(deletionError.message, /multi chunk journal failure/);
        assert.ok(laterError instanceof Error, 'later queued operation must reject after terminal journal failure');
        // Recovery has completed before either rejection surfaced.
        assert.equal((await repo.getSession('multi-session')).name, 'Multi');
        assert.equal((await repo.getNode(seededNodes[0].logicalId)).title, 'Multi 0');
        assert.equal((await driver.readAll('nodes')).length, 120);
        await flushMicrotasks();
        assert.equal(unhandled.length, 0);
        assert.ok(events.some(event => event.type === 'node-upsert'
            && event.logicalId === seededNodes[0].logicalId
            && event.durabilityState === 'committed'
            && event.revision === 3));
        assert.ok(events.some(event => event.type === 'session-meta'
            && event.sessionId === 'multi-session'
            && event.durabilityState === 'committed'));
    } finally {
        process.off('unhandledRejection', handler);
    }
});

test('I1 reloadCacheFromStore waits for pending journal materialization so concurrent labels stay unique', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('reload') });
    const session = await createSessionAndFlush(repo, 'Reload');
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('opJournal'));
    try {
        const r1 = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://r1.test', title: 'R1' });
        await gate.entered;
        let reloadResolved = false;
        const reloadPromise = repo.reloadCacheFromStore().then(() => { reloadResolved = true; });
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(reloadResolved, false, 'reload must wait until pending journal writes materialize');
        assert.equal((await repo.getNode(r1.value.logicalId)).label, r1.value.label, 'optimistic cache label remains visible while reload waits');
        gate.release();
        gate.clear();
        await reloadPromise;
        await r1.materialized;
        const r2 = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://r2.test', title: 'R2' });
        await r2.materialized;
        assert.notEqual(r1.value.label, r2.value.label, 'second label must not collide with the materialized first label');
        const stored = await driver.readAll('nodes');
        assert.equal(stored.length, 2);
        assert.equal(new Set(stored.map(node => node.label)).size, 2);
    } finally {
        gate.clear();
    }
});

test('I2 importBookmarkPlan cleanup failure reloads committed caches for nodes and liveLinks batches', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('i2') });
    const children = Array.from({ length: 250 }, (_, index) => ({
        id: `i2-bm-${index}`,
        title: `Imported ${index}`,
        url: `https://imported.test/${index}`
    }));
    const plan = buildSessionImportPlan({ id: 'i2-root', title: 'Imported Large', children }, {
        createUuid: createUuidFactory('replaced')
    });
    const sessionId = plan.sessionPlan.sessionId;
    const firstId = plan.tabNodes[0].logicalId;
    const lastId = plan.tabNodes[249].logicalId;
    const unhandled = [];
    const handler = reason => unhandled.push(reason);
    process.on('unhandledRejection', handler);
    try {
        const firstImport = await repo.importBookmarkPlan(plan);
        assert.equal(firstImport.nodeCount, 250);
        assert.equal((await repo.getNode(firstId)).title, 'Imported 0', 'caches a node from the successful import');
        assert.equal((await repo.getNode(lastId)).title, 'Imported 249');

        driver.failNextTransaction('nodes cleanup second batch failed', info => {
            if (info.mode !== 'readwrite' || info.storeNames.length !== 1 || info.storeNames[0] !== 'nodes') return false;
            return info.operations.filter(operation => operation.store === 'nodes' && operation.op === 'delete').length === 50;
        });
        await assert.rejects(() => repo.importBookmarkPlan(plan), /nodes cleanup second batch failed/);
        assert.equal(await repo.getSession(sessionId), null, 'session delete committed before the failed batch must be reflected after rejection');
        assert.equal(await repo.getNode(firstId), null, 'cached node deleted in the first cleanup batch must not remain stale');
        const remaining = (await driver.readAll('nodes')).filter(node => node.sessionId === sessionId);
        assert.equal(remaining.length, 50);
        const reloadedRemaining = await repo.getNode(remaining[0].logicalId);
        assert.equal(reloadedRemaining.logicalId, remaining[0].logicalId, 'non-deleted nodes reload from committed store');
        assert.equal(reloadedRemaining.title, remaining[0].title);
        await flushMicrotasks();
        assert.equal(unhandled.length, 0);

        const retry = await repo.importBookmarkPlan(plan);
        assert.equal(retry.nodeCount, 250);
        assert.equal(retry.replacedLogicalIds.length, 50);

        const liveRows = plan.tabNodes.map((node, index) => ({
            nativeTabId: 5000 + index,
            logicalId: node.logicalId,
            sessionId,
            windowId: 1,
            nativeGroupId: -1,
            lastKnownUrl: node.url,
            lastKnownTitle: node.title,
            lastKnownIndex: index,
            lastPersistedUrl: node.url,
            lastPersistedTitle: node.title,
            unmountPending: false,
            updatedAt: 1
        }));
        await driver.runTransaction(['liveLinks'], 'readwrite', tx => {
            for (const link of liveRows) tx.put('liveLinks', link);
        });
        await repo.reloadCacheFromStore();
        assert.equal((await repo.getNode(firstId)).title, 'Imported 0');
        assert.equal((await repo.getLiveLinksForLogical(firstId)).length, 1);
        assert.equal((await repo.getLiveLinksForLogical(lastId)).length, 1);

        driver.failNextTransaction('liveLinks cleanup second batch failed', info => {
            if (info.mode !== 'readwrite' || info.storeNames.length !== 1 || info.storeNames[0] !== 'liveLinks') return false;
            return info.operations.filter(operation => operation.store === 'liveLinks' && operation.op === 'delete').length === 50;
        });
        await assert.rejects(() => repo.importBookmarkPlan(plan), /liveLinks cleanup second batch failed/);
        assert.equal(await repo.getSession(sessionId), null);
        assert.equal(await repo.getNode(firstId), null, 'all nodes deleted before liveLinks failure must not stay cached');
        assert.deepEqual(await repo.getLiveLinksForLogical(firstId), [], 'deleted live link removed from live maps');
        assert.equal((await repo.getLiveLinksForLogical(lastId)).length, 1, 'remaining liveLinks reloaded from committed store');
        await flushMicrotasks();
        assert.equal(unhandled.length, 0);

        const finalRetry = await repo.importBookmarkPlan(plan);
        assert.equal(finalRetry.nodeCount, 250);
        assert.equal((await driver.readAll('liveLinks')).filter(link => link.sessionId === sessionId).length, 0);
        assert.equal((await repo.getLiveLinksForLogical(lastId)).length, 0);
    } finally {
        process.off('unhandledRejection', handler);
    }
});

test('I3 cold detachLive and replaceLiveLinks emit live-change with captured revision and sessionId', async () => {
    const session = {
        sessionId: 'cold-session', name: 'Cold', createdAt: 1, updatedAt: 1, lastActiveLogicalId: null,
        lastBoundWindowId: null, logicalTabCount: 1, rootItemCount: 1, revision: 1
    };
    const coldNode = {
        logicalId: 'cold-node', sessionId: 'cold-session', kind: 'tab', containerId: 'cold-session',
        label: 10, revision: 7, url: 'https://cold.test', title: 'Cold node', createdAt: 1, updatedAt: 1
    };
    const coldLink = {
        nativeTabId: 55,
        logicalId: 'cold-node',
        sessionId: 'cold-session',
        windowId: 1,
        nativeGroupId: -1,
        lastKnownUrl: 'https://cold.test',
        lastKnownTitle: 'Cold node',
        lastKnownIndex: 0,
        lastPersistedUrl: 'https://cold.test',
        lastPersistedTitle: 'Cold node',
        unmountPending: false,
        updatedAt: 1
    };
    const { repo, driver } = await createHarness({
        beforeInit: async d => {
            await seedRawSession(d, session);
            await seedRawNodes(d, [coldNode]);
            await d.runTransaction(['liveLinks'], 'readwrite', tx => {
                tx.put('liveLinks', coldLink);
            });
        }
    });
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    // Node is intentionally uncached after init: only sessions and liveLinks are loaded eagerly.
    const detach = await repo.detachLive(55, { expectedLogicalId: 'cold-node' });
    await detach.materialized;
    const detachEvent = events.find(event => event.type === 'live-change' && event.logicalId === 'cold-node');
    assert.ok(detachEvent);
    assert.equal(detachEvent.revision, 7);
    assert.equal(detachEvent.sessionId, 'cold-session');
    assert.deepEqual(detachEvent.liveTabIds, []);

    await driver.runTransaction(['liveLinks'], 'readwrite', tx => {
        tx.put('liveLinks', { ...coldLink, nativeTabId: 66 });
    });
    await repo.reloadCacheFromStore();
    events.length = 0;
    const replace = await repo.replaceLiveLinks([]);
    await replace.materialized;
    const replaceEvent = events.find(event => event.type === 'live-change' && event.logicalId === 'cold-node');
    assert.ok(replaceEvent);
    assert.equal(replaceEvent.revision, 7);
    assert.equal(replaceEvent.sessionId, 'cold-session');
    assert.deepEqual(replaceEvent.liveTabIds, []);
});

test('I4 cross-session group move chunks journal writes below the bound and leaves child outbox clean', async () => {
    const childCount = 250;
    const sessionOne = {
        sessionId: 'move-s1', name: 'Move S1', createdAt: 1, updatedAt: 1, lastActiveLogicalId: null,
        lastBoundWindowId: null, logicalTabCount: childCount, rootItemCount: 1, revision: 1
    };
    const sessionTwo = {
        sessionId: 'move-s2', name: 'Move S2', createdAt: 1, updatedAt: 1, lastActiveLogicalId: null,
        lastBoundWindowId: null, logicalTabCount: 0, rootItemCount: 0, revision: 1
    };
    const groupNode = {
        logicalId: 'move-group', sessionId: 'move-s1', kind: 'group', containerId: 'move-s1',
        label: 1048576, revision: 1, name: 'Move Group', color: 'blue',
        childCount, logicalTabCount: childCount
    };
    const children = Array.from({ length: childCount }, (_, index) => ({
        logicalId: `move-child-${String(index).padStart(3, '0')}`,
        sessionId: 'move-s1',
        kind: 'tab',
        containerId: 'move-group',
        label: (index + 1) * 1048576,
        revision: 3,
        url: `https://move.test/${index}`,
        title: `Move child ${index}`,
        createdAt: 1,
        updatedAt: 1
    }));
    const { repo, driver } = await createHarness({
        beforeInit: async d => {
            await seedRawSession(d, sessionOne);
            await seedRawSession(d, sessionTwo);
            await seedRawNodes(d, [groupNode, ...children]);
        }
    });
    const gate = armTransactionGate(driver, info =>
        info.mode === 'readwrite'
        && info.storeNames.includes('nodes')
        && info.storeNames.includes('opJournal')
        && info.storeNames.includes('meta'));
    try {
        const movePromise = repo.moveNodes(['move-group'], 'move-s2', { endOfContainer: true });
        await gate.entered;
        const journalRows = await driver.readAll('opJournal');
        assert.ok(journalRows.length > 1, 'large descendant update must be split into multiple ordered journal rows');
        const maxWrites = Math.max(...journalRows.map(row => row.writes.length));
        assert.ok(maxWrites <= 100, `each journal entry must stay within the 100-write chunk bound, got ${maxWrites}`);
        assert.ok(journalRows[0].writes.some(write => write.store === 'nodes' && write.key === 'move-group'), 'moved group write is in the first chunk');
        const childOutboxWrites = journalRows.flatMap(row => row.writes)
            .filter(write => write.store === 'exportOutbox' && write.key !== 'move-group');
        assert.deepEqual(childOutboxWrites, [], 'descendant sessionId-only updates must not emit child outbox flags');
        gate.release();
        gate.clear();
        const receipt = await movePromise;
        await receipt.materialized;
    } finally {
        gate.clear();
    }
    const storedNodes = await driver.readAll('nodes');
    const storedGroup = storedNodes.find(node => node.logicalId === 'move-group');
    assert.equal(storedGroup.sessionId, 'move-s2');
    assert.equal(storedGroup.revision, 2);
    assert.equal(storedGroup.childCount, childCount);
    for (const child of children) {
        const stored = storedNodes.find(node => node.logicalId === child.logicalId);
        assert.equal(stored.sessionId, 'move-s2');
        assert.equal(stored.revision, 3, 'descendant internal session update keeps its domain revision');
    }
    assert.equal((await repo.getNode('move-child-249')).sessionId, 'move-s2');
    const outbox = await driver.readAll('exportOutbox');
    assert.deepEqual(outbox.map(row => row.logicalId), ['move-group']);
    assert.equal(outbox[0].dirtyPosition, true);
    const movedFrom = await repo.getSession('move-s1');
    const movedTo = await repo.getSession('move-s2');
    assert.equal(movedFrom.rootItemCount, 0);
    assert.equal(movedFrom.logicalTabCount, 0);
    assert.equal(movedTo.rootItemCount, 1);
    assert.equal(movedTo.logicalTabCount, childCount);
});

test('M1 UUID collision guard retries existing IDs and fails explicitly after ten collisions without writing', async () => {
    const seededSession = {
        sessionId: 'fixed-session', name: 'Seed', createdAt: 1, updatedAt: 1, lastActiveLogicalId: null,
        lastBoundWindowId: null, logicalTabCount: 1, rootItemCount: 1, revision: 1
    };
    const seededNode = {
        logicalId: 'fixed-node', sessionId: 'fixed-session', kind: 'tab', containerId: 'fixed-session',
        label: 1048576, revision: 1, url: 'https://fixed.test', title: 'Original fixed title', createdAt: 1, updatedAt: 1
    };
    const seed = async d => {
        await seedRawSession(d, seededSession);
        await seedRawNodes(d, [seededNode]);
    };
    const queue = ['fixed-node', 'fresh-node'];
    const { repo } = await createHarness({
        createUuid: () => (queue.length > 0 ? queue.shift() : 'unexpected-extra-id'),
        beforeInit: seed
    });
    const created = await repo.createTab({
        sessionId: 'fixed-session',
        containerId: 'fixed-session',
        url: 'https://fresh.test',
        title: 'Fresh tab'
    });
    await created.materialized;
    assert.equal(created.value.logicalId, 'fresh-node', 'colliding UUID must be retried before creating');
    const original = await repo.getNode('fixed-node');
    assert.equal(original.title, 'Original fixed title');
    assert.equal(original.revision, 1);
    assert.equal((await repo.getNode('fresh-node')).title, 'Fresh tab');

    const sessionQueue = ['fixed-session', 'fresh-session'];
    const { repo: sessionRepo } = await createHarness({
        createUuid: () => (sessionQueue.length > 0 ? sessionQueue.shift() : 'unexpected-extra-session'),
        beforeInit: seed
    });
    const createdSession = await sessionRepo.createSession({ name: 'Fresh session' });
    await createdSession.materialized;
    assert.equal(createdSession.value.sessionId, 'fresh-session');
    assert.equal((await sessionRepo.getSession('fixed-session')).name, 'Seed');

    let collisionAttempts = 0;
    const { repo: stuckRepo, driver: stuckDriver, pipeline: stuckPipeline } = await createHarness({
        createUuid: () => {
            collisionAttempts += 1;
            return 'fixed-node';
        },
        beforeInit: seed
    });
    await assert.rejects(
        () => stuckRepo.createTab({
            sessionId: 'fixed-session',
            containerId: 'fixed-session',
            url: 'https://never.test',
            title: 'Never written'
        }),
        /collision/i
    );
    assert.equal(collisionAttempts, 10, 'UUID generation retries must be bounded to ten attempts');
    assert.equal((await stuckDriver.readAll('nodes')).length, 1);
    assert.equal((await stuckDriver.read('nodes', 'fixed-node')).title, 'Original fixed title');
    assert.equal(await stuckDriver.read('exportOutbox', 'fixed-node'), undefined);
    assert.equal(stuckPipeline.getPendingCount(), 0);
    assert.equal(stuckPipeline.getHealth().terminalError, null);
});

test('M2 live map getters expose dynamic read-only views that reject mutation and feed live placement', async () => {
    const { repo } = await createHarness({ createUuid: createUuidFactory('m2') });
    const session = await createSessionAndFlush(repo, 'LiveViews');
    const tabA = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://m2a.test', title: 'A' });
    await tabA.materialized;
    const tabB = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://m2b.test', title: 'B' });
    await tabB.materialized;

    const nativeView = repo.liveByNativeTabId;
    const logicalView = repo.liveByLogicalId;
    assert.ok(nativeView instanceof Map, 'live native view remains usable by live placement Map detection');
    assert.throws(() => nativeView.set(5, 'hijack'), TypeError);
    assert.throws(() => nativeView.delete(5), TypeError);
    assert.throws(() => nativeView.clear(), TypeError);
    assert.throws(() => logicalView.set('hijack', new Set()), TypeError);
    assert.throws(() => logicalView.delete(tabA.value.logicalId), TypeError);
    assert.throws(() => logicalView.clear(), TypeError);

    const attachA = await repo.attachLive({ nativeTabId: 5, windowId: 1, url: 'https://m2a.test', title: 'A', index: 0 }, tabA.value.logicalId);
    await attachA.materialized;
    assert.equal(nativeView.get(5), tabA.value.logicalId, 'previously captured view reflects later internal mutations');
    assert.equal(nativeView.size, 1);
    assert.deepEqual([...nativeView.keys()], [5]);
    assert.deepEqual([...nativeView.values()], [tabA.value.logicalId]);
    assert.deepEqual([...nativeView.entries()], [[5, tabA.value.logicalId]]);
    assert.deepEqual([...nativeView], [[5, tabA.value.logicalId]]);
    const forEachRows = [];
    nativeView.forEach((value, key, map) => forEachRows.push([key, value, map === nativeView]));
    assert.deepEqual(forEachRows, [[5, tabA.value.logicalId, true]]);
    assert.equal(nativeView.has(5), true);
    const logicalSet = logicalView.get(tabA.value.logicalId);
    assert.ok(logicalSet instanceof Set);
    assert.equal(logicalSet.has(5), true);
    assert.equal(logicalSet.size, 1);
    assert.throws(() => logicalSet.add(99), TypeError);
    assert.throws(() => logicalSet.delete(5), TypeError);
    assert.throws(() => logicalSet.clear(), TypeError);
    assert.equal(logicalView.has(tabA.value.logicalId), true);

    const attachB = await repo.attachLive({ nativeTabId: 6, windowId: 1, url: 'https://m2b.test', title: 'B', index: 1 }, tabB.value.logicalId);
    await attachB.materialized;
    const placement = await resolveNativePlacement({
        nativeTab: { id: 7, index: 2, groupId: -1, windowId: 1 },
        windowTabs: [
            { id: 6, index: 1, groupId: -1, windowId: 1 },
            { id: 7, index: 2, groupId: -1, windowId: 1 }
        ],
        sessionId: session.sessionId,
        getNode: id => repo.getNode(id),
        getGroupNode: id => repo.getNode(id),
        liveByNativeTabId: repo.liveByNativeTabId,
        liveGroupLinks: new Map()
    });
    assert.deepEqual(placement, { containerId: session.sessionId, anchorLogicalId: tabB.value.logicalId, relation: 'after' });

    const detachB = await repo.detachLive(6);
    await detachB.materialized;
    assert.equal(nativeView.has(6), false, 'dynamic view drops removed live mappings');
    assert.equal(logicalView.has(tabB.value.logicalId), false);
});

test('native group link convenience upserts, reads and deletes through pipeline write sets', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('ngl') });
    const first = await repo.upsertNativeGroupLink({
        windowId: 1,
        nativeGroupId: 7,
        sessionId: 'session-a',
        logicalGroupId: 'group-a',
        updatedAt: 111
    });
    assert.ok(first.seq > 0);
    await first.materialized;
    await repo.upsertNativeGroupLink({
        windowId: 1,
        nativeGroupId: 3,
        sessionId: 'session-a',
        logicalGroupId: 'group-b',
        updatedAt: 222
    });
    await repo.upsertNativeGroupLink({
        windowId: 2,
        nativeGroupId: 9,
        sessionId: 'session-b',
        logicalGroupId: 'group-c',
        updatedAt: 333
    });
    const windowOneLinks = await repo.getNativeGroupLinks(1);
    assert.deepEqual(windowOneLinks.map(link => link.nativeGroupId), [3, 7]);
    assert.equal(windowOneLinks[1].logicalGroupId, 'group-a');
    assert.equal((await repo.getNativeGroupLinks(2)).length, 1);
    assert.equal((await driver.read('nativeGroupLinks', [1, 7])).logicalGroupId, 'group-a');

    const deletion = await repo.deleteNativeGroupLink(1, 7);
    await deletion.materialized;
    assert.equal(await driver.read('nativeGroupLinks', [1, 7]), undefined);
    assert.deepEqual((await repo.getNativeGroupLinks(1)).map(link => link.nativeGroupId), [3]);
    const missingDeletion = await repo.deleteNativeGroupLink(1, 7);
    await missingDeletion.materialized;
    assert.equal(missingDeletion.seq, 0);
});

test('LogicalRepository.runExclusive drains prior writes, pauses materialization, and serializes later mutations', async () => {
    const { repo, driver, pipeline } = await createHarness({ createUuid: createUuidFactory('ex') });
    const session = await createSessionAndFlush(repo, 'Exclusive');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://old-ex.test', title: 'OldEx' });
    await tab.materialized;
    const pendingUpdate = await repo.updateTabMetadata(tab.value.logicalId, {
        url: 'https://pending-ex.test',
        title: 'PendingEx'
    });
    let releaseFn;
    const fnGate = new Promise(resolve => { releaseFn = resolve; });
    let enteredFn;
    const entered = new Promise(resolve => { enteredFn = resolve; });
    let observed = null;
    const exclusivePromise = repo.runExclusive(async () => {
        const committed = await repo.store.read('nodes', tab.value.logicalId);
        const outbox = await repo.store.read('exportOutbox', tab.value.logicalId);
        observed = { title: committed.title, outboxSeq: outbox.seq };
        enteredFn();
        await fnGate;
        return 'exclusive-repo-done';
    });
    await entered;
    assert.equal(observed.title, 'PendingEx', 'prior accepted journal write materializes before the exclusive callback starts');
    assert.ok(observed.outboxSeq > 0);
    let laterResolved = false;
    const laterPromise = repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://later-ex.test',
        title: 'LaterEx'
    }).then(receipt => {
        laterResolved = true;
        return receipt;
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(laterResolved, false, 'later repository mutation waits while the exclusive callback runs');
    assert.equal((await driver.readAll('nodes')).length, 1, 'no repository journal/materialization interleaves during the exclusive callback');
    releaseFn();
    assert.equal(await exclusivePromise, 'exclusive-repo-done');
    const later = await laterPromise;
    await later.materialized;
    await pendingUpdate.materialized;
    assert.equal((await repo.getNode(later.value.logicalId)).title, 'LaterEx');
    assert.equal((await repo.getNode(tab.value.logicalId)).title, 'PendingEx');

    await assert.rejects(
        () => repo.runExclusive(async () => { throw new Error('repo exclusive failure'); }),
        /repo exclusive failure/
    );
    assert.equal(pipeline.getHealth().terminalError, null);
    const afterFailure = await repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://after-ex.test',
        title: 'AfterEx'
    });
    await afterFailure.materialized;
    assert.equal((await repo.getNode(afterFailure.value.logicalId)).title, 'AfterEx');
});

test('getNodesByIds enforces the 500-id bound, omits missing ids and preserves duplicates in input order', async () => {
    const { repo } = await createHarness({ createUuid: createUuidFactory('many') });
    const session = await createSessionAndFlush(repo, 'ManyIds');
    const tabA = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://a.test', title: 'A' });
    await tabA.materialized;
    const tabB = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://b.test', title: 'B' });
    await tabB.materialized;
    const tabC = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://c.test', title: 'C' });
    await tabC.materialized;
    await assert.rejects(
        () => repo.getNodesByIds(Array.from({ length: 501 }, (_, index) => `over-${index}`)),
        RangeError
    );
    const result = await repo.getNodesByIds([
        tabC.value.logicalId,
        'missing-id',
        tabA.value.logicalId,
        tabC.value.logicalId,
        tabB.value.logicalId,
        tabA.value.logicalId
    ]);
    assert.deepEqual(result.map(node => node.logicalId), [
        tabC.value.logicalId,
        tabA.value.logicalId,
        tabC.value.logicalId,
        tabB.value.logicalId,
        tabA.value.logicalId
    ]);
    const exactBound = Array.from({ length: 500 }, (_, index) => `missing-${index}`);
    exactBound[499] = tabB.value.logicalId;
    assert.deepEqual((await repo.getNodesByIds(exactBound)).map(node => node.logicalId), [tabB.value.logicalId]);
    await assert.rejects(() => repo.getNodesByIds('not-an-array'), TypeError);
    await assert.rejects(() => repo.getNodesByIds(['']), TypeError);
});

test('deleteSession success path materializes tombstones for mapped nodes, removes unmapped outbox rows and live links, preserves other sessions and resolves after materialized', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('delsession') });
    const s1 = await createSessionAndFlush(repo, 'Delete S1');
    const s2 = await createSessionAndFlush(repo, 'Delete S2');
    const mapped = await repo.createTab({ sessionId: s1.sessionId, containerId: s1.sessionId, url: 'https://mapped.test', title: 'Mapped' });
    await mapped.materialized;
    const unmapped = await repo.createTab({ sessionId: s1.sessionId, containerId: s1.sessionId, url: 'https://unmapped.test', title: 'Unmapped' });
    await unmapped.materialized;
    const other = await repo.createTab({ sessionId: s2.sessionId, containerId: s2.sessionId, url: 'https://other.test', title: 'Other' });
    await other.materialized;
    await driver.runTransaction(['shadowLinks'], 'readwrite', tx => {
        tx.put('shadowLinks', {
            bookmarkId: 'bm-mapped', logicalId: mapped.value.logicalId, kind: 'tab',
            baseTitle: 'Mapped', baseUrl: 'https://mapped.test', baseParentBookmarkId: 'bm-folder',
            lastExportedRevision: 1, updatedAt: 1
        });
        tx.put('shadowLinks', {
            bookmarkId: 'bm-other', logicalId: other.value.logicalId, kind: 'tab',
            baseTitle: 'Other', baseUrl: 'https://other.test', baseParentBookmarkId: 'bm-other-folder',
            lastExportedRevision: 1, updatedAt: 1
        });
    });
    for (const [nativeTabId, logicalId] of [[201, mapped.value.logicalId], [202, mapped.value.logicalId], [203, other.value.logicalId]]) {
        const attach = await repo.attachLive({ id: nativeTabId, windowId: 1, groupId: -1, url: 'https://live.test', title: 'Live', index: 0 }, logicalId);
        await attach.materialized;
    }
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        // Existing dirty upsert on a mapped node coalesces into a delete tombstone preserving the mapped bookmark ID.
        tx.put('exportOutbox', {
            logicalId: mapped.value.logicalId, seq: 50, operation: 'upsert', nodeKind: 'tab', bookmarkId: 'bm-mapped',
            dirtyContent: true, dirtyPosition: false, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
            tombstone: null, revision: mapped.value.revision
        });
        // Pending upsert on an unmapped node simply disappears because nothing was ever exported.
        tx.put('exportOutbox', {
            logicalId: unmapped.value.logicalId, seq: 51, operation: 'upsert', nodeKind: 'tab', bookmarkId: null,
            dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
            tombstone: null, revision: unmapped.value.revision
        });
        // Other-session outbox row must stay untouched.
        tx.put('exportOutbox', {
            logicalId: other.value.logicalId, seq: 52, operation: 'upsert', nodeKind: 'tab', bookmarkId: 'bm-other',
            dirtyContent: true, dirtyPosition: false, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
            tombstone: null, revision: other.value.revision
        });
    });
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes') && info.storeNames.includes('exportOutbox'));
    let resolved = false;
    const deletion = repo.deleteSession(s1.sessionId).then(() => { resolved = true; });
    await gate.entered;
    await flushMicrotasks();
    assert.equal(resolved, false, 'deleteSession resolves only after its materialization barrier');
    gate.release();
    gate.clear();
    await deletion;
    assert.equal(resolved, true);
    assert.equal(await repo.getSession(s1.sessionId), null);
    assert.equal(await driver.read('nodes', mapped.value.logicalId), undefined);
    assert.equal(await driver.read('nodes', unmapped.value.logicalId), undefined);
    assert.equal(await driver.read('liveLinks', 201), undefined);
    assert.equal(await driver.read('liveLinks', 202), undefined);
    const tombstone = await driver.read('exportOutbox', mapped.value.logicalId);
    assert.equal(tombstone.operation, 'delete');
    assert.equal(tombstone.bookmarkId, 'bm-mapped');
    assert.equal(tombstone.tombstone.title, 'Mapped');
    assert.equal(tombstone.tombstone.url, 'https://mapped.test');
    assert.equal(tombstone.tombstone.parentBookmarkId, 'bm-folder');
    assert.equal(tombstone.revision, mapped.value.revision + 1);
    assert.equal(await driver.read('exportOutbox', unmapped.value.logicalId), undefined, 'unmapped pending upsert removed');
    const others = await driver.read('exportOutbox', other.value.logicalId);
    assert.equal(others.seq, 52);
    assert.equal(others.operation, 'upsert');
    assert.equal((await driver.readAll('nodes')).some(node => node.sessionId === s1.sessionId), false);
    assert.equal((await repo.getNode(other.value.logicalId)).title, 'Other');
    const otherLive = await driver.read('liveLinks', 203);
    assert.equal(otherLive.logicalId, other.value.logicalId);
    assert.equal(otherLive.sessionId, s2.sessionId);
});

test('materialization-stage failure rejects materialized while durable recovery replays the committed journal row', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('matfail') });
    const session = await createSessionAndFlush(repo, 'MaterializeFail');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before.test', title: 'Before' });
    await tab.materialized;
    await flush(repo);
    driver.failNextTransaction('injected materialization failure', info => info.mode === 'readwrite'
        && info.storeNames.includes('nodes')
        && info.storeNames.includes('exportOutbox')
        && info.operations.some(operation => operation.store === 'nodes' && operation.op === 'put'));
    const receipt = await repo.updateTabMetadata(tab.value.logicalId, { title: 'After mat failure', url: 'https://after-mat-failure.test' });
    // Documented behavior: the journal row committed, so durable resolves while materialized rejects after the repository
    // replays retained durable journal rows through a fresh pipeline during failure recovery.
    await receipt.durable;
    await assert.rejects(receipt.materialized, /injected materialization failure/);
    const committedNode = await driver.read('nodes', tab.value.logicalId);
    assert.equal(committedNode.title, 'After mat failure');
    assert.equal(committedNode.url, 'https://after-mat-failure.test');
    const committedOutbox = await driver.read('exportOutbox', tab.value.logicalId);
    assert.equal(committedOutbox.dirtyContent, true);
    assert.equal(committedOutbox.revision, committedNode.revision);
    assert.equal((await driver.readAll('opJournal')).length, 0, 'recovery replay deleted the durable journal row atomically');
    assert.equal((await repo.getNode(tab.value.logicalId)).title, 'After mat failure');
});

test('importBookmarkPlan clears stale reused-bookmark delete tombstones with one outbox readAll and preserves other sessions', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('stale-import') });
    const subtree = {
        id: 'import-root-folder',
        title: 'Imported',
        children: [
            { id: 'bm-reused', title: 'Reused tab', url: 'https://reused.test' },
            { id: 'bm-second', title: 'Second tab', url: 'https://second.test' }
        ]
    };
    const plan = buildSessionImportPlan(subtree, { createUuid: createUuidFactory('imported') });
    const first = await repo.importBookmarkPlan(plan);
    assert.equal(first.nodeCount, 2);
    const importedLogicalId = plan.tabNodes[0].logicalId;
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        // Stale tombstone from an already deleted logical node still references the bookmark ID reused by this import.
        tx.put('exportOutbox', {
            logicalId: 'old-deleted-marker', seq: 10, operation: 'delete', nodeKind: 'tab', bookmarkId: 'bm-reused',
            dirtyContent: false, dirtyPosition: false, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
            tombstone: { title: 'Reused tab', url: 'https://reused.test', parentBookmarkId: 'old-folder' }, revision: 4
        });
        // Row belonging to the replaced session's previous logical node must also be removed.
        tx.put('exportOutbox', {
            logicalId: importedLogicalId, seq: 11, operation: 'upsert', nodeKind: 'tab', bookmarkId: 'bm-reused',
            dirtyContent: true, dirtyPosition: false, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
            tombstone: null, revision: 1
        });
        // Unrelated session row must survive.
        tx.put('exportOutbox', {
            logicalId: 'other-session-node', seq: 12, operation: 'delete', nodeKind: 'tab', bookmarkId: 'bm-other',
            dirtyContent: false, dirtyPosition: false, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
            tombstone: { title: 'Other', url: 'https://other.test', parentBookmarkId: 'other-folder' }, revision: 2
        });
    });
    const originalRead = driver.read.bind(driver);
    const originalReadAll = driver.readAll.bind(driver);
    let outboxPerKeyReads = 0;
    let outboxReadAllCalls = 0;
    driver.read = async (storeName, key) => {
        if (storeName === 'exportOutbox') outboxPerKeyReads += 1;
        return originalRead(storeName, key);
    };
    driver.readAll = async storeName => {
        if (storeName === 'exportOutbox') outboxReadAllCalls += 1;
        return originalReadAll(storeName);
    };
    const second = await repo.importBookmarkPlan(plan);
    driver.read = originalRead;
    driver.readAll = originalReadAll;
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(outboxPerKeyReads, 0, 'import performs no unbounded per-node outbox reads');
    assert.ok(outboxReadAllCalls <= 2, `import uses one cleanup readAll plus final reload readAll, got ${outboxReadAllCalls}`);
    assert.equal(await driver.read('exportOutbox', 'old-deleted-marker'), undefined, 'stale reused-bookmark tombstone cleared inside import fence');
    assert.equal(await driver.read('exportOutbox', importedLogicalId), undefined, 'replaced session outbox row cleared');
    const preserved = await driver.read('exportOutbox', 'other-session-node');
    assert.ok(preserved, 'unrelated session outbox row preserved');
    assert.equal(preserved.seq, 12);
    const storedNodes = await driver.getAllByIndex('nodes', 'bySessionId', second.sessionId);
    assert.equal(storedNodes.length, 2);
});

test('commitLiveMetadataCheckpoint writes one strict journal row; durable precedes materialized and unmountPending appears only after materialization; clearUnmountPending clears it', async () => {
    const { repo, driver, pipeline } = await createHarness({ createUuid: createUuidFactory('checkpoint') });
    const session = await createSessionAndFlush(repo, 'Checkpoint');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before.test', title: 'Before' });
    await tab.materialized;
    await flush(repo);
    const attach = await repo.attachLive({ id: 700, windowId: 1, groupId: -1, url: 'https://before.test', title: 'Before', index: 0 }, tab.value.logicalId);
    await attach.materialized;
    assert.equal(repo.supportsStrictUnmountCheckpoint, true);
    await driver.runTransaction(['exportOutbox'], 'readwrite', tx => {
        tx.put('exportOutbox', {
            logicalId: tab.value.logicalId, seq: 5, operation: 'upsert', nodeKind: 'tab', bookmarkId: 'bm-checkpoint',
            dirtyContent: false, dirtyPosition: true, dirtyGroupMeta: false, anchorLogicalId: null, positionRelation: null,
            tombstone: null, revision: tab.value.revision
        });
    });
    const calls = [];
    const originalEnqueue = pipeline.enqueueWrites.bind(pipeline);
    pipeline.enqueueWrites = (writes, options) => {
        const receipt = originalEnqueue(writes, options);
        calls.push({ writes, options, seq: receipt.seq });
        return receipt;
    };
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes') && info.storeNames.includes('exportOutbox'));
    const checkpointTransactionStart = driver.transactionLog.length;
    let durableResolved = false;
    let materializedResolved = false;
    const receipt = await repo.commitLiveMetadataCheckpoint([{ nativeTabId: 700, logicalId: tab.value.logicalId }], {
        url: 'https://checkpoint.test/',
        title: 'Checkpoint'
    });
    receipt.durable.then(() => { durableResolved = true; });
    receipt.materialized.then(() => { materializedResolved = true; });
    await receipt.durable;
    await gate.entered;
    await flushMicrotasks();
    assert.equal(durableResolved, true, 'strict journal durable barrier resolves while materialization is blocked');
    assert.equal(materializedResolved, false, 'materialized waits for the blocked materialization transaction');
    assert.equal(calls.length, 1, 'checkpoint submits all writes through exactly one enqueueWrites call');
    assert.equal(calls[0].options.strict, true, 'checkpoint journal request is strict');
    const stores = new Set(calls[0].writes.map(write => write.store));
    assert.deepEqual([...stores].sort(), ['exportOutbox', 'liveLinks', 'meta', 'nodes']);
    const checkpointTransactions = driver.transactionLog.slice(checkpointTransactionStart);
    const journalEntry = checkpointTransactions.find(info => info.storeNames.includes('opJournal') && info.operations.some(operation => operation.store === 'opJournal' && operation.op === 'put'));
    assert.ok(journalEntry, 'checkpoint journal transaction recorded');
    assert.equal(journalEntry.durability, 'strict');
    // Journal-only progress: committed domain/live rows are still old while materialization is blocked.
    assert.equal((await driver.read('nodes', tab.value.logicalId)).url, 'https://before.test');
    assert.equal((await driver.read('liveLinks', 700)).unmountPending, false, 'unmountPending only becomes true after materialization');
    gate.release();
    gate.clear();
    await receipt.materialized;
    await flushMicrotasks();
    assert.equal(materializedResolved, true);
    const nodeAfter = await repo.getNode(tab.value.logicalId);
    assert.equal(nodeAfter.url, 'https://checkpoint.test/');
    assert.equal(nodeAfter.title, 'Checkpoint');
    assert.equal(nodeAfter.revision, tab.value.revision + 1);
    const linkRow = await driver.read('liveLinks', 700);
    assert.equal(linkRow.unmountPending, true);
    assert.equal(linkRow.lastKnownUrl, 'https://checkpoint.test/');
    assert.equal(linkRow.lastKnownTitle, 'Checkpoint');
    assert.equal(linkRow.lastPersistedUrl, 'https://checkpoint.test/');
    assert.equal(linkRow.lastPersistedTitle, 'Checkpoint');
    assert.equal(linkRow.windowId, 1);
    assert.equal(linkRow.sessionId, session.sessionId);
    assert.equal(linkRow.logicalId, tab.value.logicalId);
    const outbox = await driver.read('exportOutbox', tab.value.logicalId);
    assert.equal(outbox.operation, 'upsert');
    assert.equal(outbox.dirtyContent, true);
    assert.equal(outbox.dirtyPosition, true, 'position flag preserved by merge');
    assert.equal(outbox.dirtyGroupMeta, false);
    assert.equal(outbox.bookmarkId, 'bm-checkpoint');
    assert.equal(outbox.revision, nodeAfter.revision);
    assert.equal((await driver.readAll('opJournal')).length, 0);
    // clearUnmountPending clears existing rows and returns a materialized normal receipt, or a seq 0 no-op when nothing changes.
    const cleared = await repo.clearUnmountPending([700, 999]);
    await cleared.materialized;
    assert.ok(cleared.seq > 0);
    assert.deepEqual(cleared.value, [700]);
    assert.equal((await driver.read('liveLinks', 700)).unmountPending, false);
    assert.equal(await driver.read('liveLinks', 999), undefined);
    const noop = await repo.clearUnmountPending([700, 999]);
    await noop.materialized;
    assert.equal(noop.seq, 0, 'clearing already-clear/missing rows is a no-op receipt');
    pipeline.enqueueWrites = originalEnqueue;
});

test('commitLiveMetadataCheckpoint journal failure rejects durable/materialized and recovers repository caches without losing unmount safety', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('checkpoint-fail') });
    const session = await createSessionAndFlush(repo, 'CheckpointFail');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before.test', title: 'Before' });
    await tab.materialized;
    await flush(repo);
    const attach = await repo.attachLive({ id: 701, windowId: 1, groupId: -1, url: 'https://before.test', title: 'Before', index: 0 }, tab.value.logicalId);
    await attach.materialized;
    driver.failNextTransaction('strict checkpoint journal failure', info => info.mode === 'readwrite'
        && info.storeNames.includes('opJournal')
        && info.operations.some(operation => operation.store === 'opJournal' && operation.op === 'put'));
    const receipt = await repo.commitLiveMetadataCheckpoint([{ nativeTabId: 701, logicalId: tab.value.logicalId }], {
        url: 'https://failed-checkpoint.test/',
        title: 'Failed checkpoint'
    });
    const [durableResult, materializedResult] = await Promise.allSettled([receipt.durable, receipt.materialized]);
    assert.equal(durableResult.status, 'rejected');
    assert.match(String(durableResult.reason?.message ?? durableResult.reason), /strict checkpoint journal failure/);
    assert.equal(materializedResult.status, 'rejected');
    const recoveredNode = await repo.getNode(tab.value.logicalId);
    assert.equal(recoveredNode.url, 'https://before.test', 'failed strict checkpoint never advances the node');
    assert.equal(recoveredNode.title, 'Before');
    const liveRow = await driver.read('liveLinks', 701);
    assert.equal(liveRow.unmountPending, false, 'failed checkpoint never leaves unmountPending true');
    assert.equal(liveRow.lastKnownUrl, 'https://before.test');
    assert.equal(liveRow.lastPersistedUrl, 'https://before.test');
    assert.equal((await driver.readAll('opJournal')).length, 0, 'failed journal transaction leaves no partial journal row');
});

test('updateTabMetadata supports optional strict and unmountPending options while staying backward-compatible with two-argument callers', async () => {
    const { repo, driver, pipeline } = await createHarness({ createUuid: createUuidFactory('metadata-options') });
    const session = await createSessionAndFlush(repo, 'MetadataOptions');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before.test', title: 'Before' });
    await tab.materialized;
    await flush(repo);
    const attach = await repo.attachLive({ id: 710, windowId: 1, groupId: -1, url: 'https://before.test', title: 'Before', index: 0 }, tab.value.logicalId);
    await attach.materialized;
    const calls = [];
    const originalEnqueue = pipeline.enqueueWrites.bind(pipeline);
    pipeline.enqueueWrites = (writes, options) => {
        const receipt = originalEnqueue(writes, options);
        calls.push({ writes, options });
        return receipt;
    };
    const strictReceipt = await repo.updateTabMetadata(tab.value.logicalId, {
        url: 'https://strict-options.test/',
        title: 'Strict options'
    }, { strict: true, unmountPending: true });
    await strictReceipt.materialized;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.strict, true);
    const linkAfterStrict = await driver.read('liveLinks', 710);
    assert.equal(linkAfterStrict.unmountPending, true);
    assert.equal(linkAfterStrict.lastKnownUrl, 'https://strict-options.test/');
    assert.equal(linkAfterStrict.lastPersistedUrl, 'https://strict-options.test/');
    const cleared = await repo.clearUnmountPending([710]);
    await cleared.materialized;
    assert.equal((await driver.read('liveLinks', 710)).unmountPending, false);
    // Unchanged content with unmountPending requested still emits a strict liveLinks checkpoint write.
    calls.length = 0;
    const unchangedPending = await repo.updateTabMetadata(tab.value.logicalId, {
        url: 'https://strict-options.test/',
        title: 'Strict options'
    }, { strict: true, unmountPending: true });
    await unchangedPending.materialized;
    assert.equal(calls.length, 1, 'unchanged content with unmountPending still writes a strict journal row');
    assert.equal(calls[0].options.strict, true);
    assert.equal((await driver.read('liveLinks', 710)).unmountPending, true);
    // Backward-compatible two-argument callers never receive a forced strict option.
    calls.length = 0;
    const normalReceipt = await repo.updateTabMetadata(tab.value.logicalId, { url: 'https://normal.test/', title: 'Normal' });
    await normalReceipt.materialized;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options, undefined, 'non-strict metadata writes keep prior enqueueWrites call shape');
    assert.equal((await repo.getNode(tab.value.logicalId)).title, 'Normal');
    assert.equal((await driver.read('liveLinks', 710)).lastPersistedUrl, 'https://normal.test/');
    pipeline.enqueueWrites = originalEnqueue;
});

test('attachLive refreshes windowId and sessionId on an existing liveLinks row and cross-session moveNodes keeps live session consistent', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('attach-refresh') });
    const s1 = await createSessionAndFlush(repo, 'WindowOne');
    const s2 = await createSessionAndFlush(repo, 'WindowTwo');
    const tabA = await repo.createTab({ sessionId: s1.sessionId, containerId: s1.sessionId, url: 'https://a.test', title: 'A' });
    await tabA.materialized;
    const tabB = await repo.createTab({ sessionId: s2.sessionId, containerId: s2.sessionId, url: 'https://b.test', title: 'B' });
    await tabB.materialized;
    const firstAttach = await repo.attachLive({ id: 720, windowId: 1, groupId: -1, url: 'https://a.test', title: 'A', index: 0 }, tabA.value.logicalId);
    await firstAttach.materialized;
    let row = await driver.read('liveLinks', 720);
    assert.equal(row.windowId, 1);
    assert.equal(row.sessionId, s1.sessionId);
    assert.equal(row.logicalId, tabA.value.logicalId);
    // Re-attaching the SAME nativeTabId to a logical tab in another session/window refreshes both fields on the existing row.
    const crossWindowAttach = await repo.attachLive({ id: 720, windowId: 2, groupId: -1, url: 'https://b.test', title: 'B', index: 0 }, tabB.value.logicalId);
    await crossWindowAttach.materialized;
    row = await driver.read('liveLinks', 720);
    assert.equal(row.windowId, 2, 'existing liveLinks row windowId updated');
    assert.equal(row.sessionId, s2.sessionId, 'existing liveLinks row sessionId updated to target node session');
    assert.equal(row.logicalId, tabB.value.logicalId);
    assert.equal(row.lastKnownUrl, 'https://b.test');
    assert.equal(row.unmountPending, false);
    assert.equal((await repo.getLiveLinksForLogical(tabA.value.logicalId)).length, 0);
    assert.equal((await repo.getLiveLinksForLogical(tabB.value.logicalId)).map(link => link.nativeTabId).join(','), '720');
    // Cross-session moveNodes carries liveLinks sessionId with the moved tab while retaining its native windowId.
    const moveB = await repo.moveNodes([tabB.value.logicalId], s1.sessionId, { endOfContainer: true });
    await moveB.materialized;
    row = await driver.read('liveLinks', 720);
    assert.equal(row.sessionId, s1.sessionId, 'liveLinks sessionId follows cross-session moveNodes');
    assert.equal(row.windowId, 2, 'windowId is preserved by logical move');
    assert.equal((await repo.getNode(tabB.value.logicalId)).sessionId, s1.sessionId);
    // Subsequent attachLive refresh still succeeds after the move.
    const refreshAttach = await repo.attachLive({ id: 720, windowId: 3, groupId: -1, url: 'https://refreshed.test', title: 'Refreshed', index: 0 }, tabB.value.logicalId);
    await refreshAttach.materialized;
    row = await driver.read('liveLinks', 720);
    assert.equal(row.windowId, 3);
    assert.equal(row.sessionId, s1.sessionId);
    assert.equal(row.lastKnownUrl, 'https://refreshed.test');
    // Moving another attached tab across sessions likewise updates its live row sessionId.
    const attachA = await repo.attachLive({ id: 721, windowId: 1, groupId: -1, url: 'https://a.test', title: 'A', index: 0 }, tabA.value.logicalId);
    await attachA.materialized;
    const moveA = await repo.moveNodes([tabA.value.logicalId], s2.sessionId, { endOfContainer: true });
    await moveA.materialized;
    const rowA = await driver.read('liveLinks', 721);
    assert.equal(rowA.sessionId, s2.sessionId);
    assert.equal(rowA.windowId, 1);
});

test('attachLive preserves existing unmountPending across refresh and racing checkpoint materialization; only new rows default false', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('attach-pending') });
    const session = await createSessionAndFlush(repo, 'AttachPending');
    const tab = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before.test', title: 'Before' });
    await tab.materialized;
    await flush(repo);
    const attach = await repo.attachLive({ id: 730, windowId: 1, groupId: -1, url: 'https://before.test', title: 'Before', index: 0 }, tab.value.logicalId);
    await attach.materialized;
    assert.equal((await driver.read('liveLinks', 730)).unmountPending, false, 'new liveLinks row defaults unmountPending false');
    // Materialize an unmount checkpoint so the liveLinks row carries a pending marker.
    const checkpoint = await repo.commitLiveMetadataCheckpoint([{ nativeTabId: 730, logicalId: tab.value.logicalId }], {
        url: 'https://pending.test/',
        title: 'Pending'
    });
    await checkpoint.materialized;
    assert.equal((await driver.read('liveLinks', 730)).unmountPending, true);
    // A later window refresh on the existing row must preserve the still-pending unmount marker.
    const refreshed = await repo.attachLive({ id: 730, windowId: 2, groupId: -1, url: 'https://pending.test/', title: 'Pending', index: 0 }, tab.value.logicalId);
    await refreshed.materialized;
    let row = await driver.read('liveLinks', 730);
    assert.equal(row.windowId, 2);
    assert.equal(row.unmountPending, true, 'refresh after checkpoint materialization keeps unmountPending true');
    // A refresh racing a blocked checkpoint materialization must also preserve the marker through whole-record folding.
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes') && info.storeNames.includes('exportOutbox'));
    const racingCheckpoint = await repo.commitLiveMetadataCheckpoint([{ nativeTabId: 730, logicalId: tab.value.logicalId }], {
        url: 'https://race.test/',
        title: 'Race'
    });
    await racingCheckpoint.durable;
    await gate.entered;
    const racingAttach = await repo.attachLive({ id: 730, windowId: 3, groupId: -1, url: 'https://race.test/', title: 'Race', index: 0 }, tab.value.logicalId);
    gate.release();
    gate.clear();
    await Promise.all([racingCheckpoint.materialized, racingAttach.materialized]);
    row = await driver.read('liveLinks', 730);
    assert.equal(row.windowId, 3);
    assert.equal(row.unmountPending, true, 'racing attachLive refresh keeps unmountPending true until explicit clear');
    // Startup/closure reconciliation clears the marker explicitly through the normal mutation; new rows still default false.
    const cleared = await repo.clearUnmountPending([730]);
    await cleared.materialized;
    assert.equal((await driver.read('liveLinks', 730)).unmountPending, false);
    const newAttach = await repo.attachLive({ id: 731, windowId: 1, groupId: -1, url: 'https://new.test/', title: 'New', index: 0 }, tab.value.logicalId);
    await newAttach.materialized;
    assert.equal((await driver.read('liveLinks', 731)).unmountPending, false);
    // An explicit option still lets a caller request the pending marker on a refresh.
    const optAttach = await repo.attachLive({ id: 731, windowId: 2, groupId: -1, url: 'https://new.test/', title: 'New', index: 0 }, tab.value.logicalId, { unmountPending: true });
    await optAttach.materialized;
    assert.equal((await driver.read('liveLinks', 731)).unmountPending, true);
});

test('commitLiveMetadataCheckpoints batches multiple logical tabs into one strict journal transaction and updates every node/link after materialization', async () => {
    const { repo, driver, pipeline } = await createHarness({ createUuid: createUuidFactory('batch-checkpoint') });
    const session = await createSessionAndFlush(repo, 'BatchCheckpoint');
    const tabA = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before-a.test/', title: 'Before A' });
    const tabB = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://before-b.test/', title: 'Before B' });
    await Promise.all([tabA.materialized, tabB.materialized]);
    await flush(repo);
    const attachA = await repo.attachLive({ id: 720, windowId: 1, groupId: -1, url: 'https://before-a.test/', title: 'Before A', index: 0 }, tabA.value.logicalId);
    const attachB = await repo.attachLive({ id: 721, windowId: 1, groupId: -1, url: 'https://before-b.test/', title: 'Before B', index: 1 }, tabB.value.logicalId);
    await Promise.all([attachA.materialized, attachB.materialized]);
    await flush(repo);
    const calls = [];
    const originalEnqueue = pipeline.enqueueWrites.bind(pipeline);
    pipeline.enqueueWrites = (writes, options) => {
        const receipt = originalEnqueue(writes, options);
        calls.push({ writes, options, seq: receipt.seq });
        return receipt;
    };
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite'
        && info.storeNames.includes('nodes') && info.storeNames.includes('liveLinks') && info.storeNames.includes('exportOutbox'));
    const txStart = driver.transactionLog.length;
    const receipt = await repo.commitLiveMetadataCheckpoints([
        { links: [{ nativeTabId: 720, logicalId: tabA.value.logicalId }], url: 'https://after-a.test/', title: 'After A' },
        { links: [{ nativeTabId: 721, logicalId: tabB.value.logicalId }], url: 'https://after-b.test/', title: 'After B' }
    ]);
    await receipt.durable;
    await gate.entered;
    assert.equal(calls.length, 1, 'all logical checkpoints must be submitted through one strict journal plan');
    assert.equal(calls[0].options.strict, true);
    assert.equal(Array.isArray(receipt.value), true);
    const journalEntries = driver.transactionLog.slice(txStart).filter(info => info.storeNames.includes('opJournal')
        && info.operations.some(operation => operation.store === 'opJournal' && operation.op === 'put'));
    assert.equal(journalEntries.length, 1, 'one strict journal transaction covers the whole batch');
    assert.equal(journalEntries[0].durability, 'strict');
    assert.equal((await driver.read('nodes', tabA.value.logicalId)).url, 'https://before-a.test/', 'journal durable must not wait for materialization');
    gate.release();
    gate.clear();
    await receipt.materialized;
    for (const [tab, nodeId, url, title] of [[tabA, tabA.value.logicalId, 'https://after-a.test/', 'After A'], [tabB, tabB.value.logicalId, 'https://after-b.test/', 'After B']]) {
        const node = await repo.getNode(nodeId);
        assert.equal(node.url, url);
        assert.equal(node.title, title);
        assert.equal(node.revision, tab.value.revision + 1);
        const outbox = await driver.read('exportOutbox', nodeId);
        assert.equal(outbox.operation, 'upsert');
        assert.equal(outbox.dirtyContent, true);
    }
    for (const nativeTabId of [720, 721]) {
        const link = await driver.read('liveLinks', nativeTabId);
        assert.equal(link.unmountPending, true);
        assert.match(link.lastKnownUrl, /https:\/\/(?:after-a|after-b)\.test\//);
    }
    assert.equal((await driver.readAll('opJournal')).length, 0);
    pipeline.enqueueWrites = originalEnqueue;
});

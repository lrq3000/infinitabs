import test from 'node:test';
import assert from 'node:assert/strict';

import { LogicalRepository } from '../../src/core/logical-repository.js';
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
    beforeInit = null
} = {}) => {
    let driver = new MemoryLogicalDriver();
    if (beforeInit) {
        const replacement = await beforeInit(driver);
        if (replacement) driver = replacement;
    }
    const repo = new LogicalRepository({ store: driver, cacheSize, createUuid, clock });
    await repo.init();
    return { driver, repo };
};

const flush = async () => {};

const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
};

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



test('CRUD keeps stable logicalId, counters, revision updates and active/session metadata', async () => {
    const events = [];
    const { repo, driver } = await createHarness();
    repo.onDomainEvent(event => events.push(event));
    const session = await createSessionAndFlush(repo, 'Work');
    assert.equal(session.name, 'Work');
    assert.equal(session.logicalTabCount, 0);
    assert.equal(session.rootItemCount, 0);
    assert.equal(session.revision, 1);
    assert.ok(events.some(event => event.type === 'session-meta' && event.durabilityState === 'committed'));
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

test('deleting a logical tab cleans only its live links through the logical-to-native ownership map', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('cleanup') });
    const session = await createSessionAndFlush(repo, 'Cleanup');
    const target = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://target', title: 'Target' });
    await target.materialized;
    const survivor = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://survivor', title: 'Survivor' });
    await survivor.materialized;
    for (const [nativeTabId, index] of [[101, 0], [102, 1]]) {
        const attached = await repo.attachLive({ nativeTabId, windowId: 1, groupId: -1, url: 'https://target', title: 'Target', index }, target.value.logicalId);
        await attached.materialized;
    }
    const attachedSurvivor = await repo.attachLive({ nativeTabId: 201, windowId: 1, groupId: -1, url: 'https://survivor', title: 'Survivor', index: 2 }, survivor.value.logicalId);
    await attachedSurvivor.materialized;
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    const deletion = await repo.deleteNodes([target.value.logicalId]);
    await deletion.materialized;
    assert.equal(await driver.read('liveLinks', 101), undefined, 'first attached live link for the deleted logical tab is removed');
    assert.equal(await driver.read('liveLinks', 102), undefined, 'second attached live link for the deleted logical tab is removed');
    assert.equal((await driver.read('liveLinks', 201)).logicalId, survivor.value.logicalId, 'another logical tab live link remains');
    assert.deepEqual(await repo.getLiveLinksForLogical(target.value.logicalId), []);
    assert.deepEqual((await repo.getLiveLinksForLogical(survivor.value.logicalId)).map(link => link.nativeTabId), [201]);
    assert.equal(repo.liveByLogicalId.has(target.value.logicalId), false);
    assert.equal(repo.liveByNativeTabId.has(101), false);
    assert.equal(repo.liveByNativeTabId.has(102), false);
    assert.equal(repo.liveByNativeTabId.get(201), survivor.value.logicalId);
    assert.ok(events.some(event => event.type === 'live-change' && event.logicalId === target.value.logicalId && event.liveTabIds.length === 0), 'deleting a live logical tab still emits the live-change event');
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
        // Node batches commit before the final session-row write so partial imports remain hidden.
        if (info.mode !== 'readwrite' || !info.storeNames.includes('nodes')) return false;
        if (!info.operations.some(operation => operation.store === 'nodes' && operation.op === 'put')) return false;
        writeBatch += 1;
        return writeBatch === 2;
    });
    await assert.rejects(() => repo.importBookmarkPlan(bigPlan), /simulated partial import failure/);
    const partialNodes = (await driver.readAll('nodes')).filter(node => node.sessionId === bigPlan.sessionPlan.sessionId);
    assert.ok(partialNodes.length > 0 && partialNodes.length < 450, 'first batch partially committed before failure');
    assert.equal(await repo.getSession(bigPlan.sessionPlan.sessionId), null, 'failed partial import session row stays hidden');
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

test('action-time commit survives immediate repository discard and fresh reload without any close path', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('crash') });
    const session = await createSessionAndFlush(repo, 'Crash');
    const created = await repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://before',
        title: 'Before',
        liveLink: {
            nativeTabId: 500,
            windowId: 1,
            nativeGroupId: -1,
            lastKnownIndex: 0,
            lastKnownUrl: 'https://before',
            lastKnownTitle: 'Before'
        }
    });
    assert.equal((await driver.read('nodes', created.value.logicalId)).url, 'https://before');
    assert.equal((await driver.read('liveLinks', 500)).logicalId, created.value.logicalId);
    const beforeOutbox = await driver.read('exportOutbox', created.value.logicalId);
    assert.equal(beforeOutbox.dirtyContent, true);
    assert.equal(beforeOutbox.dirtyPosition, true);

    const update = await repo.updateTabMetadata(created.value.logicalId, { url: 'https://after', title: 'After' });
    // Simulate killing the worker immediately after the action resolves: no unmount, close, switch or flush path ran.
    const committedNode = await driver.read('nodes', created.value.logicalId);
    assert.equal(committedNode.url, 'https://after');
    assert.equal(committedNode.title, 'After');
    assert.equal(committedNode.revision, 2);
    assert.equal((await driver.read('liveLinks', 500)).lastKnownUrl, 'https://after');
    assert.equal((await driver.read('liveLinks', 500)).lastPersistedUrl, 'https://after');
    assert.equal((await driver.read('liveLinks', 500)).lastKnownTitle, 'After');
    assert.equal((await driver.read('liveLinks', 500)).lastPersistedTitle, 'After');
    const committedOutbox = await driver.read('exportOutbox', created.value.logicalId);
    assert.equal(committedOutbox.dirtyContent, true);
    assert.equal(committedOutbox.dirtyPosition, true);
    assert.equal(committedOutbox.revision, 2);
    assert.equal((await driver.read('meta', 'lastOutboxSeq')).value, committedOutbox.seq);
    assert.equal(update.value.revision, 2);

    const snapshot = driver.clone();
    const freshRepo = new LogicalRepository({
        store: snapshot,
        cacheSize: 64,
        createUuid: createUuidFactory('fresh'),
        clock: createClock(5000)
    });
    await freshRepo.init();
    const replayedNode = await freshRepo.getNode(created.value.logicalId);
    assert.equal(replayedNode.url, 'https://after');
    assert.equal(replayedNode.title, 'After');
    assert.equal(replayedNode.revision, 2);
    const replayedLive = await freshRepo.getLiveLinksForLogical(created.value.logicalId);
    assert.equal(replayedLive.length, 1);
    assert.equal(replayedLive[0].lastPersistedUrl, 'https://after');
    assert.equal(replayedLive[0].lastPersistedTitle, 'After');
    const replayedOutbox = await snapshot.read('exportOutbox', created.value.logicalId);
    assert.equal(replayedOutbox.revision, 2);
    // The next outbox-changing action resumes sequence allocation above the committed outbox watermark without gaps.
    const next = await freshRepo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://next',
        title: 'Next'
    });
    const nextOutbox = await snapshot.read('exportOutbox', next.value.logicalId);
    assert.equal(nextOutbox.seq, replayedOutbox.seq + 1);
});

test('failed direct transaction rejects and leaves committed store, caches, outbox sequence and events unchanged', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('fail') });
    const session = await createSessionAndFlush(repo, 'Failure');
    const created = await repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://old',
        title: 'Old',
        liveLink: { nativeTabId: 510, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://old', lastKnownTitle: 'Old' }
    });
    const oldNode = await driver.read('nodes', created.value.logicalId);
    const oldLink = await driver.read('liveLinks', 510);
    const oldOutbox = await driver.read('exportOutbox', created.value.logicalId);
    const oldMetaSeq = (await driver.read('meta', 'lastOutboxSeq')).value;
    const events = [];
    repo.onDomainEvent(event => events.push(event));
    driver.failNextTransaction('injected direct write failure', info => info.mode === 'readwrite'
        && info.storeNames.includes('nodes') && info.storeNames.includes('exportOutbox'));
    await assert.rejects(
        () => repo.updateTabMetadata(created.value.logicalId, { url: 'https://bad', title: 'Bad' }),
        /injected direct write failure/
    );
    assert.deepEqual(await driver.read('nodes', created.value.logicalId), oldNode);
    assert.deepEqual(await driver.read('liveLinks', 510), oldLink);
    assert.deepEqual(await driver.read('exportOutbox', created.value.logicalId), oldOutbox);
    assert.equal((await driver.read('meta', 'lastOutboxSeq')).value, oldMetaSeq);
    assert.equal((await repo.getNode(created.value.logicalId)).title, 'Old');
    assert.equal((await repo.getLiveLinksForLogical(created.value.logicalId))[0].lastKnownUrl, 'https://old');
    assert.deepEqual(events, [], 'failed write must not emit committed or optimistic events');
    // Next successful action reuses the unadvanced outbox sequence and commits atomically.
    const update = await repo.updateTabMetadata(created.value.logicalId, { url: 'https://good', title: 'Good' });
    assert.equal(update.value.title, 'Good');
    assert.equal((await driver.read('nodes', created.value.logicalId)).title, 'Good');
    const newOutbox = await driver.read('exportOutbox', created.value.logicalId);
    assert.equal(newOutbox.seq, oldOutbox.seq + 1);
    assert.equal(events.filter(event => event.logicalId === created.value.logicalId).every(event => event.durabilityState === 'committed'), true);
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

test('C2 failed multi-record deletion aborts nodes, counters, live links and outbox atomically', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('c2') });
    const session = await createSessionAndFlush(repo, 'C2');
    const created = await repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://c2.test',
        title: 'C2 tab',
        liveLink: { nativeTabId: 71, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://c2.test', lastKnownTitle: 'C2 tab' }
    });
    const beforeSession = await driver.read('sessions', session.sessionId);
    const beforeNode = await driver.read('nodes', created.value.logicalId);
    const beforeLink = await driver.read('liveLinks', 71);
    const beforeOutbox = await driver.read('exportOutbox', created.value.logicalId);
    const events = [];
    repo.onDomainEvent(event => events.push(event));

    driver.failNextTransaction('injected direct deletion failure', info => info.mode === 'readwrite'
        && info.storeNames.includes('nodes') && info.storeNames.includes('liveLinks') && info.storeNames.includes('exportOutbox'));
    await assert.rejects(() => repo.deleteNodes([created.value.logicalId]), /injected direct deletion failure/);
    assert.deepEqual(await driver.read('sessions', session.sessionId), beforeSession);
    assert.deepEqual(await driver.read('nodes', created.value.logicalId), beforeNode);
    assert.deepEqual(await driver.read('liveLinks', 71), beforeLink);
    assert.deepEqual(await driver.read('exportOutbox', created.value.logicalId), beforeOutbox);
    assert.equal((await repo.getNode(created.value.logicalId)).title, 'C2 tab');
    assert.equal((await repo.getLiveLinksForLogical(created.value.logicalId)).length, 1);
    assert.deepEqual(events, []);

    const deleted = await repo.deleteNodes([created.value.logicalId]);
    assert.equal(deleted.value.length, 1);
    assert.equal(await driver.read('nodes', created.value.logicalId), undefined);
    assert.equal(await driver.read('liveLinks', 71), undefined);
    assert.equal((await driver.read('sessions', session.sessionId)).logicalTabCount, 0);
    assert.equal((await driver.read('sessions', session.sessionId)).rootItemCount, 0);
    assert.equal(events.every(event => event.durabilityState === 'committed'), true);
});

test('I1 reloadCacheFromStore serializes behind in-flight action commits so concurrent labels stay unique', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('reload') });
    const session = await createSessionAndFlush(repo, 'Reload');
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes') && info.storeNames.includes('exportOutbox'));
    try {
        const r1Promise = repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://r1.test', title: 'R1' });
        await gate.entered;
        let reloadResolved = false;
        const reloadPromise = repo.reloadCacheFromStore().then(() => { reloadResolved = true; });
        await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(reloadResolved, false, 'reload must wait until the in-flight action transaction commits');
        gate.release();
        gate.clear();
        const r1 = await r1Promise;
        await reloadPromise;
        assert.equal(reloadResolved, true);
        const r2 = await repo.createTab({ sessionId: session.sessionId, containerId: session.sessionId, url: 'https://r2.test', title: 'R2' });
        assert.notEqual(r1.value.label, r2.value.label, 'second label must not collide with the committed first label');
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

test('I4 cross-session group move commits all descendants in one atomic direct transaction and leaves child outbox clean', async () => {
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
        && info.storeNames.includes('exportOutbox'));
    let receipt;
    const logStart = driver.transactionLog.length;
    try {
        const movePromise = repo.moveNodes(['move-group'], 'move-s2', { endOfContainer: true });
        await gate.entered;
        // No partial descendant/session update is visible before the single transaction commits.
        assert.equal((await driver.read('nodes', 'move-group')).sessionId, 'move-s1');
        assert.equal((await driver.read('nodes', children[0].logicalId)).sessionId, 'move-s1');
        assert.equal((await driver.read('sessions', 'move-s1')).logicalTabCount, childCount);
        gate.release();
        gate.clear();
        receipt = await movePromise;
        await receipt.materialized;
    } finally {
        gate.clear();
    }
    const moveTransactions = driver.transactionLog.slice(logStart).filter(info =>
        info.mode === 'readwrite'
        && info.committed
        && info.operations.some(operation => operation.store === 'nodes' && operation.op === 'put' && operation.key === 'move-group'));
    assert.equal(moveTransactions.length, 1, 'the complete cross-session group move must use one atomic transaction');
    const nodeWrites = moveTransactions[0].operations.filter(operation => operation.store === 'nodes' && operation.op === 'put');
    assert.ok(nodeWrites.length >= childCount + 1, 'transaction carries moved group and every descendant sessionId update');
    const outboxWrites = moveTransactions[0].operations.filter(operation => operation.store === 'exportOutbox');
    assert.deepEqual(outboxWrites.map(operation => operation.key), ['move-group'], 'descendant sessionId-only updates must not emit child outbox flags');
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
    const { repo: stuckRepo, driver: stuckDriver } = await createHarness({
        createUuid: () => {
            collisionAttempts += 1;
            return 'fixed-node';
        },
        beforeInit: seed
    });
    const stuckLogStart = stuckDriver.transactionLog.length;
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
    assert.equal(stuckDriver.transactionLog.slice(stuckLogStart).some(info => info.mode === 'readwrite' && info.operations.some(op => op.store === 'nodes' && op.op === 'put')), false, 'failed collision guard must never write');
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

test('native group link convenience upserts, reads and deletes through direct atomic transactions', async () => {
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

test('LogicalRepository.runExclusive holds the serial mutation lock and blocks later mutations until release', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('ex') });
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
    assert.equal(observed.title, 'PendingEx', 'prior action is already committed before the exclusive callback starts');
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
    assert.equal((await driver.readAll('nodes')).length, 1, 'no repository action commits interleave during the exclusive callback');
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

test('deleteSession atomically writes tombstones for mapped nodes, removes unmapped outbox rows and live links, and preserves other sessions', async () => {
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

test('updateTabMetadata commits node, outbox and liveLinks atomically and failure rolls back all of them', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('metadata-direct') });
    const session = await createSessionAndFlush(repo, 'DirectMetadata');
    const tab = await repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://before.test',
        title: 'Before',
        liveLink: { nativeTabId: 710, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://before.test', lastKnownTitle: 'Before' }
    });
    const beforeNode = await driver.read('nodes', tab.value.logicalId);
    const beforeLink = await driver.read('liveLinks', 710);
    const beforeOutbox = await driver.read('exportOutbox', tab.value.logicalId);
    const events = [];
    repo.onDomainEvent(event => events.push(event));

    driver.failNextTransaction('direct metadata transaction failure', info => info.mode === 'readwrite'
        && info.storeNames.includes('nodes') && info.storeNames.includes('liveLinks') && info.storeNames.includes('exportOutbox'));
    await assert.rejects(
        () => repo.updateTabMetadata(tab.value.logicalId, { url: 'https://failed.test', title: 'Failed' }),
        /direct metadata transaction failure/
    );
    assert.deepEqual(await driver.read('nodes', tab.value.logicalId), beforeNode);
    assert.deepEqual(await driver.read('liveLinks', 710), beforeLink);
    assert.deepEqual(await driver.read('exportOutbox', tab.value.logicalId), beforeOutbox);
    assert.deepEqual(events, []);

    const startTx = driver.transactionLog.length;
    const receipt = await repo.updateTabMetadata(tab.value.logicalId, { url: 'https://after.test', title: 'After' });
    assert.equal(receipt.value.url, 'https://after.test');
    const committedTransactions = driver.transactionLog.slice(startTx).filter(info => info.mode === 'readwrite' && info.committed && info.operations.length > 0);
    assert.equal(committedTransactions.length, 1, 'metadata action must use exactly one commit transaction');
    const txInfo = committedTransactions[0];
    assert.ok(txInfo.storeNames.includes('nodes') && txInfo.storeNames.includes('liveLinks') && txInfo.storeNames.includes('exportOutbox'), 'one transaction covers node, live link and outbox');
    const node = await driver.read('nodes', tab.value.logicalId);
    assert.equal(node.url, 'https://after.test');
    assert.equal(node.title, 'After');
    assert.equal(node.revision, beforeNode.revision + 1);
    const link = await driver.read('liveLinks', 710);
    assert.equal(link.lastKnownUrl, 'https://after.test');
    assert.equal(link.lastKnownTitle, 'After');
    assert.equal(link.lastPersistedUrl, 'https://after.test');
    assert.equal(link.lastPersistedTitle, 'After');
    assert.equal(Object.prototype.hasOwnProperty.call(link, 'unmountPending'), false, 'liveLinks rows never contain close-time marker fields');
    const outbox = await driver.read('exportOutbox', tab.value.logicalId);
    assert.equal(outbox.dirtyContent, true);
    assert.equal(outbox.dirtyPosition, true, 'existing dirty position flag is preserved');
    assert.equal(outbox.revision, node.revision);
    assert.equal(events.filter(event => event.logicalId === tab.value.logicalId).every(event => event.durabilityState === 'committed'), true);
});

test('detachLiveLinks atomically detaches multiple live links before native close and rejects atomically on failure', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('detach-direct') });
    const session = await createSessionAndFlush(repo, 'DetachDirect');
    const tab = await repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://detach.test',
        title: 'Detach',
        liveLink: { nativeTabId: 720, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://detach.test', lastKnownTitle: 'Detach' }
    });
    await repo.attachLive({ nativeTabId: 721, windowId: 2, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://detach.test', lastKnownTitle: 'Detach' }, tab.value.logicalId);
    const events = [];
    repo.onDomainEvent(event => events.push(event));

    driver.failNextTransaction('injected detach failure', info => info.mode === 'readwrite' && info.storeNames.includes('liveLinks'));
    await assert.rejects(
        () => repo.detachLiveLinks([{ nativeTabId: 720, expectedLogicalId: tab.value.logicalId }, { nativeTabId: 721, expectedLogicalId: tab.value.logicalId }]),
        /injected detach failure/
    );
    assert.ok(await driver.read('liveLinks', 720));
    assert.ok(await driver.read('liveLinks', 721));
    assert.equal((await repo.getLiveLinksForLogical(tab.value.logicalId)).length, 2);
    assert.deepEqual(events, []);

    const startTx = driver.transactionLog.length;
    const result = await repo.detachLiveLinks([
        { nativeTabId: 720, expectedLogicalId: tab.value.logicalId },
        { nativeTabId: 721, expectedLogicalId: 'other-logical' },
        { nativeTabId: 722, expectedLogicalId: tab.value.logicalId }
    ]);
    const commitTxs = driver.transactionLog.slice(startTx).filter(info => info.mode === 'readwrite' && info.committed && info.operations.length > 0);
    assert.equal(commitTxs.length, 1, 'all detach writes commit in one transaction');
    assert.deepEqual(result.value.detached, [{ nativeTabId: 720, logicalId: tab.value.logicalId }]);
    assert.deepEqual(result.value.skipped.map(entry => entry.reason).sort(), ['no-link', 'not-owner']);
    assert.equal(await driver.read('liveLinks', 720), undefined);
    assert.ok(await driver.read('liveLinks', 721), 'entry owned by another logical id is skipped');
    assert.equal((await repo.getLiveLinksForLogical(tab.value.logicalId)).map(link => link.nativeTabId).join(','), '721');
    assert.ok(events.some(event => event.type === 'live-change' && event.logicalId === tab.value.logicalId));
    assert.equal((await repo.getNode(tab.value.logicalId)).title, 'Detach', 'logical node and metadata survive detach');
});

test('createTab with liveLink and createGroup with nativeGroupLink commit complete creation state in one transaction each', async () => {
    const { repo, driver } = await createHarness({ createUuid: createUuidFactory('combined') });
    const session = await createSessionAndFlush(repo, 'Combined');
    const startTx = driver.transactionLog.length;
    const tab = await repo.createTab({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        url: 'https://combined-tab.test',
        title: 'Combined Tab',
        liveLink: { nativeTabId: 730, windowId: 1, nativeGroupId: -1, lastKnownIndex: 0, lastKnownUrl: 'https://combined-tab.test', lastKnownTitle: 'Combined Tab' }
    });
    const tabTx = driver.transactionLog.slice(startTx).filter(info => info.mode === 'readwrite' && info.committed && info.operations.length > 0);
    assert.equal(tabTx.length, 1);
    assert.ok(tabTx[0].storeNames.includes('nodes') && tabTx[0].storeNames.includes('sessions') && tabTx[0].storeNames.includes('liveLinks') && tabTx[0].storeNames.includes('exportOutbox'));
    assert.equal((await driver.read('liveLinks', 730)).logicalId, tab.value.logicalId);
    assert.equal((await driver.read('nodes', tab.value.logicalId)).title, 'Combined Tab');
    assert.equal((await driver.read('sessions', session.sessionId)).logicalTabCount, 1);

    const groupStart = driver.transactionLog.length;
    const group = await repo.createGroup({
        sessionId: session.sessionId,
        containerId: session.sessionId,
        name: 'Combined Group',
        color: 'green',
        nativeGroupLink: { windowId: 1, nativeGroupId: 88 }
    });
    const groupTx = driver.transactionLog.slice(groupStart).filter(info => info.mode === 'readwrite' && info.committed && info.operations.length > 0);
    assert.equal(groupTx.length, 1);
    assert.ok(groupTx[0].storeNames.includes('nodes') && groupTx[0].storeNames.includes('nativeGroupLinks') && groupTx[0].storeNames.includes('exportOutbox'));
    assert.equal((await driver.read('nativeGroupLinks', [1, 88])).logicalGroupId, group.value.logicalId);
    assert.equal((await driver.read('sessions', session.sessionId)).rootItemCount, 2);
});


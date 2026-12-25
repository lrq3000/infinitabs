import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_LABEL, initialLabel } from '../../src/core/order-labels.js';
import { LogicalRepository } from '../../src/core/logical-repository.js';
import { SCHEMA_VERSION, STORE_DEFINITIONS } from '../../src/core/logical-store.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

// Fast relabel fixture: 700 tightly spaced nodes around anchor 300. One slack unit at index 423 lets the repository's
// relabel block expansion stop at 253 slots (128 left, moving node, 124 right) with step=1 while 122 right-side nodes
// shift by one label, producing a large single-action write set.
const FAST_SESSION_ID = 'fast-relabel-session';
const FAST_NODE_COUNT = 700;
const FAST_ANCHOR_INDEX = 300;
const FAST_SLACK_INDEX = FAST_ANCHOR_INDEX + 123;
const FAST_REVISION = 7;
const FAST_NEW_ID = 'fast-relabel-new-1';
const FAST_OUTBOX_SAMPLE = [0, 1, 2, 300, 301, 698, 699];

// Large whole-container relabel fixture: 6,600 nodes spanning two label regimes; midpoint insertion eventually expands
// through every smaller block and relabels the entire container plus the new node in one action.
const LARGE_SESSION_ID = 'large-relabel-session';
const LARGE_NODE_COUNT = 6600;
const LARGE_ANCHOR_INDEX = 3299;
const LARGE_HUGE_START_INDEX = 5285;
const LARGE_REVISION = 7;
const LARGE_NEW_ID = 'large-relabel-new-1';
const LARGE_OUTBOX_SAMPLE = [0, 3299, 3300, 5284, 5285, 6599];
const LARGE_FULL_STEP = Math.floor(MAX_LABEL / (LARGE_NODE_COUNT + 2));

const sessionRecord = (sessionId, tabCount) => ({
    sessionId,
    name: `Session ${sessionId}`,
    createdAt: 1,
    updatedAt: 1,
    lastActiveLogicalId: null,
    lastBoundWindowId: null,
    logicalTabCount: tabCount,
    rootItemCount: tabCount,
    revision: 1
});

const outboxRecord = (logicalId, seq, revision) => ({
    logicalId,
    seq,
    operation: 'upsert',
    nodeKind: 'tab',
    bookmarkId: null,
    dirtyContent: false,
    dirtyPosition: false,
    dirtyGroupMeta: false,
    anchorLogicalId: null,
    positionRelation: null,
    tombstone: null,
    revision
});

const fastNode = index => ({
    logicalId: `fast-node-${String(index).padStart(4, '0')}`,
    sessionId: FAST_SESSION_ID,
    kind: 'tab',
    containerId: FAST_SESSION_ID,
    label: index + 1 + (index >= FAST_SLACK_INDEX ? 1 : 0),
    revision: FAST_REVISION,
    url: `https://fast-relabel.test/${index}`,
    title: `Fast node ${index}`,
    createdAt: 1,
    updatedAt: 1
});

const largeNode = index => {
    const rank = index + 1;
    const label = index < LARGE_HUGE_START_INDEX ? rank : rank * LARGE_FULL_STEP;
    return {
        logicalId: `large-node-${String(index).padStart(4, '0')}`,
        sessionId: LARGE_SESSION_ID,
        kind: 'tab',
        containerId: LARGE_SESSION_ID,
        label,
        revision: LARGE_REVISION,
        url: `https://large-relabel.test/${index}`,
        title: `Large node ${index}`,
        createdAt: 1,
        updatedAt: 1
    };
};

const sampleOutboxRows = (nodes, sampleIndexes) => sampleIndexes.map((index, offset) =>
    outboxRecord(nodes[index].logicalId, 90000 + offset, nodes[index].revision));

async function seedContainer(driver, sessionId, nodes, outboxRows) {
    await driver.runTransaction(['sessions', 'nodes', 'exportOutbox'], 'readwrite', tx => {
        tx.put('sessions', sessionRecord(sessionId, nodes.length));
        for (const node of nodes) tx.put('nodes', node);
        for (const row of outboxRows) tx.put('exportOutbox', row);
    });
}

const readOrderedNodes = async driver => (await driver.readAll('nodes')).sort((left, right) => left.label - right.label);

const assertStrictlyIncreasingLabels = ordered => {
    for (let index = 0; index < ordered.length; index += 1) {
        assert.ok(Number.isSafeInteger(ordered[index].label) && ordered[index].label > 0,
            `label for ${ordered[index].logicalId} must be a positive safe integer`);
        if (index > 0) {
            assert.ok(ordered[index].label > ordered[index - 1].label,
                `labels must strictly increase in final order at ${ordered[index].logicalId}`);
        }
    }
    assert.equal(new Set(ordered.map(node => node.label)).size, ordered.length, 'all final labels must be unique');
};

function assertFastFixtureFinal(ordered, nodes, newId, seededOutbox) {
    const expectedIds = [
        ...nodes.slice(0, FAST_ANCHOR_INDEX + 1).map(node => node.logicalId),
        newId,
        ...nodes.slice(FAST_ANCHOR_INDEX + 1).map(node => node.logicalId)
    ];
    assert.deepEqual(ordered.map(node => node.logicalId), expectedIds, 'final container order must remain exact');
    assertStrictlyIncreasingLabels(ordered);
    assert.equal(ordered.length, nodes.length + 1);
    const existingById = new Map(nodes.map(node => [node.logicalId, node]));
    for (const node of ordered) {
        const original = existingById.get(node.logicalId);
        if (original) {
            assert.equal(node.revision, original.revision, `relabel must preserve revision for ${node.logicalId}`);
            assert.equal(node.title, original.title);
            assert.equal(node.url, original.url);
            assert.equal(node.containerId, original.containerId);
            assert.equal(node.sessionId, original.sessionId);
        }
    }
    const refById = new Map(seededOutbox.map(row => [row.logicalId, row]));
    for (const node of ordered) {
        const ref = refById.get(node.logicalId);
        if (ref) assert.equal(node.revision, ref.revision);
    }
    const inserted = ordered.find(node => node.logicalId === newId);
    assert.ok(inserted, 'created node must be present');
    assert.equal(inserted.revision, 1);
    assert.equal(inserted.title, 'Fast relabel insert');
    assert.equal(inserted.url, 'https://fast-new.test/');
    assert.equal(inserted.containerId, FAST_SESSION_ID);
    assert.equal(inserted.sessionId, FAST_SESSION_ID);
}

test('large relabel create commits in one direct transaction without unique-label collisions or outbox churn', async () => {
    const driver = new MemoryLogicalDriver();
    const nodes = Array.from({ length: FAST_NODE_COUNT }, (_, index) => fastNode(index));
    const seededOutbox = sampleOutboxRows(nodes, FAST_OUTBOX_SAMPLE);
    await seedContainer(driver, FAST_SESSION_ID, nodes, seededOutbox);
    let uuidCounter = 0;
    const repo = new LogicalRepository({
        store: driver,
        createUuid: () => `fast-relabel-new-${++uuidCounter}`,
        clock: () => 5000
    });
    await repo.init();
    const logStart = driver.transactionLog.length;
    const anchorId = nodes[FAST_ANCHOR_INDEX].logicalId;
    const receipt = await repo.createTab({
        sessionId: FAST_SESSION_ID,
        containerId: FAST_SESSION_ID,
        url: 'https://fast-new.test/',
        title: 'Fast relabel insert',
        anchorLogicalId: anchorId,
        relation: 'after'
    });

    // The call resolves only after the direct transaction committed; no follow-up materialization exists.
    const ordered = await readOrderedNodes(driver);
    assertFastFixtureFinal(ordered, nodes, FAST_NEW_ID, seededOutbox);
    const outboxRows = await driver.readAll('exportOutbox');
    assert.equal(outboxRows.length, seededOutbox.length + 1, 'relabel must create only the new node outbox row');
    const outboxById = new Map(outboxRows.map(row => [row.logicalId, row]));
    for (const original of seededOutbox) {
        assert.deepEqual(outboxById.get(original.logicalId), original, `existing outbox row ${original.logicalId} must stay untouched`);
    }
    const newOutbox = outboxById.get(FAST_NEW_ID);
    assert.ok(newOutbox);
    assert.equal(newOutbox.operation, 'upsert');
    assert.equal(newOutbox.dirtyContent, true);
    assert.equal(newOutbox.dirtyPosition, true);
    assert.equal(newOutbox.anchorLogicalId, anchorId);
    assert.equal(newOutbox.positionRelation, 'after');
    assert.equal(newOutbox.revision, 1);
    const session = await repo.getSession(FAST_SESSION_ID);
    assert.equal(session.rootItemCount, FAST_NODE_COUNT + 1);
    assert.equal(session.logicalTabCount, FAST_NODE_COUNT + 1);
    assert.equal(receipt.seq, 1);

    const recentWriteTransactions = driver.transactionLog.slice(logStart)
        .filter(info => info.mode === 'readwrite' && info.committed && info.operations.length > 0);
    assert.equal(recentWriteTransactions.length, 1, 'one action must commit all relabeled nodes, counters and outbox row in one transaction');
    assert.equal(driver.transactionLog.slice(logStart).some(info => info.operations.some(op => op.store === 'opJournal')), false, 'no opJournal store exists or is written');
    const nodePuts = recentWriteTransactions[0].operations.filter(operation => operation.store === 'nodes' && operation.op === 'put');
    const distinctRelabeledNodeIds = new Set(nodePuts.map(operation => operation.key));
    assert.equal(nodePuts.length, 2 * distinctRelabeledNodeIds.size, 'every changed node receives a temporary negative-label put and a final positive-label put');
    assert.ok(distinctRelabeledNodeIds.size >= 100, 'local relabel block rewrites a bounded but multi-record set of nodes');
    assert.ok(distinctRelabeledNodeIds.size <= 300, 'local relabel block must stay inside the bounded RELABEL_BLOCK working set');
    assert.ok(distinctRelabeledNodeIds.has(FAST_NEW_ID), 'new node is included in the atomic relabel transaction');
    assert.ok(STORE_DEFINITIONS.every(definition => definition.name !== 'opJournal'));
    assert.equal(SCHEMA_VERSION, 2);
});

test('pure external container order relabel commits atomically and writes zero outbox rows', async () => {
    const driver = new MemoryLogicalDriver();
    const sessionId = 'order-relabel-session';
    const nodes = Array.from({ length: 300 }, (_, index) => ({
        logicalId: `order-node-${String(index).padStart(3, '0')}`,
        sessionId,
        kind: 'tab',
        containerId: sessionId,
        label: initialLabel(index),
        revision: 4,
        url: `https://order.test/${index}`,
        title: `Order ${index}`,
        createdAt: 1,
        updatedAt: 1
    }));
    const seededOutbox = [0, 1, 150, 299].map(index => outboxRecord(nodes[index].logicalId, 100 + index, 4));
    await seedContainer(driver, sessionId, nodes, seededOutbox);
    let uuidCounter = 0;
    const repo = new LogicalRepository({
        store: driver,
        createUuid: () => `order-new-${++uuidCounter}`,
        clock: () => 6000
    });
    await repo.init();
    const logStart = driver.transactionLog.length;
    const reversedIds = nodes.map(node => node.logicalId).reverse();
    await repo.applyExternalContainerOrder(sessionId, reversedIds);

    const ordered = await readOrderedNodes(driver);
    assert.deepEqual(ordered.map(node => node.logicalId), reversedIds, 'pure relabel must apply the exact reversed order');
    assertStrictlyIncreasingLabels(ordered);
    assert.deepEqual(ordered.map(node => node.label), reversedIds.map((_, index) => initialLabel(index)));
    for (const node of ordered) {
        const original = nodes.find(candidate => candidate.logicalId === node.logicalId);
        assert.equal(node.revision, 4, 'pure relabel must preserve revisions');
        assert.equal(node.title, original.title);
        assert.equal(node.url, original.url);
    }
    const outboxRows = await driver.readAll('exportOutbox');
    assert.equal(outboxRows.length, seededOutbox.length, 'pure relabel must not create or remove outbox rows');
    const outboxById = new Map(outboxRows.map(row => [row.logicalId, row]));
    for (const original of seededOutbox) {
        assert.deepEqual(outboxById.get(original.logicalId), original, 'pure relabel must not touch existing outbox rows');
    }
    const recentWriteTransactions = driver.transactionLog.slice(logStart)
        .filter(info => info.mode === 'readwrite' && info.committed && info.operations.length > 0);
    assert.equal(recentWriteTransactions.length, 1, 'pure order relabel must commit in one atomic transaction');
    assert.equal(driver.transactionLog.slice(logStart).flatMap(info => info.operations).filter(operation => operation.store === 'exportOutbox').length, 0,
        'pure relabel must issue zero exportOutbox writes');
});

test('whole-container relabel of 6,600 nodes commits atomically without unique-index collision', async () => {
    const driver = new MemoryLogicalDriver();
    const nodes = Array.from({ length: LARGE_NODE_COUNT }, (_, index) => largeNode(index));
    const seededOutbox = sampleOutboxRows(nodes, LARGE_OUTBOX_SAMPLE);
    await seedContainer(driver, LARGE_SESSION_ID, nodes, seededOutbox);
    let uuidCounter = 0;
    const repo = new LogicalRepository({
        store: driver,
        createUuid: () => `large-relabel-new-${++uuidCounter}`,
        clock: () => 7000
    });
    await repo.init();
    const logStart = driver.transactionLog.length;
    const anchorId = nodes[LARGE_ANCHOR_INDEX].logicalId;
    await repo.createTab({
        sessionId: LARGE_SESSION_ID,
        containerId: LARGE_SESSION_ID,
        url: 'https://large-new.test/',
        title: 'Large whole-container relabel insert',
        anchorLogicalId: anchorId,
        relation: 'after'
    });

    const ordered = await readOrderedNodes(driver);
    const expectedIds = [
        ...nodes.slice(0, LARGE_ANCHOR_INDEX + 1).map(node => node.logicalId),
        LARGE_NEW_ID,
        ...nodes.slice(LARGE_ANCHOR_INDEX + 1).map(node => node.logicalId)
    ];
    assert.deepEqual(ordered.map(node => node.logicalId), expectedIds, 'whole-container relabel must preserve exact order');
    assertStrictlyIncreasingLabels(ordered);
    assert.equal(ordered.length, LARGE_NODE_COUNT + 1);
    const existingIds = new Set(nodes.map(node => node.logicalId));
    for (const node of ordered) {
        if (!existingIds.has(node.logicalId)) continue;
        assert.equal(node.revision, LARGE_REVISION, `whole-container relabel must preserve revision for ${node.logicalId}`);
    }
    const inserted = ordered.find(node => node.logicalId === LARGE_NEW_ID);
    assert.equal(inserted.revision, 1);
    assert.equal(inserted.title, 'Large whole-container relabel insert');
    assert.equal(inserted.url, 'https://large-new.test/');
    assert.equal(inserted.label, 3301 * LARGE_FULL_STEP, 'inserted node receives its exact full-step slot');
    assert.equal(ordered[0].label, LARGE_FULL_STEP);
    assert.equal(ordered.find(node => node.logicalId === anchorId).label, 3300 * LARGE_FULL_STEP);
    assert.equal(ordered[ordered.length - 1].label, 6601 * LARGE_FULL_STEP);

    const outboxRows = await driver.readAll('exportOutbox');
    assert.equal(outboxRows.length, seededOutbox.length + 1);
    const outboxById = new Map(outboxRows.map(row => [row.logicalId, row]));
    for (const original of seededOutbox) {
        assert.deepEqual(outboxById.get(original.logicalId), original, 'seeded outbox rows must stay untouched by relabel');
    }
    assert.equal(outboxById.get(LARGE_NEW_ID)?.revision, 1);
    const session = await repo.getSession(LARGE_SESSION_ID);
    assert.equal(session.rootItemCount, LARGE_NODE_COUNT + 1);
    assert.equal(session.logicalTabCount, LARGE_NODE_COUNT + 1);

    const recentWriteTransactions = driver.transactionLog.slice(logStart)
        .filter(info => info.mode === 'readwrite' && info.committed && info.operations.length > 0);
    assert.equal(recentWriteTransactions.length, 1, 'whole-container relabel must land in one atomic transaction');
    const tx = recentWriteTransactions[0];
    assert.equal(tx.operations.filter(operation => operation.store === 'nodes' && operation.op === 'put').length,
        2 * (LARGE_NODE_COUNT + 1), 'two-phase negative-label and final puts cover every changed node');
    assert.equal(driver.transactionLog.slice(logStart).some(info => info.operations.some(op => op.store === 'opJournal')), false);
});

test('failed relabel transaction rolls back every node label and outbox row so retry commits exactly once', async () => {
    const driver = new MemoryLogicalDriver();
    const nodes = Array.from({ length: FAST_NODE_COUNT }, (_, index) => fastNode(index));
    const seededOutbox = sampleOutboxRows(nodes, FAST_OUTBOX_SAMPLE);
    await seedContainer(driver, FAST_SESSION_ID, nodes, seededOutbox);
    let uuidCounter = 0;
    const repo = new LogicalRepository({
        store: driver,
        createUuid: () => 'fast-relabel-recovered',
        clock: () => 8000
    });
    await repo.init();
    const anchorId = nodes[FAST_ANCHOR_INDEX].logicalId;
    driver.failNextTransaction('injected relabel transaction failure', info => info.mode === 'readwrite'
        && info.storeNames.includes('nodes') && info.storeNames.includes('exportOutbox'));
    await assert.rejects(() => repo.createTab({
        sessionId: FAST_SESSION_ID,
        containerId: FAST_SESSION_ID,
        url: 'https://fast-new.test/',
        title: 'Fast relabel insert',
        anchorLogicalId: anchorId,
        relation: 'after'
    }), /injected relabel transaction failure/);
    const unchanged = await readOrderedNodes(driver);
    assert.deepEqual(unchanged.map(node => node.label), nodes.map(node => node.label), 'failed relabel must leave every old label untouched');
    assert.equal(unchanged.length, FAST_NODE_COUNT);
    assert.deepEqual(await driver.readAll('exportOutbox'), seededOutbox);
    assert.equal((await repo.getSession(FAST_SESSION_ID)).rootItemCount, FAST_NODE_COUNT);

    const retry = await repo.createTab({
        sessionId: FAST_SESSION_ID,
        containerId: FAST_SESSION_ID,
        url: 'https://fast-new.test/',
        title: 'Fast relabel insert',
        anchorLogicalId: anchorId,
        relation: 'after'
    });
    assert.equal(retry.value.logicalId, 'fast-relabel-recovered');
    assertFastFixtureFinal(await readOrderedNodes(driver), nodes, 'fast-relabel-recovered', seededOutbox);
    assert.equal((await driver.readAll('exportOutbox')).length, seededOutbox.length + 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_LABEL, initialLabel } from '../../src/core/order-labels.js';
import { MutationPipeline } from '../../src/core/mutation-pipeline.js';
import { LogicalRepository } from '../../src/core/logical-repository.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

// Fast relabel fixture: 700 tightly spaced nodes around anchor 300. One slack unit
// at index 423 lets the repository's relabel block expansion stop at 253 slots
// (128 left, moving node, 124 right) with step=1 while 122 right-side nodes shift
// by one label, producing >100 write-set entries split across two repository chunks.
const FAST_SESSION_ID = 'fast-relabel-session';
const FAST_NODE_COUNT = 700;
const FAST_ANCHOR_INDEX = 300;
const FAST_SLACK_INDEX = FAST_ANCHOR_INDEX + 123;
const FAST_REVISION = 7;
const FAST_NEW_ID = 'fast-relabel-new-1';
const FAST_OUTBOX_SAMPLE = [0, 1, 2, 300, 301, 698, 699];

// Large default-pipeline fixture: 6,600 nodes where ranks 1..5,285 use consecutive
// small labels and ranks 5,286..6,600 use `rank * fullStep` labels. Anchor rank
// 3,300 is centered so relabel expansion doubles through 64/128/256/512/1024/2048
// windows (all step=0) and then exhausts both sides at 4,096/3,968, forcing a
// whole-container relabel of all 6,600 existing nodes plus the new node. The
// top 1,315 nodes' previous labels are exact multiples of the whole-container
// step, so splitting the >6,400 node writes across two materialization batches
// collides on byContainerLabel unless the whole plan is atomic.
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

const materializationTransactions = driver => driver.transactionLog.filter(info =>
    info.mode === 'readwrite'
    && info.operations.some(operation => operation.store === 'meta' && operation.op === 'put' && operation.key === 'lastMaterializedSeq')
    && info.operations.some(operation => operation.store === 'opJournal' && operation.op === 'delete'));

const journalTransactions = driver => driver.transactionLog.filter(info =>
    info.mode === 'readwrite'
    && info.operations.some(operation => operation.store === 'meta' && operation.op === 'put' && operation.key === 'lastAllocatedSeq'));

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

test('multi-chunk relabel create with maxBatchSize 1 materializes atomically without ConstraintError', async () => {
    const driver = new MemoryLogicalDriver();
    const nodes = Array.from({ length: FAST_NODE_COUNT }, (_, index) => fastNode(index));
    const seededOutbox = sampleOutboxRows(nodes, FAST_OUTBOX_SAMPLE);
    await seedContainer(driver, FAST_SESSION_ID, nodes, seededOutbox);
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 1 });
    let uuidCounter = 0;
    const repo = new LogicalRepository({
        store: driver,
        pipeline,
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
    await receipt.materialized;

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
    assert.equal((await driver.readAll('opJournal')).length, 0, 'journal rows must drain after grouped materialization');

    const recent = driver.transactionLog.slice(logStart);
    const journalLogs = journalTransactions(driver).filter(info => driver.transactionLog.indexOf(info) >= logStart);
    const materializeLogs = materializationTransactions(driver).filter(info => driver.transactionLog.indexOf(info) >= logStart);
    assert.equal(journalLogs.length, 1, 'all plan chunks must group-commit in one journal transaction');
    assert.equal(journalLogs[0].operations.filter(operation => operation.store === 'opJournal' && operation.op === 'put').length, 2);
    assert.equal(materializeLogs.length, 1, 'all plan chunks must materialize in one transaction');
    assert.equal(materializeLogs[0].operations.filter(operation => operation.store === 'opJournal' && operation.op === 'delete').length, 2);
    assert.ok(recent.length >= 2);
    assert.equal(pipeline.getHealth().terminalError, null);
    assert.equal(pipeline.getPendingCount(), 0);
    await pipeline.close();
});

test('pure external container order relabel spanning chunks is atomic and writes no outbox rows', async () => {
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
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 1 });
    let uuidCounter = 0;
    const repo = new LogicalRepository({
        store: driver,
        pipeline,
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
    assert.equal(outboxRows.length, seededOutbox.length, 'pure relabel must not create outbox rows');
    const outboxById = new Map(outboxRows.map(row => [row.logicalId, row]));
    for (const original of seededOutbox) {
        assert.deepEqual(outboxById.get(original.logicalId), original, 'pure relabel must not touch existing outbox rows');
    }
    assert.equal((await driver.readAll('opJournal')).length, 0);
    const recent = driver.transactionLog.slice(logStart);
    assert.equal(journalTransactions(driver).filter(info => driver.transactionLog.indexOf(info) >= logStart).length, 1);
    assert.equal(materializationTransactions(driver).filter(info => driver.transactionLog.indexOf(info) >= logStart).length, 1);
    assert.equal(recent.flatMap(info => info.operations).filter(operation => operation.store === 'exportOutbox').length, 0,
        'pure relabel must issue zero exportOutbox writes');
    await pipeline.close();
});

test('default pipeline whole-container relabel of 6,600 nodes across more than 64 chunks materializes without collision', async () => {
    const driver = new MemoryLogicalDriver();
    const nodes = Array.from({ length: LARGE_NODE_COUNT }, (_, index) => largeNode(index));
    const seededOutbox = sampleOutboxRows(nodes, LARGE_OUTBOX_SAMPLE);
    await seedContainer(driver, LARGE_SESSION_ID, nodes, seededOutbox);
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 64 });
    let uuidCounter = 0;
    const repo = new LogicalRepository({
        store: driver,
        pipeline,
        createUuid: () => `large-relabel-new-${++uuidCounter}`,
        clock: () => 7000
    });
    await repo.init();
    const logStart = driver.transactionLog.length;
    const anchorId = nodes[LARGE_ANCHOR_INDEX].logicalId;
    const receipt = await repo.createTab({
        sessionId: LARGE_SESSION_ID,
        containerId: LARGE_SESSION_ID,
        url: 'https://large-new.test/',
        title: 'Large whole-container relabel insert',
        anchorLogicalId: anchorId,
        relation: 'after'
    });
    await receipt.materialized;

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
    assert.equal((await driver.readAll('opJournal')).length, 0);

    const journalLogs = journalTransactions(driver).filter(info => driver.transactionLog.indexOf(info) >= logStart);
    const materializeLogs = materializationTransactions(driver).filter(info => driver.transactionLog.indexOf(info) >= logStart);
    assert.equal(journalLogs.length, 1, 'whole-container relabel must group-commit all chunks together');
    assert.equal(journalLogs[0].operations.filter(operation => operation.store === 'opJournal' && operation.op === 'put').length, 67,
        '6,604 writes split into 67 bounded journal rows');
    assert.equal(materializeLogs.length, 1, 'whole-container relabel must materialize in one atomic transaction');
    assert.equal(materializeLogs[0].operations.filter(operation => operation.store === 'opJournal' && operation.op === 'delete').length, 67);
    assert.equal(materializeLogs[0].operations.filter(operation => operation.store === 'nodes' && operation.op === 'put').length,
        2 * (LARGE_NODE_COUNT + 1), 'two-phase negative-label and final puts cover every changed node');
    const health = pipeline.getHealth();
    assert.equal(health.terminalError, null);
    assert.equal(health.pendingCount, 0);
    assert.equal(health.lastMaterializedSeq, health.lastAllocatedSeq);
    await pipeline.close();
});

test('crash after grouped journal commit before materialization replays grouped rows atomically in fresh pipeline', async () => {
    const driver = new MemoryLogicalDriver();
    const nodes = Array.from({ length: FAST_NODE_COUNT }, (_, index) => fastNode(index));
    const seededOutbox = sampleOutboxRows(nodes, FAST_OUTBOX_SAMPLE);
    await seedContainer(driver, FAST_SESSION_ID, nodes, seededOutbox);
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 1 });
    let uuidCounter = 0;
    const repo = new LogicalRepository({
        store: driver,
        pipeline,
        createUuid: () => `fast-relabel-new-${++uuidCounter}`,
        clock: () => 8000
    });
    await repo.init();
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let signalEntered;
    const entered = new Promise(resolve => { signalEntered = resolve; });
    let triggered = false;
    driver.beforeTransaction = async info => {
        if (!triggered && info.mode === 'readwrite'
            && info.storeNames.includes('nodes') && info.storeNames.includes('opJournal')) {
            triggered = true;
            signalEntered();
            await gate;
        }
    };
    const anchorId = nodes[FAST_ANCHOR_INDEX].logicalId;
    // The create promise resolves to a receipt after synchronous planning; materialization pauses at the gate below.
    const createPromise = repo.createTab({
        sessionId: FAST_SESSION_ID,
        containerId: FAST_SESSION_ID,
        url: 'https://fast-new.test/',
        title: 'Fast relabel insert',
        anchorLogicalId: anchorId,
        relation: 'after'
    });
    let receipt = null;
    let freshPipeline = null;
    try {
        await entered;
        receipt = await createPromise;
        const journalRows = await driver.readAll('opJournal');
        assert.equal(journalRows.length, 2, 'both relabel chunks must be durable before materialization starts');
        assert.equal(typeof journalRows[0].batchGroup, 'string', 'grouped journal rows must persist a batchGroup id');
        assert.ok(journalRows[0].batchGroup.length > 0);
        assert.equal(journalRows[1].batchGroup, journalRows[0].batchGroup);
        for (const row of journalRows) {
            assert.equal(row.kind, 'write-set');
            assert.ok(row.writes.length <= 100, `journal row writes must stay bounded, got ${row.writes.length}`);
        }
        assert.equal((await driver.read('nodes', anchorId)).label, nodes[FAST_ANCHOR_INDEX].label,
            'committed domain state must still be the pre-relabel snapshot while materialization is gated');
        const crashSnapshot = driver.clone();
        assert.equal((await crashSnapshot.readAll('opJournal')).length, 2);

        freshPipeline = new MutationPipeline({ store: crashSnapshot, maxBatchSize: 1 });
        await freshPipeline.init();
        const ordered = await readOrderedNodes(crashSnapshot);
        assertFastFixtureFinal(ordered, nodes, FAST_NEW_ID, seededOutbox);
        assert.equal((await crashSnapshot.readAll('opJournal')).length, 0, 'fresh replay must delete all grouped journal rows');
        const replayMaterializations = materializationTransactions(crashSnapshot);
        assert.equal(replayMaterializations.length, 1, 'replay must materialize grouped rows in one atomic transaction');
        assert.equal(replayMaterializations[0].operations.filter(operation => operation.store === 'opJournal' && operation.op === 'delete').length, 2);
        const outboxRows = await crashSnapshot.readAll('exportOutbox');
        assert.equal(outboxRows.length, seededOutbox.length + 1);
        const outboxById = new Map(outboxRows.map(row => [row.logicalId, row]));
        for (const original of seededOutbox) assert.deepEqual(outboxById.get(original.logicalId), original);
        assert.equal((await crashSnapshot.read('meta', 'lastMaterializedSeq')).value, journalRows[1].seq);
        await freshPipeline.close();
        freshPipeline = null;
    } finally {
        releaseGate();
        if (!receipt) receipt = await createPromise.catch(() => null);
        if (receipt) await receipt.materialized.catch(() => {});
        if (freshPipeline) await freshPipeline.close().catch(() => {});
        await pipeline.close().catch(() => {});
    }
});

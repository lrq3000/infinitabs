import test from 'node:test';
import assert from 'node:assert/strict';

import { initialLabel } from '../../src/core/order-labels.js';
import { MutationPipeline, MutationRingBuffer } from '../../src/core/mutation-pipeline.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

const nodeRecord = (logicalId, label, revision = 1, title = `title-${logicalId}`) => ({
    logicalId,
    sessionId: 'session-1',
    kind: 'tab',
    containerId: 'session-1',
    label,
    revision,
    url: `https://example.test/${logicalId}`,
    title
});

const outboxRecord = (logicalId, seq, revision = seq, overrides = {}) => ({
    logicalId,
    seq,
    operation: 'upsert',
    nodeKind: 'tab',
    bookmarkId: null,
    dirtyContent: true,
    dirtyPosition: true,
    dirtyGroupMeta: false,
    anchorLogicalId: null,
    positionRelation: null,
    tombstone: null,
    revision,
    ...overrides
});

const put = (store, key, value) => ({ store, key, op: 'put', value });
const del = (store, key) => ({ store, key, op: 'delete' });

async function seed(driver, storeName, records) {
    await driver.runTransaction([storeName], 'readwrite', tx => {
        for (const record of records) tx.put(storeName, record);
    });
}

function armTransactionGate(driver, predicate) {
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
}

const nextMacrotask = () => new Promise(resolve => setImmediate(resolve));

const journalTransactions = driver => driver.transactionLog.filter(info =>
    info.mode === 'readwrite'
    && info.operations.some(operation => operation.store === 'meta' && operation.op === 'put' && operation.key === 'lastAllocatedSeq'));

const materializationTransactions = driver => driver.transactionLog.filter(info =>
    info.mode === 'readwrite'
    && info.operations.some(operation => operation.store === 'meta' && operation.op === 'put' && operation.key === 'lastMaterializedSeq')
    && info.operations.some(operation => operation.store === 'opJournal' && operation.op === 'delete'));

test('ring buffer preserves FIFO order without Array.shift and compacts a long run', () => {
    const ring = new MutationRingBuffer();
    const originalShift = Array.prototype.shift;
    let drained = [];
    Array.prototype.shift = function forbiddenShift() {
        throw new Error('Array.prototype.shift must not be used by the mutation queue');
    };
    try {
        for (let index = 0; index < 10000; index += 1) ring.push(index);
        assert.equal(ring.length, 10000);
        while (ring.length > 0) {
            const batch = ring.dequeueBatch(37);
            for (const item of batch) drained.push(item);
        }
        assert.equal(ring.length, 0);
    } finally {
        Array.prototype.shift = originalShift;
    }
    assert.equal(drained.length, 10000);
    assert.equal(drained[0], 0);
    assert.equal(drained[9999], 9999);
    assert.ok(drained.every((value, index) => value === index));
});

test('pipeline enqueueing a synchronous burst never calls Array.shift and drains in sequence order', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 32 });
    await pipeline.init();
    const receipts = [];
    const originalShift = Array.prototype.shift;
    Array.prototype.shift = function forbiddenShift() {
        throw new Error('Array.prototype.shift must not be used during enqueueWrites');
    };
    try {
        for (let index = 0; index < 300; index += 1) {
            receipts.push(pipeline.enqueueWrites([put('meta', `burst-${index}`, { key: `burst-${index}`, value: index })]));
        }
    } finally {
        Array.prototype.shift = originalShift;
    }
    assert.deepEqual(receipts.map(receipt => receipt.seq), Array.from({ length: 300 }, (_, index) => index + 1));
    assert.equal(pipeline.getPendingCount(), 300);
    await Promise.all(receipts.map(receipt => receipt.materialized));
    assert.equal(pipeline.getPendingCount(), 0);
    assert.equal((await driver.read('meta', 'burst-0')).value, 0);
    assert.equal((await driver.read('meta', 'burst-299')).value, 299);
    assert.equal(await driver.readAll('opJournal').then(rows => rows.length), 0);
    assert.equal(pipeline.getHealth().lastMaterializedSeq, 300);
    assert.ok(journalTransactions(driver).length >= Math.ceil(300 / 32));
    await pipeline.close();
});

test('group journal commit resolves durable at journal commit while materialized waits for domain writes', async () => {
    const driver = new MemoryLogicalDriver();
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes'));
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();

    const receipts = [];
    for (let index = 0; index < 5; index += 1) {
        const logicalId = `batch-${index}`;
        receipts.push(pipeline.enqueueWrites([
            put('nodes', logicalId, nodeRecord(logicalId, initialLabel(index), 1)),
            put('exportOutbox', logicalId, outboxRecord(logicalId, index + 1, 1))
        ]));
    }
    await Promise.all(receipts.map(receipt => receipt.durable));
    await gate.entered;

    let materializedResolved = 0;
    for (const receipt of receipts) receipt.materialized.then(() => { materializedResolved += 1; });
    await nextMacrotask();
    assert.equal(materializedResolved, 0, 'materialized must remain pending until the domain transaction commits');
    assert.equal(await driver.read('nodes', 'batch-0'), undefined);
    assert.equal((await driver.readAll('opJournal')).length, 5, 'journal rows must be durable while materialization is pending');

    const journalLogs = journalTransactions(driver);
    assert.equal(journalLogs.length, 1, 'the synchronous burst should group-commit one journal transaction');
    assert.equal(journalLogs[0].durability, 'default');
    assert.equal(journalLogs[0].operations.filter(operation => operation.store === 'opJournal' && operation.op === 'put').length, 5);
    assert.equal(journalLogs[0].operations.filter(operation => operation.store === 'meta' && operation.op === 'put').length, 1);

    gate.release();
    await Promise.all(receipts.map(receipt => receipt.materialized));
    gate.clear();
    assert.equal(materializedResolved, 5);
    for (let index = 0; index < 5; index += 1) {
        const logicalId = `batch-${index}`;
        assert.equal((await driver.read('nodes', logicalId)).label, initialLabel(index));
        assert.equal((await driver.read('exportOutbox', logicalId)).seq, index + 1);
    }
    assert.equal((await driver.readAll('opJournal')).length, 0);
    assert.equal((await driver.read('meta', 'lastAllocatedSeq')).value, receipts.at(-1).seq);
    assert.equal((await driver.read('meta', 'lastMaterializedSeq')).value, receipts.at(-1).seq);
    assert.equal(materializationTransactions(driver).length, 1);
    await pipeline.close();
});

test('strict durability propagates to journal transactions and strictByDefault can be overridden', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver, strictByDefault: true });
    await pipeline.init();

    const defaultStrict = pipeline.enqueueWrites([put('meta', 'strict-1', { key: 'strict-1', value: 1 })]);
    await defaultStrict.materialized;
    assert.equal(journalTransactions(driver).at(-1).durability, 'strict');

    const explicitLax = pipeline.enqueueWrites([put('meta', 'strict-2', { key: 'strict-2', value: 2 })], { strict: false });
    await explicitLax.materialized;
    assert.equal(journalTransactions(driver).at(-1).durability, 'default');

    const explicitStrict = pipeline.enqueueWrites([put('meta', 'strict-3', { key: 'strict-3', value: 3 })], { strict: true });
    await explicitStrict.materialized;
    assert.equal(journalTransactions(driver).at(-1).durability, 'strict');
    const health = pipeline.getHealth();
    assert.equal(health.strictDurabilitySupported, true);
    assert.equal(health.strictDurabilityRequests, 2);
    await pipeline.close();
});

test('deterministic replay after simulated kill preserves exact folded write-set values', async () => {
    const driver = new MemoryLogicalDriver();
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes'));
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();

    const receiptA = pipeline.enqueueWrites([
        put('nodes', 'kill-1', nodeRecord('kill-1', initialLabel(0), 3, 'persisted-before-kill')),
        put('exportOutbox', 'kill-1', outboxRecord('kill-1', 4, 3))
    ]);
    const receiptB = pipeline.enqueueWrites([
        put('nodes', 'kill-1', nodeRecord('kill-1', initialLabel(1), 4, 'final-value-after-commit')),
        put('exportOutbox', 'kill-1', outboxRecord('kill-1', 5, 4, { dirtyPosition: false }))
    ]);
    await Promise.all([receiptA.durable, receiptB.durable]);
    await gate.entered;

    const journalRows = await driver.readAll('opJournal');
    assert.equal(journalRows.length, 2);
    assert.equal(await driver.read('nodes', 'kill-1'), undefined, 'domain writes must not be committed before kill snapshot');

    // Snapshot the committed IndexedDB state at the crash point, then let a fresh pipeline replay it.
    const killedSnapshot = driver.clone();
    gate.release();
    await Promise.all([receiptA.materialized, receiptB.materialized]);

    const replayPipeline = new MutationPipeline({ store: killedSnapshot });
    await replayPipeline.init();
    const replayedNode = await killedSnapshot.read('nodes', 'kill-1');
    assert.equal(replayedNode.title, 'final-value-after-commit');
    assert.equal(replayedNode.label, initialLabel(1));
    assert.equal(replayedNode.revision, 4);
    const replayedOutbox = await killedSnapshot.read('exportOutbox', 'kill-1');
    assert.equal(replayedOutbox.seq, 5);
    assert.equal(replayedOutbox.revision, 4);
    assert.equal(replayedOutbox.dirtyPosition, false);
    assert.equal((await killedSnapshot.readAll('opJournal')).length, 0);
    assert.equal((await killedSnapshot.read('meta', 'lastMaterializedSeq')).value, receiptB.seq);

    // A second reopen with no journal rows is a no-op and preserves materialized records.
    const reopenPipeline = new MutationPipeline({ store: killedSnapshot });
    await reopenPipeline.init();
    assert.equal((await killedSnapshot.read('nodes', 'kill-1')).title, 'final-value-after-commit');
    assert.equal(await killedSnapshot.readAll('opJournal').then(rows => rows.length), 0);
    await replayPipeline.close();
    await reopenPipeline.close();
    gate.clear();
    await pipeline.close();
});

test('materialization abort rolls back both domain writes and journal deletion, then replay recovers', async () => {
    const driver = new MemoryLogicalDriver();
    const oldNode = nodeRecord('rollback-node', initialLabel(0), 1, 'old-title');
    await seed(driver, 'nodes', [oldNode]);
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();

    driver.failNextTransaction(new Error('materialization quota abort'), info => info.mode === 'readwrite' && info.storeNames.includes('nodes'));
    const receipt = pipeline.enqueueWrites([
        put('nodes', 'rollback-node', nodeRecord('rollback-node', initialLabel(2), 2, 'new-title')),
        put('exportOutbox', 'rollback-node', outboxRecord('rollback-node', 9, 2)),
        del('liveLinks', 999)
    ]);
    await receipt.durable;
    let materializedResolved = false;
    receipt.materialized.then(() => { materializedResolved = true; }, () => {});
    await assert.rejects(receipt.materialized, /materialization quota abort/);
    await assert.rejects(pipeline.materializePending(), /materialization quota abort/);
    assert.equal(materializedResolved, false);

    const afterAbortNode = await driver.read('nodes', 'rollback-node');
    assert.equal(afterAbortNode.title, 'old-title', 'domain write must roll back');
    assert.equal(afterAbortNode.revision, 1);
    assert.equal(await driver.read('exportOutbox', 'rollback-node'), undefined, 'outbox write must roll back');
    const lingeringJournal = await driver.readAll('opJournal');
    assert.equal(lingeringJournal.length, 1, 'journal row deletion must roll back with materialization');
    assert.equal(lingeringJournal[0].seq, receipt.seq);
    assert.equal(await driver.read('meta', 'lastMaterializedSeq'), undefined, 'materialized watermark must not advance on abort');
    const failedMaterialization = materializationTransactions(driver).at(-1);
    assert.equal(failedMaterialization.committed, false);
    assert.ok(failedMaterialization.operations.some(operation => operation.store === 'nodes' && operation.op === 'put'));
    assert.ok(failedMaterialization.operations.some(operation => operation.store === 'opJournal' && operation.op === 'delete'));

    // A fresh pipeline sees the durable journal row and deterministically completes materialization.
    const recoveryPipeline = new MutationPipeline({ store: driver });
    await recoveryPipeline.init();
    const recoveredNode = await driver.read('nodes', 'rollback-node');
    assert.equal(recoveredNode.title, 'new-title');
    assert.equal(recoveredNode.label, initialLabel(2));
    assert.equal(recoveredNode.revision, 2);
    assert.equal((await driver.read('exportOutbox', 'rollback-node')).seq, 9);
    assert.equal((await driver.readAll('opJournal')).length, 0);
    assert.equal((await driver.read('meta', 'lastMaterializedSeq')).value, receipt.seq);
    await pipeline.close();
    await recoveryPipeline.close();
});

test('two label swaps in one batch materialize without unique byContainerLabel collision', async () => {
    const driver = new MemoryLogicalDriver();
    await seed(driver, 'nodes', [
        nodeRecord('swap-a', initialLabel(0)),
        nodeRecord('swap-b', initialLabel(1))
    ]);
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();
    const receipt = pipeline.enqueueWrites([
        put('nodes', 'swap-a', nodeRecord('swap-a', initialLabel(1), 2)),
        put('nodes', 'swap-b', nodeRecord('swap-b', initialLabel(0), 2))
    ]);
    await receipt.materialized;
    assert.equal((await driver.read('nodes', 'swap-a')).label, initialLabel(1));
    assert.equal((await driver.read('nodes', 'swap-b')).label, initialLabel(0));
    assert.equal((await driver.read('nodes', 'swap-a')).revision, 2);
    assert.equal((await driver.read('nodes', 'swap-b')).revision, 2);
    const ordered = await driver.getAllByIndex('nodes', 'byContainerLabel', ['session-1', initialLabel(0)]);
    assert.equal(ordered.length, 1);
    assert.equal(ordered[0].logicalId, 'swap-b');
    // Temporary negative labels are only visible inside the uncommitted transaction; final records remain positive.
    for (const node of await driver.readAll('nodes')) assert.ok(node.label > 0);
    await pipeline.close();
});

test('write-set folding keeps the last update per record and delete wins over earlier put', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();

    const first = pipeline.enqueueWrites([
        put('nodes', 'folded', nodeRecord('folded', initialLabel(0), 1, 'first-title')),
        put('nodes', 'folded', nodeRecord('folded', initialLabel(0), 2, 'second-title')),
        put('exportOutbox', 'folded', outboxRecord('folded', 1, 1)),
        put('nodes', 'removed', nodeRecord('removed', initialLabel(1), 1, 'remove-me')),
        put('liveLinks', 77, { nativeTabId: 77, logicalId: 'removed', sessionId: 'session-1', windowId: 1, nativeGroupId: -1, lastKnownUrl: 'u', lastKnownTitle: 't', lastKnownIndex: 0, lastPersistedUrl: 'u', lastPersistedTitle: 't', updatedAt: 1 })
    ]);
    const second = pipeline.enqueueWrites([
        put('nodes', 'folded', nodeRecord('folded', initialLabel(0), 3, 'final-title')),
        put('exportOutbox', 'folded', outboxRecord('folded', 2, 3, { dirtyPosition: false })),
        del('nodes', 'removed'),
        del('liveLinks', 77)
    ]);
    assert.equal(first.seq + 1, second.seq);
    await Promise.all([first.materialized, second.materialized]);

    const foldedNode = await driver.read('nodes', 'folded');
    assert.equal(foldedNode.revision, 3);
    assert.equal(foldedNode.title, 'final-title');
    const foldedOutbox = await driver.read('exportOutbox', 'folded');
    assert.equal(foldedOutbox.seq, 2);
    assert.equal(foldedOutbox.revision, 3);
    assert.equal(foldedOutbox.dirtyPosition, false);
    assert.equal(await driver.read('nodes', 'removed'), undefined);
    assert.equal(await driver.read('liveLinks', 77), undefined);

    const materialized = materializationTransactions(driver).at(-1);
    const nodeOperations = materialized.operations.filter(operation => operation.store === 'nodes');
    // One delete for removed, plus exactly one temporary negative put and one final put for the single surviving folded node.
    assert.equal(nodeOperations.length, 3);
    assert.equal(nodeOperations.filter(operation => operation.op === 'put').length, 2);
    assert.equal(materialized.operations.filter(operation => operation.store === 'exportOutbox' && operation.op === 'put').length, 1);
    await pipeline.close();
});

test('journal write failure rejects durable, never resolves materialized, and leaves no partial rows', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();
    driver.failNextTransaction(new Error('quota exceeded'), info => info.mode === 'readwrite' && info.storeNames.includes('opJournal'));

    const first = pipeline.enqueueWrites([put('nodes', 'failed-1', nodeRecord('failed-1', initialLabel(0)))]);
    const second = pipeline.enqueueWrites([put('nodes', 'failed-2', nodeRecord('failed-2', initialLabel(1)))]);
    let materializedResolved = false;
    let materializedRejected = false;
    for (const receipt of [first, second]) {
        receipt.materialized.then(() => { materializedResolved = true; }, () => { materializedRejected = true; });
    }
    await assert.rejects(first.durable, /quota exceeded/);
    await assert.rejects(second.durable, /quota exceeded/);
    await assert.rejects(first.materialized, /quota exceeded/);
    await assert.rejects(second.materialized, /quota exceeded/);
    await nextMacrotask();
    assert.equal(materializedResolved, false, 'materialized must never report success after journal failure');
    assert.equal(materializedRejected, true);
    await assert.rejects(pipeline.materializePending(), /quota exceeded/);

    assert.equal((await driver.readAll('opJournal')).length, 0);
    assert.equal(await driver.read('meta', 'lastAllocatedSeq'), undefined);
    assert.equal(await driver.read('nodes', 'failed-1'), undefined);
    assert.equal(await driver.read('nodes', 'failed-2'), undefined);
    const failedJournal = journalTransactions(driver).at(-1);
    assert.equal(failedJournal.committed, false);
    assert.equal(failedJournal.operations.filter(operation => operation.store === 'opJournal' && operation.op === 'put').length, 2);
    assert.equal(pipeline.getHealth().pendingCount, 0);
    assert.match(String(pipeline.getHealth().terminalError), /quota exceeded/);
    await pipeline.close();
});

test('new operations during startup replay receive higher seq and execute only after replay', async () => {
    const driver = new MemoryLogicalDriver();
    const pendingSeq = 7;
    await driver.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
        tx.put('opJournal', {
            seq: pendingSeq,
            kind: 'write-set',
            writes: [
                put('nodes', 'replay-node', nodeRecord('replay-node', initialLabel(0), 1, 'from-journal')),
                put('exportOutbox', 'replay-node', outboxRecord('replay-node', 1, 1))
            ],
            createdAt: 100
        });
        tx.put('meta', { key: 'lastAllocatedSeq', value: pendingSeq });
        tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
    });
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes'));
    const pipeline = new MutationPipeline({ store: driver });
    const initPromise = pipeline.init();
    await gate.entered;

    const receipt = pipeline.enqueueWrites([
        put('nodes', 'replay-node', nodeRecord('replay-node', initialLabel(1), 2, 'after-replay')),
        put('exportOutbox', 'replay-node', outboxRecord('replay-node', 2, 2))
    ]);
    assert.equal(receipt.seq, pendingSeq + 1, 'new operation must allocate above every pending journal row');
    assert.equal(pipeline.getPendingCount(), 1);
    assert.equal((await driver.readAll('opJournal')).length, 1, 'new operation must not write its journal row before replay finishes');
    assert.equal(await driver.read('nodes', 'replay-node'), undefined);

    gate.release();
    await initPromise;
    await receipt.durable;
    await receipt.materialized;
    gate.clear();

    const finalNode = await driver.read('nodes', 'replay-node');
    assert.equal(finalNode.title, 'after-replay');
    assert.equal(finalNode.revision, 2);
    assert.equal(finalNode.label, initialLabel(1));
    assert.equal((await driver.read('exportOutbox', 'replay-node')).revision, 2);
    assert.equal((await driver.readAll('opJournal')).length, 0);
    assert.equal((await driver.read('meta', 'lastMaterializedSeq')).value, receipt.seq);
    assert.equal((await driver.read('meta', 'lastAllocatedSeq')).value, receipt.seq);
    const materialized = materializationTransactions(driver);
    assert.equal(materialized.length, 2);
    assert.equal(materialized[0].operations.some(operation => operation.store === 'nodes' && operation.op === 'put' && operation.key === 'replay-node'), true);
    assert.ok(materialized[0].committed && materialized[1].committed);
    await pipeline.close();
});

test('enqueueWrites deep-clones and freezes writes so later caller mutation cannot alter history', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();
    const value = nodeRecord('clone-node', initialLabel(0), 1, 'original-title');
    const writes = [put('nodes', 'clone-node', value)];
    const receipt = pipeline.enqueueWrites(writes);
    value.title = 'mutated-after-enqueue';
    writes[0].op = 'delete';
    writes.push(put('nodes', 'extra-node', nodeRecord('extra-node', initialLabel(1))));
    await receipt.materialized;
    const stored = await driver.read('nodes', 'clone-node');
    assert.equal(stored.title, 'original-title');
    assert.equal(stored.revision, 1);
    assert.equal(await driver.read('nodes', 'extra-node'), undefined);
    await pipeline.close();
});

test('close waits for queued operations to materialize and rejects later enqueues', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();
    const receipt = pipeline.enqueueWrites([put('meta', 'closing', { key: 'closing', value: 1 })]);
    await pipeline.close();
    await receipt.materialized;
    assert.equal((await driver.read('meta', 'closing')).value, 1);
    assert.equal(pipeline.getHealth().closed, true);
    assert.throws(() => pipeline.enqueueWrites([put('meta', 'late', { key: 'late', value: 2 })]), /closed/);
});

test('serial journal batches commit only their own batch maximum and fresh replay stays gap-free', async () => {
    const driver = new MemoryLogicalDriver();
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes'));
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 1 });
    await pipeline.init();

    const receipts = [];
    for (let index = 0; index < 3; index += 1) {
        const logicalId = `watermark-node-${index + 1}`;
        receipts.push(pipeline.enqueueWrites([
            put('nodes', logicalId, nodeRecord(logicalId, initialLabel(index), 1)),
            put('exportOutbox', logicalId, outboxRecord(logicalId, index + 1, 1))
        ]));
    }
    assert.deepEqual(receipts.map(receipt => receipt.seq), [1, 2, 3]);
    await Promise.all([receipts[0].durable, gate.entered]);

    const pausedJournalRows = await driver.readAll('opJournal');
    assert.deepEqual(pausedJournalRows.map(row => row.seq), [1], 'only the first serial batch may be journaled before materialization');
    assert.equal((await driver.read('meta', 'lastAllocatedSeq')).value, 1, 'meta.lastAllocatedSeq must equal the committed journal batch maximum');
    assert.equal((await driver.read('meta', 'lastMaterializedSeq'))?.value ?? 0, 0);
    assert.equal(await driver.read('nodes', 'watermark-node-1'), undefined);
    // Capture the durable crash snapshot while batch 1 materialization is paused; later enqueued seqs 2 and 3 were never journaled.
    const crashSnapshot = driver.clone();

    gate.release();
    await Promise.all(receipts.map(receipt => receipt.materialized));
    gate.clear();
    assert.equal((await driver.readAll('opJournal')).length, 0);
    assert.equal((await driver.read('meta', 'lastAllocatedSeq')).value, 3, 'normal full drain leaves lastAllocatedSeq at the final committed allocation');
    assert.equal((await driver.read('meta', 'lastMaterializedSeq')).value, 3);

    const recoveryPipeline = new MutationPipeline({ store: crashSnapshot, maxBatchSize: 1 });
    await recoveryPipeline.init();
    assert.equal(recoveryPipeline.getHealth().lastAllocatedSeq, 1);
    assert.equal(recoveryPipeline.getHealth().lastMaterializedSeq, 1);
    assert.equal((await crashSnapshot.read('nodes', 'watermark-node-1')).revision, 1);
    assert.equal(await crashSnapshot.read('nodes', 'watermark-node-2'), undefined, 'unjournaled items from the killed process must not appear');
    assert.equal((await crashSnapshot.readAll('opJournal')).length, 0);
    const nextReceipt = recoveryPipeline.enqueueWrites([put('meta', 'watermark-next', { key: 'watermark-next', value: 1 })]);
    assert.equal(nextReceipt.seq, 2, 'fresh replay must allocate above committed journal maxima without skipping a durable sequence');
    await nextReceipt.materialized;
    assert.equal((await crashSnapshot.read('meta', 'lastAllocatedSeq')).value, 2);
    assert.equal((await crashSnapshot.readAll('opJournal')).length, 0);
    assert.equal(new Set([1, nextReceipt.seq]).size, 2, 'existing journal rows must never share a sequence number');
    await recoveryPipeline.close();
    await pipeline.close();
});

test('ready resolves after watermark load so enqueues during gated replay allocate higher seq and run after replay', async () => {
    const driver = new MemoryLogicalDriver();
    const pendingSeq = 7;
    await driver.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
        tx.put('opJournal', {
            seq: pendingSeq,
            kind: 'write-set',
            writes: [
                put('nodes', 'ready-replay-node', nodeRecord('ready-replay-node', initialLabel(0), 1, 'from-journal')),
                put('exportOutbox', 'ready-replay-node', outboxRecord('ready-replay-node', 1, 1))
            ],
            createdAt: 100
        });
        tx.put('meta', { key: 'lastAllocatedSeq', value: pendingSeq });
        tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
    });
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes'));
    const pipeline = new MutationPipeline({ store: driver });
    assert.equal(typeof pipeline.ready.then, 'function', 'ready must be a public promise');
    const initPromise = pipeline.init();
    await gate.entered;
    await pipeline.ready;
    assert.equal(pipeline.getHealth().initialized, false, 'ready resolves before replay completion');

    const receipt = pipeline.enqueueWrites([
        put('nodes', 'ready-replay-node', nodeRecord('ready-replay-node', initialLabel(1), 2, 'after-ready')),
        put('exportOutbox', 'ready-replay-node', outboxRecord('ready-replay-node', 2, 2))
    ]);
    assert.equal(receipt.seq, pendingSeq + 1, 'enqueue after await ready must allocate above every pending journal row');
    assert.deepEqual((await driver.readAll('opJournal')).map(row => row.seq), [pendingSeq], 'new journal row must wait until replay finishes');
    assert.equal(await driver.read('nodes', 'ready-replay-node'), undefined);

    gate.release();
    await initPromise;
    await receipt.durable;
    await receipt.materialized;
    gate.clear();
    const finalNode = await driver.read('nodes', 'ready-replay-node');
    assert.equal(finalNode.title, 'after-ready');
    assert.equal(finalNode.label, initialLabel(1));
    assert.equal((await driver.readAll('opJournal')).length, 0);
    assert.equal((await driver.read('meta', 'lastAllocatedSeq')).value, receipt.seq);
    assert.equal((await driver.read('meta', 'lastMaterializedSeq')).value, receipt.seq);
    await pipeline.close();
});

test('enqueueWrites before ready throws a clear readiness error and ready alone can bootstrap enqueues', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    const initPromise = pipeline.init();
    assert.throws(() => pipeline.enqueueWrites([put('meta', 'too-early', { key: 'too-early', value: 1 })]), error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /await pipeline\.ready/);
        assert.doesNotMatch(error.message, /initialization failed/i);
        return true;
    });
    await pipeline.ready;
    await initPromise;
    assert.equal(pipeline.getHealth().lastAllocatedSeq, 0);
    assert.equal(await driver.read('meta', 'too-early'), undefined);
    const receipt = pipeline.enqueueWrites([put('meta', 'after-ready', { key: 'after-ready', value: 2 })]);
    assert.equal(receipt.seq, 1);
    await receipt.materialized;
    assert.equal((await driver.read('meta', 'after-ready')).value, 2);
    assert.equal((await driver.read('meta', 'lastAllocatedSeq')).value, 1);
    await pipeline.close();

    const readyOnlyDriver = new MemoryLogicalDriver();
    const readyOnlyPipeline = new MutationPipeline({ store: readyOnlyDriver });
    await readyOnlyPipeline.ready;
    const readyOnlyReceipt = readyOnlyPipeline.enqueueWrites([put('meta', 'ready-only', { key: 'ready-only', value: 3 })]);
    assert.equal(readyOnlyReceipt.seq, 1);
    await readyOnlyReceipt.materialized;
    assert.equal((await readyOnlyDriver.read('meta', 'ready-only')).value, 3);
    assert.equal(readyOnlyPipeline.getHealth().initialized, true);
    await readyOnlyPipeline.close();
});

test('init failure records a cached init error and enqueue reports initialization failure instead of not loaded', async () => {
    const driver = new MemoryLogicalDriver();
    const originalRead = driver.read.bind(driver);
    let readCalls = 0;
    driver.read = async (storeName, key) => {
        readCalls += 1;
        if (key === 'lastAllocatedSeq') throw new Error('metadata read failed probe');
        return originalRead(storeName, key);
    };
    const pipeline = new MutationPipeline({ store: driver });
    await assert.rejects(pipeline.init(), /metadata read failed probe/);
    const callsAfterFirstFailure = readCalls;
    assert.equal(pipeline.getHealth().initialized, false);
    assert.match(String(pipeline.getHealth().initError), /metadata read failed probe/);
    assert.match(String(pipeline.getHealth().terminalError), /metadata read failed probe/);
    await assert.rejects(pipeline.init(), /metadata read failed probe/, 'second init must return the cached failure');
    assert.equal(readCalls, callsAfterFirstFailure, 'cached failure must not restart metadata reads');
    await assert.rejects(pipeline.ready, /metadata read failed probe/);
    assert.throws(() => pipeline.enqueueWrites([put('meta', 'after-init-failure', { key: 'after-init-failure', value: 1 })]), error => {
        assert.match(error.message, /initialization failed/i);
        assert.match(error.message, /metadata read failed probe/);
        assert.doesNotMatch(error.message, /not loaded/i);
        return true;
    });
    await pipeline.close();
});

test('init validation and open failures are cached consistently across repeated init calls', async () => {
    const invalidDriver = new MemoryLogicalDriver();
    await invalidDriver.runTransaction(['opJournal'], 'readwrite', tx => {
        tx.put('opJournal', { seq: 3, kind: 'command', writes: [], createdAt: 1 });
    });
    const validationPipeline = new MutationPipeline({ store: invalidDriver });
    await assert.rejects(validationPipeline.init(), /Unsupported opJournal row kind/);
    await assert.rejects(validationPipeline.init(), /Unsupported opJournal row kind/);
    assert.match(String(validationPipeline.getHealth().initError), /Unsupported opJournal row kind/);
    await assert.rejects(validationPipeline.ready, /Unsupported opJournal row kind/);
    assert.throws(() => validationPipeline.enqueueWrites([put('meta', 'x', { key: 'x', value: 1 })]), /initialization failed/i);
    await validationPipeline.close();

    const failingOpenDriver = new MemoryLogicalDriver();
    failingOpenDriver.open = async () => { throw new Error('open failed probe'); };
    const openPipeline = new MutationPipeline({ store: failingOpenDriver });
    await assert.rejects(openPipeline.init(), /open failed probe/);
    await assert.rejects(openPipeline.init(), /open failed probe/);
    await assert.rejects(openPipeline.ready, /open failed probe/);
    assert.throws(() => openPipeline.enqueueWrites([put('meta', 'y', { key: 'y', value: 1 })]), /initialization failed.*open failed probe/i);
    await openPipeline.close();
});

test('runExclusive materializes prior journal rows first, blocks new writes while gated, and consumes no journal sequence', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();

    const earlier = pipeline.enqueueWrites([
        put('nodes', 'exclusive-before', nodeRecord('exclusive-before', initialLabel(0), 1, 'before-title')),
        put('exportOutbox', 'exclusive-before', outboxRecord('exclusive-before', 1, 1))
    ]);
    let taskStarted = false;
    let releaseTask;
    const taskGate = new Promise(resolve => { releaseTask = resolve; });
    let resolveEntered;
    const entered = new Promise(resolve => { resolveEntered = resolve; });
    let taskObservation = null;
    const exclusiveResult = pipeline.runExclusive(async () => {
        taskStarted = true;
        taskObservation = {
            node: await driver.read('nodes', 'exclusive-before'),
            outbox: await driver.read('exportOutbox', 'exclusive-before'),
            journalRows: await driver.readAll('opJournal')
        };
        resolveEntered();
        await taskGate;
        return 'exclusive-finished';
    });
    let later = null;
    // Calling runExclusive on an initialized pipeline enqueues synchronously, so this write is ordered behind the exclusive unit.
    const laterWrites = pipeline.enqueueWrites([
        put('nodes', 'exclusive-after', nodeRecord('exclusive-after', initialLabel(1), 1, 'after-title')),
        put('exportOutbox', 'exclusive-after', outboxRecord('exclusive-after', 2, 1))
    ]);
    assert.equal(earlier.seq, 1);
    assert.equal(laterWrites.seq, 2, 'exclusive unit must not consume a journal sequence');
    await entered;
    assert.equal(taskStarted, true);
    assert.equal(taskObservation.node.title, 'before-title', 'prior journal writes must materialize before the task starts');
    assert.equal(taskObservation.outbox.seq, 1);
    assert.equal(taskObservation.journalRows.length, 0, 'prior journal rows are deleted atomically before the task starts');

    // While the gated task runs, the later enqueued write must not journal or materialize any domain rows.
    await nextMacrotask();
    assert.equal(await driver.read('nodes', 'exclusive-after'), undefined);
    assert.equal(await driver.read('exportOutbox', 'exclusive-after'), undefined);
    assert.equal((await driver.readAll('opJournal')).length, 0, 'no journal transaction may run while the exclusive task is paused');
    let laterResolved = false;
    laterWrites.materialized.then(() => { laterResolved = true; });
    assert.equal(laterResolved, false);

    releaseTask();
    assert.equal(await exclusiveResult, 'exclusive-finished');
    later = await laterWrites.materialized;
    assert.equal(later, undefined);
    assert.equal((await driver.read('nodes', 'exclusive-after')).title, 'after-title');
    assert.equal((await driver.read('exportOutbox', 'exclusive-after')).seq, 2);
    assert.equal((await driver.readAll('opJournal')).length, 0);
    const health = pipeline.getHealth();
    assert.equal(health.lastAllocatedSeq, 2);
    assert.equal(health.lastMaterializedSeq, 2);
    assert.equal(health.terminalError, null);
    assert.equal(pipeline.getPendingCount(), 0);
    await pipeline.close();
});

test('runExclusive task rejection rejects only that caller and subsequent writes still materialize', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();

    const before = pipeline.enqueueWrites([put('meta', 'before-failure', { key: 'before-failure', value: 1 })]);
    await assert.rejects(
        () => pipeline.runExclusive(async () => { throw new Error('exclusive task failed'); }),
        /exclusive task failed/
    );
    await before.materialized;
    assert.equal(pipeline.getHealth().terminalError, null, 'task rejection must not mark the pipeline terminal');
    await pipeline.materializePending();

    const after = pipeline.enqueueWrites([put('meta', 'after-failure', { key: 'after-failure', value: 2 })]);
    assert.equal(after.seq, before.seq + 1, 'failed exclusive unit consumed no journal sequence');
    await after.materialized;
    assert.equal((await driver.read('meta', 'after-failure')).value, 2);
    assert.equal(pipeline.getHealth().terminalError, null);
    await pipeline.close();
});

test('materializePending and close wait for an earlier exclusive unit to finish', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();

    let releaseTask;
    const taskGate = new Promise(resolve => { releaseTask = resolve; });
    let resolveEntered;
    const entered = new Promise(resolve => { resolveEntered = resolve; });
    let taskFinished = false;
    const exclusivePromise = pipeline.runExclusive(async () => {
        resolveEntered();
        await taskGate;
        taskFinished = true;
        return 7;
    });
    const before = pipeline.enqueueWrites([put('meta', 'exclusive-barrier', { key: 'exclusive-barrier', value: 1 })]);
    await entered;

    let barrierResolved = false;
    const barrier = pipeline.materializePending().then(() => { barrierResolved = true; });
    let closeResolved = false;
    const closePromise = pipeline.close().then(() => { closeResolved = true; });
    await nextMacrotask();
    assert.equal(barrierResolved, false, 'materializePending must not resolve before an earlier exclusive unit finishes');
    assert.equal(closeResolved, false, 'close must not resolve before an earlier exclusive unit finishes');
    assert.equal(taskFinished, false);

    releaseTask();
    assert.equal(await exclusivePromise, 7);
    await barrier;
    await closePromise;
    assert.equal(barrierResolved, true);
    assert.equal(closeResolved, true);
    assert.equal(taskFinished, true);
    await before.materialized;
    assert.equal((await driver.read('meta', 'exclusive-barrier')).value, 1);
    assert.throws(() => pipeline.enqueueWrites([put('meta', 'late', { key: 'late', value: 1 })]), /closed/);
});

test('runExclusive before init awaits pipeline initialization and replay before running', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
        tx.put('opJournal', {
            seq: 4,
            kind: 'write-set',
            writes: [
                put('nodes', 'replay-exclusive', nodeRecord('replay-exclusive', initialLabel(0), 1, 'from-replay')),
                put('exportOutbox', 'replay-exclusive', outboxRecord('replay-exclusive', 1, 1))
            ],
            createdAt: 10
        });
        tx.put('meta', { key: 'lastAllocatedSeq', value: 4 });
        tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
    });
    const gate = armTransactionGate(driver, info => info.mode === 'readwrite' && info.storeNames.includes('nodes'));
    const pipeline = new MutationPipeline({ store: driver });
    let seenNode = null;
    const exclusivePromise = pipeline.runExclusive(async () => {
        seenNode = await driver.read('nodes', 'replay-exclusive');
        return 'after-replay';
    });
    await gate.entered;
    let settled = false;
    exclusivePromise.then(() => { settled = true; });
    await nextMacrotask();
    assert.equal(settled, false, 'exclusive task must wait for initialization replay to finish');
    gate.release();
    gate.clear();
    assert.equal(await exclusivePromise, 'after-replay');
    assert.equal(seenNode.title, 'from-replay');
    assert.equal((await driver.readAll('opJournal')).length, 0);
    assert.equal(pipeline.getHealth().initialized, true);
    assert.equal(pipeline.getHealth().lastAllocatedSeq, 4, 'exclusive unit consumed no journal sequence');
    await pipeline.close();
});

test('runExclusive validates its task argument and rejects on a closed pipeline', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();
    await assert.rejects(() => pipeline.runExclusive('not a function'), /task function/);
    await pipeline.close();
    await assert.rejects(() => pipeline.runExclusive(async () => undefined), /closed/);
});

test('enqueueWrites rejects reserved journal and meta writes plus invalid node labels without consuming sequences', async () => {
    const driver = new MemoryLogicalDriver();
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();
    const first = pipeline.enqueueWrites([put('meta', 'allowed', { key: 'allowed', value: 1 })]);
    assert.equal(first.seq, 1);
    assert.throws(() => pipeline.enqueueWrites([put('opJournal', 5, { seq: 5, kind: 'write-set', writes: [], createdAt: 1 })]), /Unsupported write target store "opJournal"/);
    assert.throws(() => pipeline.enqueueWrites([del('opJournal', 5)]), /Unsupported write target store "opJournal"/);
    assert.throws(() => pipeline.enqueueWrites([put('meta', 'lastAllocatedSeq', { key: 'lastAllocatedSeq', value: 99 })]), /lastAllocatedSeq/);
    assert.throws(() => pipeline.enqueueWrites([del('meta', 'lastAllocatedSeq')]), /lastAllocatedSeq/);
    assert.throws(() => pipeline.enqueueWrites([put('meta', 'lastMaterializedSeq', { key: 'lastMaterializedSeq', value: 99 })]), /lastMaterializedSeq/);
    assert.throws(() => pipeline.enqueueWrites([del('meta', 'lastMaterializedSeq')]), /lastMaterializedSeq/);
    const invalidLabels = [0, -1, -1048576, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1048576', null];
    for (const [index, badLabel] of invalidLabels.entries()) {
        const logicalId = `bad-label-${index}`;
        assert.throws(
            () => pipeline.enqueueWrites([put('nodes', logicalId, { ...nodeRecord(logicalId, 0), label: badLabel })]),
            /label/,
            `node label ${String(badLabel)} must be rejected`
        );
    }
    const second = pipeline.enqueueWrites([put('meta', 'allowed-2', { key: 'allowed-2', value: 2 })]);
    assert.equal(second.seq, 2, 'rejected writes must not consume sequence numbers');
    await Promise.all([first.materialized, second.materialized]);
    assert.equal((await driver.read('meta', 'allowed')).value, 1);
    assert.equal((await driver.read('meta', 'allowed-2')).value, 2);
    assert.equal((await driver.read('meta', 'lastAllocatedSeq')).value, 2);
    await pipeline.close();
});

test('batchGroup keeps a multi-entry plan in one materialization transaction beyond maxBatchSize', async () => {
    const driver = new MemoryLogicalDriver();
    await seed(driver, 'nodes', [
        nodeRecord('group-a', 1),
        nodeRecord('group-b', 2),
        nodeRecord('group-c', 3)
    ]);
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 1 });
    await pipeline.init();

    assert.throws(
        () => pipeline.enqueueWrites([put('meta', 'bad-group-empty', { key: 'bad-group-empty', value: 1 })], { batchGroup: '' }),
        /batchGroup/
    );
    assert.throws(
        () => pipeline.enqueueWrites([put('meta', 'bad-group-type', { key: 'bad-group-type', value: 1 })], { batchGroup: 7 }),
        /batchGroup/
    );

    const group = 'atomic-label-swap';
    const receipts = [
        pipeline.enqueueWrites([put('nodes', 'group-a', nodeRecord('group-a', 2))], { batchGroup: group }),
        pipeline.enqueueWrites([put('nodes', 'group-b', nodeRecord('group-b', 3))], { batchGroup: group }),
        pipeline.enqueueWrites([put('nodes', 'group-c', nodeRecord('group-c', 1))], { batchGroup: group })
    ];
    assert.deepEqual(receipts.map(receipt => receipt.seq), [1, 2, 3], 'invalid batchGroup options must not consume sequences');
    await Promise.all(receipts.map(receipt => receipt.materialized));

    assert.equal((await driver.read('nodes', 'group-a')).label, 2);
    assert.equal((await driver.read('nodes', 'group-b')).label, 3);
    assert.equal((await driver.read('nodes', 'group-c')).label, 1);
    assert.equal((await driver.readAll('opJournal')).length, 0);
    const journals = journalTransactions(driver);
    assert.equal(journals.length, 1, 'grouped entries must share one journal transaction');
    assert.equal(journals[0].operations.filter(operation => operation.store === 'opJournal' && operation.op === 'put').length, 3);
    const materializations = materializationTransactions(driver);
    assert.equal(materializations.length, 1, 'grouped entries must share one materialization transaction despite maxBatchSize=1');
    assert.equal(materializations[0].operations.filter(operation => operation.store === 'opJournal' && operation.op === 'delete').length, 3);
    await pipeline.close();
});

test('batchGroup batches stop at exclusive units and later groups wait behind runExclusive', async () => {
    const driver = new MemoryLogicalDriver();
    await seed(driver, 'nodes', [
        nodeRecord('first-a', 1),
        nodeRecord('first-b', 2),
        nodeRecord('late-a', 3),
        nodeRecord('late-b', 4)
    ]);
    const pipeline = new MutationPipeline({ store: driver, maxBatchSize: 1 });
    await pipeline.init();

    const firstReceipts = [
        pipeline.enqueueWrites([put('nodes', 'first-a', nodeRecord('first-a', 2))], { batchGroup: 'first-group' }),
        pipeline.enqueueWrites([put('nodes', 'first-b', nodeRecord('first-b', 1))], { batchGroup: 'first-group' })
    ];
    let exclusiveObservation = null;
    const exclusivePromise = pipeline.runExclusive(async () => {
        const nodes = new Map((await driver.readAll('nodes')).map(node => [node.logicalId, node]));
        exclusiveObservation = {
            firstA: nodes.get('first-a').label,
            firstB: nodes.get('first-b').label,
            lateA: nodes.get('late-a').label,
            lateB: nodes.get('late-b').label,
            journalRows: (await driver.readAll('opJournal')).length
        };
        return 'exclusive-boundary';
    });
    const lateReceipts = [
        pipeline.enqueueWrites([put('nodes', 'late-a', nodeRecord('late-a', 4))], { batchGroup: 'late-group' }),
        pipeline.enqueueWrites([put('nodes', 'late-b', nodeRecord('late-b', 3))], { batchGroup: 'late-group' })
    ];
    assert.equal(await exclusivePromise, 'exclusive-boundary');
    assert.deepEqual(exclusiveObservation, {
        firstA: 2,
        firstB: 1,
        lateA: 3,
        lateB: 4,
        journalRows: 0
    }, 'exclusive unit must run after the first group and before any later group is journaled or applied');
    await Promise.all([...firstReceipts, ...lateReceipts].map(receipt => receipt.materialized));
    const finalNodes = new Map((await driver.readAll('nodes')).map(node => [node.logicalId, node]));
    assert.equal(finalNodes.get('first-a').label, 2);
    assert.equal(finalNodes.get('first-b').label, 1);
    assert.equal(finalNodes.get('late-a').label, 4);
    assert.equal(finalNodes.get('late-b').label, 3);
    assert.equal((await driver.readAll('opJournal')).length, 0);
    assert.equal(materializationTransactions(driver).length, 2, 'the exclusive unit keeps the two groups in separate transactions');
    await pipeline.close();
});

test('replay groups persisted batchGroup rows atomically while legacy ungrouped rows keep maxBatchSize batching', async () => {
    const groupedDriver = new MemoryLogicalDriver();
    await seed(groupedDriver, 'nodes', [nodeRecord('replay-group-a', 1), nodeRecord('replay-group-b', 2)]);
    await groupedDriver.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
        tx.put('opJournal', {
            seq: 1,
            kind: 'write-set',
            batchGroup: 'persisted-swap',
            writes: [put('nodes', 'replay-group-a', nodeRecord('replay-group-a', 2))],
            createdAt: 1
        });
        tx.put('opJournal', {
            seq: 2,
            kind: 'write-set',
            batchGroup: 'persisted-swap',
            writes: [put('nodes', 'replay-group-b', nodeRecord('replay-group-b', 1))],
            createdAt: 2
        });
        tx.put('meta', { key: 'lastAllocatedSeq', value: 2 });
        tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
    });
    const groupedPipeline = new MutationPipeline({ store: groupedDriver, maxBatchSize: 1 });
    await groupedPipeline.init();
    assert.equal((await groupedDriver.read('nodes', 'replay-group-a')).label, 2);
    assert.equal((await groupedDriver.read('nodes', 'replay-group-b')).label, 1);
    assert.equal((await groupedDriver.readAll('opJournal')).length, 0);
    assert.equal(materializationTransactions(groupedDriver).length, 1, 'persisted batchGroup rows must replay in one transaction even with maxBatchSize=1');
    await groupedPipeline.close();

    const legacyDriver = new MemoryLogicalDriver();
    await legacyDriver.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
        tx.put('opJournal', {
            seq: 1,
            kind: 'write-set',
            writes: [put('meta', 'legacy-1', { key: 'legacy-1', value: 1 })],
            createdAt: 1
        });
        tx.put('opJournal', {
            seq: 2,
            kind: 'write-set',
            writes: [put('meta', 'legacy-2', { key: 'legacy-2', value: 2 })],
            createdAt: 2
        });
        tx.put('meta', { key: 'lastAllocatedSeq', value: 2 });
        tx.put('meta', { key: 'lastMaterializedSeq', value: 0 });
    });
    const legacyPipeline = new MutationPipeline({ store: legacyDriver, maxBatchSize: 1 });
    await legacyPipeline.init();
    assert.equal((await legacyDriver.read('meta', 'legacy-1')).value, 1);
    assert.equal((await legacyDriver.read('meta', 'legacy-2')).value, 2);
    assert.equal((await legacyDriver.readAll('opJournal')).length, 0);
    assert.equal(materializationTransactions(legacyDriver).length, 2, 'rows without a batchGroup keep one row per maxBatchSize=1 replay transaction');
    await legacyPipeline.close();
});

test('grouped batch materialization failure is terminal, rolls back atomically, and fresh replay recovers', async () => {
    const driver = new MemoryLogicalDriver();
    await seed(driver, 'nodes', [
        nodeRecord('group-fail-a', 1),
        nodeRecord('group-fail-b', 2),
        nodeRecord('group-fail-c', 3)
    ]);
    const pipeline = new MutationPipeline({ store: driver });
    await pipeline.init();
    driver.failNextTransaction('grouped materialization abort', info =>
        info.mode === 'readwrite' && info.storeNames.includes('nodes') && info.storeNames.includes('opJournal'));

    const group = 'atomic-failure-group';
    const receipts = [
        pipeline.enqueueWrites([put('nodes', 'group-fail-a', nodeRecord('group-fail-a', 2))], { batchGroup: group }),
        pipeline.enqueueWrites([put('nodes', 'group-fail-b', nodeRecord('group-fail-b', 3))], { batchGroup: group }),
        pipeline.enqueueWrites([put('nodes', 'group-fail-c', nodeRecord('group-fail-c', 1))], { batchGroup: group })
    ];
    const materializedOutcomes = receipts.map(receipt => receipt.materialized.then(() => null, error => error));
    await Promise.all(receipts.map(receipt => receipt.durable));
    const failures = await Promise.all(materializedOutcomes);
    for (const failure of failures) {
        assert.ok(failure instanceof Error, 'every grouped receipt must reject when the group transaction aborts');
        assert.match(failure.message, /grouped materialization abort/);
    }
    assert.match(String(pipeline.getHealth().terminalError), /grouped materialization abort/);
    assert.equal((await driver.read('nodes', 'group-fail-a')).label, 1, 'aborted transaction must roll back all node writes');
    assert.equal((await driver.read('nodes', 'group-fail-b')).label, 2);
    assert.equal((await driver.read('nodes', 'group-fail-c')).label, 3);
    const retainedRows = await driver.readAll('opJournal');
    assert.equal(retainedRows.length, 3, 'journal row deletion must roll back with the materialization transaction');
    assert.ok(retainedRows.every(row => row.batchGroup === group));
    await pipeline.close();

    const recoveryPipeline = new MutationPipeline({ store: driver, maxBatchSize: 1 });
    await recoveryPipeline.init();
    assert.equal((await driver.read('nodes', 'group-fail-a')).label, 2);
    assert.equal((await driver.read('nodes', 'group-fail-b')).label, 3);
    assert.equal((await driver.read('nodes', 'group-fail-c')).label, 1);
    assert.equal((await driver.readAll('opJournal')).length, 0);
    const materializations = materializationTransactions(driver);
    assert.equal(materializations.length, 2);
    assert.equal(materializations[0].committed, false);
    assert.equal(materializations[1].committed, true);
    await recoveryPipeline.close();
});

// Focused unit tests for the v2 direct atomic write-through primitives and the legacy v1 journal fold used during
// IndexedDB schema migration. Repository-level action-time durability, failure rollback, fresh-repository crash
// recovery and zero close/switch writes are covered by logical-repository.test.mjs, session-service.test.mjs,
// relabel-atomicity.test.mjs and live-tab-sync.test.mjs; this suite proves the low-level validation/folding contract.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    commitWriteSet,
    foldLegacyJournalRows,
    foldWrites,
    prepareWrites,
    validateWriteEntry
} from '../../src/core/atomic-write-set.js';
import {
    LEGACY_OP_JOURNAL_DEFINITION,
    SCHEMA_VERSION,
    STORE_DEFINITIONS,
    STORE_DEFINITION_BY_NAME,
    createDefaultMetaRecords
} from '../../src/core/store-schema.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

const nodeRecord = (logicalId, label, title = logicalId) => ({
    logicalId,
    sessionId: 'dw-session',
    kind: 'tab',
    containerId: 'dw-session',
    label,
    revision: 1,
    url: `https://dw.test/${logicalId}`,
    title,
    createdAt: 1,
    updatedAt: 1
});

const outboxRecord = (logicalId, revision, dirtyContent = true) => ({
    logicalId,
    seq: 1,
    operation: 'upsert',
    nodeKind: 'tab',
    bookmarkId: null,
    dirtyContent,
    dirtyPosition: false,
    dirtyGroupMeta: false,
    anchorLogicalId: null,
    positionRelation: null,
    tombstone: null,
    revision
});

test('schema v2 defines direct primary stores without opJournal or deferred sequence watermarks', () => {
    assert.equal(SCHEMA_VERSION, 2);
    assert.ok(STORE_DEFINITIONS.length >= 10);
    assert.equal(STORE_DEFINITIONS.some(definition => definition.name === 'opJournal'), false);
    assert.equal(STORE_DEFINITION_BY_NAME.has('opJournal'), false);
    assert.equal(LEGACY_OP_JOURNAL_DEFINITION.name, 'opJournal');
    assert.equal(LEGACY_OP_JOURNAL_DEFINITION.keyPath, 'seq');
    const metaRecords = createDefaultMetaRecords();
    assert.deepEqual(metaRecords.map(record => record.key).sort(), ['coreMigration', 'rootBookmarkFolderId', 'schemaVersion']);
    const schema = metaRecords.find(record => record.key === 'schemaVersion');
    assert.equal(schema.value, 2);
    assert.equal(metaRecords.some(record => record.key === 'lastAllocatedSeq' || record.key === 'lastMaterializedSeq'), false);
    // Every store definition is frozen metadata so runtime validation cannot mutate canonical schema declarations.
    assert.equal(Object.isFrozen(STORE_DEFINITION_BY_NAME.get('nodes').indexes[0]), true);
});

test('validateWriteEntry and prepareWrites reject malformed write sets before any transaction opens', () => {
    assert.deepEqual(validateWriteEntry({ store: 'nodes', op: 'delete', key: 'n1' }), { store: 'nodes', key: 'n1', op: 'delete' });
    const prepared = prepareWrites([{ store: 'nodes', op: 'put', key: 'n1', value: nodeRecord('n1', 5) }]);
    assert.equal(Object.isFrozen(prepared), true);
    assert.equal(Object.isFrozen(prepared[0].value), true);
    assert.throws(() => validateWriteEntry({ store: 'opJournal', op: 'delete', key: 1 }), /Unsupported write target store/);
    assert.throws(() => validateWriteEntry({ store: 'nodes', op: 'update', key: 'n1' }), /must be "put" or "delete"/);
    assert.throws(() => validateWriteEntry({ store: 'nodes', op: 'put', key: 'n1', value: null }), /requires a record object value/);
    assert.throws(() => validateWriteEntry({ store: 'nodes', op: 'put', key: 'n1', value: nodeRecord('different', 5) }), /must match the record primary key/);
    assert.throws(() => validateWriteEntry({ store: 'nodes', op: 'put', key: 'n1', value: nodeRecord('n1', 0) }), /positive safe-integer label/);
    assert.throws(() => validateWriteEntry({ store: 'nodes', op: 'put', key: 'n1', value: nodeRecord('n1', -5) }), /positive safe-integer label/);
    assert.throws(() => validateWriteEntry({ store: 'nodes', op: 'put', key: 'n1', value: nodeRecord('n1', 1.5) }), /positive safe-integer label/);
    assert.throws(() => prepareWrites('not-an-array'), /writes must be an array/);
    assert.throws(() => prepareWrites([{ store: 'meta', op: 'put', key: 'k', value: { key: 'k', fn: () => {} } }]), /structured-cloneable/);
    assert.deepEqual(validateWriteEntry({ store: 'nativeGroupLinks', op: 'delete', key: [1, 2] }), {
        store: 'nativeGroupLinks',
        key: [1, 2],
        op: 'delete'
    });
});

test('foldWrites keeps only the last write per store and key in first-seen order', () => {
    const writes = [
        { store: 'nodes', op: 'put', key: 'a', value: nodeRecord('a', 10, 'old') },
        { store: 'exportOutbox', op: 'put', key: 'a', value: outboxRecord('a', 1) },
        { store: 'nodes', op: 'put', key: 'a', value: nodeRecord('a', 20, 'new') },
        { store: 'exportOutbox', op: 'delete', key: 'a' },
        { store: 'nodes', op: 'put', key: 'b', value: nodeRecord('b', 30) }
    ];
    const folded = foldWrites(writes);
    assert.equal(folded.length, 3);
    assert.equal(folded[0].value.title, 'new');
    assert.equal(folded[1].op, 'delete');
    assert.equal(folded[2].value.logicalId, 'b');
});

test('commitWriteSet commits the complete folded write set in one strict transaction with two-phase node writes', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.open();
    const start = driver.transactionLog.length;
    // Recognize any Node response as resolved only after commitWriteSet resolves; memory driver applies atomically.
    await commitWriteSet(driver, [
        { store: 'nodes', op: 'put', key: 'a', value: nodeRecord('a', 10, 'A old') },
        { store: 'nodes', op: 'put', key: 'b', value: nodeRecord('b', 20) },
        { store: 'nodes', op: 'put', key: 'a', value: nodeRecord('a', 10, 'A final') },
        { store: 'exportOutbox', op: 'put', key: 'a', value: outboxRecord('a', 2) },
        { store: 'exportOutbox', op: 'delete', key: 'b' }
    ]);
    const tx = driver.transactionLog.slice(start).filter(info => info.mode === 'readwrite');
    assert.equal(tx.length, 1);
    assert.equal(tx[0].durability, 'strict');
    assert.equal(tx[0].committed, true);
    assert.equal((await driver.read('nodes', 'a')).title, 'A final');
    assert.equal((await driver.read('nodes', 'a')).label, 10);
    assert.equal((await driver.read('nodes', 'b')).label, 20);
    assert.equal((await driver.read('exportOutbox', 'a')).revision, 2);
    assert.equal(await driver.read('exportOutbox', 'b'), undefined);
    const nodePuts = tx[0].operations.filter(operation => operation.store === 'nodes' && operation.op === 'put');
    assert.equal(nodePuts.length, 4, 'each of the two distinct nodes receives one temporary negative and one final positive put');
    const outboxOps = tx[0].operations.filter(operation => operation.store === 'exportOutbox');
    assert.equal(outboxOps.length, 2);
    // Empty write arrays are a no-op that opens no transaction.
    const beforeEmpty = driver.transactionLog.length;
    await commitWriteSet(driver, []);
    assert.equal(driver.transactionLog.length, beforeEmpty);
});

test('commitWriteSet failure rolls back every record and primary indexes atomically so a retry commits once', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.open();
    await commitWriteSet(driver, [
        { store: 'nodes', op: 'put', key: 'a', value: nodeRecord('a', 10, 'A before') },
        { store: 'nodes', op: 'put', key: 'b', value: nodeRecord('b', 20, 'B before') }
    ]);
    driver.failNextTransaction('injected atomic write-set failure', info => info.mode === 'readwrite' && info.storeNames.includes('nodes'));
    const start = driver.transactionLog.length;
    await assert.rejects(() => commitWriteSet(driver, [
        { store: 'nodes', op: 'put', key: 'a', value: nodeRecord('a', 20, 'A swapped') },
        { store: 'nodes', op: 'put', key: 'b', value: nodeRecord('b', 10, 'B swapped') },
        { store: 'exportOutbox', op: 'put', key: 'a', value: outboxRecord('a', 2) }
    ]), /injected atomic write-set failure/);
    assert.equal((await driver.read('nodes', 'a')).title, 'A before');
    assert.equal((await driver.read('nodes', 'a')).label, 10);
    assert.equal((await driver.read('nodes', 'b')).title, 'B before');
    assert.equal((await driver.read('nodes', 'b')).label, 20);
    assert.equal(await driver.read('exportOutbox', 'a'), undefined);
    const failedTx = driver.transactionLog.slice(start).filter(info => info.mode === 'readwrite');
    assert.equal(failedTx.length, 1);
    assert.equal(failedTx[0].committed, false);

    // A retry swapping positive labels succeeds atomically via temporary negative labels and unique index re-check.
    await commitWriteSet(driver, [
        { store: 'nodes', op: 'put', key: 'a', value: nodeRecord('a', 20, 'A swapped') },
        { store: 'nodes', op: 'put', key: 'b', value: nodeRecord('b', 10, 'B swapped') },
        { store: 'exportOutbox', op: 'put', key: 'a', value: outboxRecord('a', 2) }
    ]);
    assert.equal((await driver.read('nodes', 'a')).title, 'A swapped');
    assert.equal((await driver.read('nodes', 'a')).label, 20);
    assert.equal((await driver.read('nodes', 'b')).title, 'B swapped');
    assert.equal((await driver.read('nodes', 'b')).label, 10);
    assert.equal((await driver.read('exportOutbox', 'a')).revision, 2);
});

test('foldLegacyJournalRows drains v1 write-sets in seq order, coalesces latest state and rejects corrupt rows', async () => {
    const folded = foldLegacyJournalRows([
        {
            seq: 3,
            kind: 'write-set',
            batchGroup: 'batch-2',
            writes: [
                { store: 'nodes', op: 'put', key: 'n1', value: nodeRecord('n1', 10, 'N1 seq3') },
                { store: 'exportOutbox', op: 'delete', key: 'n2' }
            ]
        },
        {
            seq: 1,
            kind: 'write-set',
            writes: [
                { store: 'nodes', op: 'put', key: 'n1', value: nodeRecord('n1', 10, 'N1 seq1') },
                { store: 'nodes', op: 'put', key: 'n2', value: nodeRecord('n2', 20, 'N2 seq1') },
                { store: 'exportOutbox', op: 'put', key: 'n2', value: outboxRecord('n2', 1) }
            ]
        },
        {
            seq: 2,
            kind: 'write-set',
            writes: [
                { store: 'liveLinks', op: 'put', key: 42, value: {
                    nativeTabId: 42,
                    logicalId: 'n1',
                    sessionId: 'dw-session',
                    windowId: 1,
                    nativeGroupId: -1,
                    lastKnownUrl: 'https://dw.test/n1',
                    lastKnownTitle: 'N1 seq1',
                    lastKnownIndex: 0,
                    lastPersistedUrl: 'https://dw.test/n1',
                    lastPersistedTitle: 'N1 seq1',
                    updatedAt: 2
                } }
            ]
        }
    ]);
    assert.equal(folded.rowCount, 3);
    assert.equal(folded.highestSeq, 3);
    const identities = folded.writes.map(write => `${write.store}:${write.op}:${write.key}`).sort();
    assert.deepEqual(identities, ['exportOutbox:delete:n2', 'liveLinks:put:42', 'nodes:put:n1', 'nodes:put:n2']);

    // Applying the folded drain to primary stores commits the exact last-K state in one direct transaction.
    const driver = new MemoryLogicalDriver();
    await driver.open();
    await commitWriteSet(driver, folded.writes);
    assert.equal((await driver.read('nodes', 'n1')).title, 'N1 seq3');
    assert.equal((await driver.read('nodes', 'n2')).title, 'N2 seq1');
    assert.equal(await driver.read('exportOutbox', 'n2'), undefined);
    assert.equal((await driver.read('liveLinks', 42)).logicalId, 'n1');

    // Empty journal is valid; malformed rows abort migration instead of partially applying.
    assert.deepEqual(foldLegacyJournalRows([]), { writes: [], highestSeq: 0, rowCount: 0 });
    assert.deepEqual(foldLegacyJournalRows(undefined), { writes: [], highestSeq: 0, rowCount: 0 });
    assert.throws(() => foldLegacyJournalRows([{ seq: 0, kind: 'write-set', writes: [] }]), /positive integer seq/);
    assert.throws(() => foldLegacyJournalRows([{ kind: 'write-set', writes: [] }]), /positive integer seq/);
    assert.throws(() => foldLegacyJournalRows([
        { seq: 1, kind: 'write-set', writes: [] },
        { seq: 1, kind: 'write-set', writes: [] }
    ]), /duplicate seq 1/);
    assert.throws(() => foldLegacyJournalRows([{ seq: 1, kind: 'checkpoint', writes: [] }]), /Unsupported opJournal row kind/);
    assert.throws(() => foldLegacyJournalRows([{ seq: 1, kind: 'write-set', writes: 'bad' }]), /missing its writes array/);
    assert.throws(() => foldLegacyJournalRows([{ seq: 1, kind: 'write-set', batchGroup: '', writes: [] }]), /invalid batchGroup/);
    assert.throws(() => foldLegacyJournalRows([{ seq: 1, kind: 'write-set', writes: [
        { store: 'nodes', op: 'put', key: 'bad', value: nodeRecord('bad', -1) }
    ] }]), /positive safe-integer label/, 'journal rows cannot smuggle negative final labels');
});

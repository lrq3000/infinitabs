import test from 'node:test';
import assert from 'node:assert/strict';

import {
    openDatabase,
    requestToPromise,
    transactionDone,
    openTransaction,
    makeRange,
    makeOnlyRange,
    makeAfterRange,
    makeBeforeRange
} from '../../src/core/indexeddb-driver.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';

class FakeRequest {
    constructor() {
        this.result = undefined;
        this.error = null;
        this.listeners = new Map();
        this.onsuccess = null;
        this.onerror = null;
    }

    addEventListener(type, listener) {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
    }

    removeEventListener(type, listener) {
        const list = this.listeners.get(type) ?? [];
        this.listeners.set(type, list.filter(item => item !== listener));
    }

    succeed(result) {
        this.result = result;
        for (const listener of this.listeners.get('success') ?? []) listener({ target: this });
        this.onsuccess?.({ target: this });
    }

    fail(error) {
        this.error = error;
        for (const listener of this.listeners.get('error') ?? []) listener({ target: this });
        this.onerror?.({ target: this });
    }
}

class FakeTransaction {
    constructor(durability = 'default') {
        this.durability = durability;
        this.error = null;
        this.listeners = new Map();
        this.readyState = 'active';
    }

    addEventListener(type, listener) {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
    }

    removeEventListener(type, listener) {
        const list = this.listeners.get(type) ?? [];
        this.listeners.set(type, list.filter(item => item !== listener));
    }

    emit(type, event = { target: this }) {
        for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
}

const nodeRecord = (logicalId, label, revision = 1) => ({
    logicalId,
    sessionId: 'session-1',
    kind: 'tab',
    containerId: 'session-1',
    label,
    revision
});

test('requestToPromise resolves request results and rejects request errors', async () => {
    const successRequest = new FakeRequest();
    const resolved = requestToPromise(successRequest);
    successRequest.succeed('value');
    assert.equal(await resolved, 'value');

    const failure = new Error('request failed');
    const failedRequest = new FakeRequest();
    const rejected = requestToPromise(failedRequest);
    failedRequest.fail(failure);
    await assert.rejects(rejected, error => error === failure);
});

test('transactionDone resolves only on complete and rejects on error or abort', async () => {
    let completed = false;
    const transaction = new FakeTransaction();
    const done = transactionDone(transaction).then(() => { completed = true; });
    await Promise.resolve();
    assert.equal(completed, false, 'transactionDone must not resolve before the complete event');
    transaction.emit('complete');
    await done;
    assert.equal(completed, true);

    const errorTransaction = new FakeTransaction();
    const errorPromise = transactionDone(errorTransaction);
    const boom = new Error('boom');
    errorTransaction.error = boom;
    errorTransaction.emit('error');
    await assert.rejects(errorPromise, error => error === boom);

    const abortTransaction = new FakeTransaction();
    const abortPromise = transactionDone(abortTransaction);
    abortTransaction.emit('abort');
    await assert.rejects(abortPromise, /aborted/i);
});

test('transactionDone rejects a strict durability mismatch instead of claiming an unverified flush', async () => {
    const transaction = new FakeTransaction('default');
    await assert.rejects(transactionDone(transaction, { durability: 'strict' }), /durability mismatch/i);
});

test('openTransaction forwards valid durability options and rejects invalid strings with TypeError', () => {
    const calls = [];
    const strictTransaction = new FakeTransaction('strict');
    const strictDb = {
        transaction(storeNames, mode, options) {
            calls.push({ storeNames, mode, options });
            return strictTransaction;
        }
    };
    assert.equal(openTransaction(strictDb, ['opJournal', 'meta'], 'readwrite', { durability: 'strict' }), strictTransaction);
    assert.deepEqual(calls[0], { storeNames: ['opJournal', 'meta'], mode: 'readwrite', options: { durability: 'strict' } });

    const relaxedTransaction = new FakeTransaction('relaxed');
    const relaxedCalls = [];
    const relaxedDb = {
        transaction(storeNames, mode, options) {
            relaxedCalls.push({ storeNames, mode, options });
            return relaxedTransaction;
        }
    };
    assert.equal(openTransaction(relaxedDb, 'meta', 'readwrite', { durability: 'relaxed' }), relaxedTransaction);
    assert.deepEqual(relaxedCalls[0], { storeNames: ['meta'], mode: 'readwrite', options: { durability: 'relaxed' } });

    let invalidAttempts = 0;
    const spyDb = {
        transaction() {
            invalidAttempts += 1;
            return new FakeTransaction('default');
        }
    };
    for (const invalidDurability of ['bogus', '', 'STRICT', null, 42, {}]) {
        assert.throws(
            () => openTransaction(spyDb, ['meta'], 'readwrite', { durability: invalidDurability }),
            TypeError,
            `durability ${String(invalidDurability)} must throw TypeError`
        );
    }
    assert.equal(invalidAttempts, 0, 'invalid durability strings must not open or fall back to a transaction');
});

test('openTransaction rejects unsupported, unverifiable, or mismatched strict durability instead of downgrading', () => {
    let unsupportedAttempts = 0;
    const unsupportedDb = {
        transaction(storeNames, mode, options) {
            unsupportedAttempts += 1;
            if (options) throw new TypeError('durability options unsupported');
            return new FakeTransaction('default');
        }
    };
    assert.throws(() => openTransaction(unsupportedDb, 'meta', 'readwrite', { durability: 'strict' }), error => {
        assert.equal(error.name, 'DurabilityUnsupportedError');
        assert.match(error.message, /strict/i);
        assert.match(String(error.cause?.message), /options unsupported/);
        return true;
    });
    assert.equal(unsupportedAttempts, 1, 'strict requests must not silently fall back to a default transaction');

    let unverifiableAborted = false;
    const unverifiableDb = {
        transaction() {
            return { abort() { unverifiableAborted = true; } };
        }
    };
    assert.throws(() => openTransaction(unverifiableDb, ['meta'], 'readwrite', { durability: 'strict' }), error => {
        assert.equal(error.name, 'DurabilityUnverifiableError');
        assert.match(error.message, /durability/i);
        return true;
    });
    assert.equal(unverifiableAborted, true, 'unverifiable strict transactions must be aborted instead of used');

    let mismatchAborted = false;
    const mismatchTransaction = new FakeTransaction('default');
    mismatchTransaction.abort = () => { mismatchAborted = true; };
    const mismatchDb = { transaction: () => mismatchTransaction };
    assert.throws(() => openTransaction(mismatchDb, ['meta'], 'readwrite', { durability: 'strict' }), error => {
        assert.equal(error.name, 'DurabilityMismatchError');
        assert.match(error.message, /requested "strict", received "default"/);
        return true;
    });
    assert.equal(mismatchAborted, true, 'mismatched strict transactions must be aborted instead of used');
});

test('transactionDone rejects strict durability when the transaction cannot verify it', async () => {
    const bareTransaction = { addEventListener() {}, removeEventListener() {} };
    await assert.rejects(transactionDone(bareTransaction, { durability: 'strict' }), /durability/i);
});

test('openDatabase creates, invokes upgrade callback, resolves, and rejects errors', async () => {
    const opened = [];
    const factory = {
        open(name, version) {
            const request = new FakeRequest();
            request.name = name;
            request.version = version;
            opened.push(request);
            return request;
        }
    };
    const upgradeCalls = [];
    const promise = openDatabase('unit-db', 1, (db, event) => upgradeCalls.push({ db, event }), factory);
    const request = opened[0];
    assert.equal(request.name, 'unit-db');
    assert.equal(request.version, 1);
    const db = { name: 'unit-db' };
    const transaction = {};
    const event = { target: { transaction } };
    request.result = db;
    request.onupgradeneeded(event);
    assert.equal(upgradeCalls.length, 1);
    assert.equal(upgradeCalls[0].db, db);
    assert.equal(upgradeCalls[0].event, event);
    request.succeed(db);
    assert.equal(await promise, db);

    const failingFactory = {
        open() {
            const failed = new FakeRequest();
            queueMicrotask(() => failed.fail(new Error('open failed')));
            return failed;
        }
    };
    await assert.rejects(openDatabase('bad-db', 1, () => {}, failingFactory), /open failed/);
});

test('makeRange helpers wrap the configured KeyRange implementation', () => {
    class FakeKeyRange {
        constructor(kind, lower, upper, lowerOpen, upperOpen) {
            Object.assign(this, { kind, lower, upper, lowerOpen, upperOpen });
        }
        static only(value) { return new FakeKeyRange('only', value, value, false, false); }
        static bound(lower, upper, lowerOpen, upperOpen) { return new FakeKeyRange('bound', lower, upper, lowerOpen, upperOpen); }
        static lowerBound(lower, lowerOpen) { return new FakeKeyRange('lower', lower, null, lowerOpen, false); }
        static upperBound(upper, upperOpen) { return new FakeKeyRange('upper', null, upper, false, upperOpen); }
    }
    const fakeFactory = { KeyRange: FakeKeyRange };
    assert.equal(makeRange(null, null, { idbFactory: fakeFactory }), null);
    const bound = makeRange([1, 2], [1, 3], { lowerOpen: true, idbFactory: fakeFactory });
    assert.deepEqual({ ...bound }, { kind: 'bound', lower: [1, 2], upper: [1, 3], lowerOpen: true, upperOpen: false });
    assert.equal(makeOnlyRange('k', { idbFactory: fakeFactory }).kind, 'only');
    assert.equal(makeAfterRange(4, { idbFactory: fakeFactory }).lowerOpen, true);
    assert.equal(makeBeforeRange(4, { idbFactory: fakeFactory }).upperOpen, true);
});

test('MemoryLogicalDriver commits multiple stores atomically and rolls back on thrown scope errors', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.open();
    await driver.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
        tx.put('opJournal', { seq: 1, kind: 'write-set', writes: [], createdAt: 1 });
        tx.put('opJournal', { seq: 2, kind: 'write-set', writes: [], createdAt: 2 });
        tx.put('meta', { key: 'lastAllocatedSeq', value: 2 });
    });
    await driver.runTransaction(['nodes', 'exportOutbox', 'opJournal'], 'readwrite', tx => {
        tx.put('nodes', nodeRecord('node-1', 1048576));
        tx.put('exportOutbox', {
            logicalId: 'node-1', seq: 1, operation: 'upsert', nodeKind: 'tab', bookmarkId: null,
            dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false, tombstone: null, revision: 1
        });
        tx.delete('opJournal', 1);
    });
    assert.equal((await driver.read('nodes', 'node-1')).label, 1048576);
    assert.equal((await driver.read('exportOutbox', 'node-1')).revision, 1);
    assert.equal(await driver.read('opJournal', 1), undefined);
    assert.equal((await driver.read('opJournal', 2)).seq, 2);

    await assert.rejects(driver.runTransaction(['nodes', 'exportOutbox', 'opJournal'], 'readwrite', tx => {
        tx.put('nodes', nodeRecord('node-2', 2097152));
        tx.put('exportOutbox', {
            logicalId: 'node-2', seq: 2, operation: 'upsert', nodeKind: 'tab', bookmarkId: null,
            dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: false, tombstone: null, revision: 1
        });
        tx.delete('opJournal', 2);
        throw new Error('simulated abort');
    }), /simulated abort/);
    assert.equal(await driver.read('nodes', 'node-2'), undefined);
    assert.equal(await driver.read('exportOutbox', 'node-2'), undefined);
    assert.equal((await driver.read('opJournal', 2)).seq, 2, 'journal deletion must roll back with failed materialization');
});

test('MemoryLogicalDriver enforces unique indexes, rejects async scopes, and supports two-phase label swaps', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', nodeRecord('a', 1048576));
        tx.put('nodes', nodeRecord('b', 2097152));
    });
    await assert.rejects(driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', nodeRecord('c', 1048576));
    }), /ConstraintError/);
    assert.equal(await driver.read('nodes', 'c'), undefined);

    // A direct final-label swap collides mid-transaction, proving the two-phase temporary labels are genuinely necessary.
    await assert.rejects(driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', nodeRecord('a', 2097152));
        tx.put('nodes', nodeRecord('b', 1048576));
    }), /ConstraintError/);
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', { ...nodeRecord('a', 2097152), label: -1 });
        tx.put('nodes', { ...nodeRecord('b', 1048576), label: -2 });
        tx.put('nodes', nodeRecord('a', 2097152));
        tx.put('nodes', nodeRecord('b', 1048576));
    });
    assert.equal((await driver.read('nodes', 'a')).label, 2097152);
    assert.equal((await driver.read('nodes', 'b')).label, 1048576);

    await assert.rejects(driver.runTransaction(['nodes'], 'readwrite', tx => Promise.resolve(tx.put('nodes', nodeRecord('d', 3145728)))), /synchronous/);
    assert.equal(await driver.read('nodes', 'd'), undefined);
});

test('MemoryLogicalDriver records strict durability, rejects readonly writes, and clones snapshots independently', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.runTransaction(['meta'], 'readwrite', tx => tx.put('meta', { key: 'strict', value: 1 }), { durability: 'strict' });
    assert.equal(driver.transactionLog.at(-1).durability, 'strict');
    assert.equal(driver.lastTransactionDurability, 'strict');
    await assert.rejects(driver.runTransaction(['meta'], 'readonly', tx => tx.put('meta', { key: 'forbidden', value: 1 })), /ReadOnlyError/);
    assert.equal(await driver.read('meta', 'forbidden'), undefined);
    await assert.rejects(
        driver.runTransaction(['meta'], 'readwrite', tx => tx.put('meta', { key: 'invalid-durability', value: 1 }), { durability: 'bogus' }),
        TypeError
    );
    assert.equal(await driver.read('meta', 'invalid-durability'), undefined);

    const snapshot = driver.clone();
    await driver.runTransaction(['meta'], 'readwrite', tx => tx.put('meta', { key: 'after-clone', value: 2 }));
    assert.equal(await snapshot.read('meta', 'after-clone'), undefined);
    assert.equal((await driver.read('meta', 'after-clone')).value, 2);
});

test('MemoryLogicalDriver readonly transactions never overwrite a concurrent readwrite commit', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.runTransaction(['meta'], 'readwrite', tx => {
        tx.put('meta', { key: 'readonly-target', value: 0 });
    });
    // Start a writer and let it stage its update while the committed map still holds the old value; the writer's final commit is now queued as a microtask.
    const writerPromise = driver.runTransaction(['meta'], 'readwrite', tx => {
        tx.put('meta', { key: 'readonly-target', value: 1 });
    });
    await Promise.resolve();
    // Starting the readonly snapshot here reads the old committed state and yields its (buggy) commit microtask after the writer's commit microtask.
    const readerPromise = driver.runTransaction(['meta'], 'readonly', () => {});
    await Promise.all([writerPromise, readerPromise]);
    assert.equal((await driver.read('meta', 'readonly-target')).value, 1, 'readonly transaction must never replace #stores with a stale staged snapshot');
});

test('MemoryLogicalDriver transaction read helpers match LogicalStore semantics and see staged writes', async () => {
    const driver = new MemoryLogicalDriver();
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', { ...nodeRecord('node-a', 1048576), sessionId: 'session-x' });
        tx.put('nodes', { ...nodeRecord('node-b', 2097152), sessionId: 'session-x' });
        tx.put('nodes', { ...nodeRecord('node-c', 3145728), sessionId: 'session-y' });
    });
    let observed;
    await driver.runTransaction(['nodes'], 'readwrite', tx => {
        tx.put('nodes', { ...nodeRecord('node-d', 4194304), sessionId: 'session-x' });
        const direct = tx.get('nodes', 'node-d');
        const missing = tx.get('nodes', 'missing-node');
        const all = tx.getAll('nodes');
        const filtered = tx.getAll('nodes', 'node-b');
        const firstByIndex = tx.getByIndex('nodes', 'bySessionId', 'session-x');
        const allByIndex = tx.getAllByIndex('nodes', 'bySessionId', 'session-x');
        direct.title = 'mutated-returned-clone';
        observed = { direct, missing, all, filtered, firstByIndex, allByIndex };
    });
    assert.equal(observed.direct.logicalId, 'node-d');
    assert.equal(observed.missing, undefined);
    assert.deepEqual(observed.all.map(record => record.logicalId), ['node-a', 'node-b', 'node-c', 'node-d']);
    assert.deepEqual(observed.filtered.map(record => record.logicalId), ['node-b']);
    assert.equal(observed.firstByIndex.logicalId, 'node-a');
    assert.deepEqual(observed.allByIndex.map(record => record.logicalId), ['node-a', 'node-b', 'node-d']);
    assert.equal((await driver.read('nodes', 'node-d')).title, undefined, 'helper results must be defensive clones');

    await assert.rejects(driver.runTransaction(['meta'], 'readonly', tx => tx.get('nodes', 'node-a')), /outside this transaction/i);
    await assert.rejects(driver.runTransaction(['nodes'], 'readonly', tx => tx.getByIndex('nodes', 'missingIndex', 'x')), /Unknown index/);
    await assert.rejects(
        driver.runTransaction(['nodes'], 'readonly', tx => Promise.resolve(tx.get('nodes', 'node-a'))),
        /synchronous/
    );
    let readonlyView;
    await driver.runTransaction(['nodes'], 'readonly', tx => {
        readonlyView = {
            one: tx.get('nodes', 'node-a'),
            allByIndex: tx.getAllByIndex('nodes', 'bySessionId', 'session-x')
        };
    });
    assert.equal(readonlyView.one.logicalId, 'node-a');
    assert.deepEqual(readonlyView.allByIndex.map(record => record.logicalId), ['node-a', 'node-b', 'node-d']);
});

test('MemoryLogicalDriver queryContainerPage reports real neighbor existence across arbitrary label bounds', async () => {
    const driver = new MemoryLogicalDriver();
    const labels = [1048576, 2097152, 3145728, 4194304, 5242880];
    const allIds = ['page-node-0', 'page-node-1', 'page-node-2', 'page-node-3', 'page-node-4'];
    await driver.runTransaction(['sessions', 'nodes'], 'readwrite', tx => {
        tx.put('sessions', {
            sessionId: 'container-page', name: 'Container Page', createdAt: 1, updatedAt: 1,
            lastActiveLogicalId: null, lastBoundWindowId: null,
            logicalTabCount: 5, rootItemCount: 5, revision: 1
        });
        labels.forEach((label, index) => {
            tx.put('nodes', {
                logicalId: allIds[index], sessionId: 'container-page', kind: 'tab',
                containerId: 'container-page', label, revision: 1,
                url: `https://example.test/${index}`, title: `Page ${index}`
            });
        });
    });
    const query = async options => {
        const page = await driver.queryContainerPage('container-page', options);
        assert.ok(page.items.length <= (options.limit ?? 100), 'page items must remain within the requested limit');
        return {
            items: page.items.map(item => item.logicalId),
            labels: page.items.map(item => item.label),
            hasMoreBefore: page.hasMoreBefore,
            hasMoreAfter: page.hasMoreAfter,
            childCount: page.childCount
        };
    };

    assert.deepEqual(await query({ limit: 10 }), { items: allIds, labels, hasMoreBefore: false, hasMoreAfter: false, childCount: 5 });
    assert.deepEqual(await query({ limit: 2 }), { items: allIds.slice(0, 2), labels: labels.slice(0, 2), hasMoreBefore: false, hasMoreAfter: true, childCount: 5 });

    // afterLabel before the first item must not report a false hasMoreBefore solely because afterLabel is non-null.
    assert.deepEqual(await query({ afterLabel: 1, limit: 2 }), { items: allIds.slice(0, 2), labels: labels.slice(0, 2), hasMoreBefore: false, hasMoreAfter: true, childCount: 5 });
    assert.deepEqual(await query({ afterLabel: labels[0], limit: 10 }), { items: allIds.slice(1), labels: labels.slice(1), hasMoreBefore: true, hasMoreAfter: false, childCount: 5 });
    assert.deepEqual(await query({ afterLabel: labels[1], limit: 2 }), { items: allIds.slice(2, 4), labels: labels.slice(2, 4), hasMoreBefore: true, hasMoreAfter: true, childCount: 5 });
    assert.deepEqual(await query({ afterLabel: labels[1] + 1, limit: 2 }), { items: allIds.slice(2, 4), labels: labels.slice(2, 4), hasMoreBefore: true, hasMoreAfter: true, childCount: 5 });
    assert.deepEqual(await query({ afterLabel: labels[3], limit: 1 }), { items: ['page-node-4'], labels: [labels[4]], hasMoreBefore: true, hasMoreAfter: false, childCount: 5 });
    assert.deepEqual(await query({ afterLabel: labels[4], limit: 2 }), { items: [], labels: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 5 });
    assert.deepEqual(await query({ afterLabel: Number.MAX_SAFE_INTEGER, limit: 2 }), { items: [], labels: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 5 });

    // beforeLabel bounds, including beyond the last item where the old non-null beforeLabel heuristic reported a false hasMoreAfter.
    assert.deepEqual(await query({ beforeLabel: 0, limit: 2 }), { items: [], labels: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 5 });
    assert.deepEqual(await query({ beforeLabel: labels[0], limit: 2 }), { items: [], labels: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 5 });
    assert.deepEqual(await query({ beforeLabel: labels[1], limit: 1 }), { items: [allIds[0]], labels: [labels[0]], hasMoreBefore: false, hasMoreAfter: true, childCount: 5 });
    assert.deepEqual(await query({ beforeLabel: labels[2] + 1, limit: 2 }), { items: allIds.slice(1, 3), labels: labels.slice(1, 3), hasMoreBefore: true, hasMoreAfter: true, childCount: 5 });
    assert.deepEqual(await query({ beforeLabel: labels[3], limit: 2 }), { items: allIds.slice(1, 3), labels: labels.slice(1, 3), hasMoreBefore: true, hasMoreAfter: true, childCount: 5 });
    assert.deepEqual(await query({ beforeLabel: labels[4], limit: 10 }), { items: allIds.slice(0, 4), labels: labels.slice(0, 4), hasMoreBefore: false, hasMoreAfter: true, childCount: 5 });
    assert.deepEqual(await query({ beforeLabel: labels[4] + 1, limit: 10 }), { items: allIds, labels, hasMoreBefore: false, hasMoreAfter: false, childCount: 5 });

    // Bounded interval and empty interval between adjacent items.
    assert.deepEqual(await query({ afterLabel: labels[0], beforeLabel: labels[4], limit: 10 }), { items: allIds.slice(1, 4), labels: labels.slice(1, 4), hasMoreBefore: true, hasMoreAfter: true, childCount: 5 });
    assert.deepEqual(await query({ afterLabel: labels[1], beforeLabel: labels[1] + 1, limit: 5 }), { items: [], labels: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 5 });
});

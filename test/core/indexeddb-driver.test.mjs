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

test('openTransaction forwards strict durability options and falls back when the factory rejects them', () => {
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

    const fallbackTransaction = new FakeTransaction('default');
    let attempts = 0;
    const fallbackDb = {
        transaction(storeNames, mode, options) {
            attempts += 1;
            if (options) throw new TypeError('durability options unsupported');
            return fallbackTransaction;
        }
    };
    assert.equal(openTransaction(fallbackDb, 'meta', 'readwrite', { durability: 'strict' }), fallbackTransaction);
    assert.equal(attempts, 2);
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

    const snapshot = driver.clone();
    await driver.runTransaction(['meta'], 'readwrite', tx => tx.put('meta', { key: 'after-clone', value: 2 }));
    assert.equal(await snapshot.read('meta', 'after-clone'), undefined);
    assert.equal((await driver.read('meta', 'after-clone')).value, 2);
});

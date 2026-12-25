// Direct, action-time atomic writes to the actual primary IndexedDB stores.
// Producers submit one complete precomputed write set for an accepted action; this module validates, folds and applies it in one strict transaction with no deferred pipeline state.

import { STORE_DEFINITION_BY_NAME } from './store-schema.js';

const normalizeKey = key => {
    if (Array.isArray(key)) return key.map(normalizeKey);
    if (typeof key === 'number') {
        if (!Number.isFinite(key)) throw new TypeError('Write key numbers must be finite');
        return Object.is(key, -0) ? 0 : key;
    }
    if (typeof key === 'string') return key;
    throw new TypeError('Write keys must be strings, finite numbers, or compound arrays of those key types');
};

const encodeKey = key => JSON.stringify(normalizeKey(key));
const writeIdentity = (store, key) => `${store}\u0000${encodeKey(key)}`;

const deepFreeze = value => {
    if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
    if (Array.isArray(value)) {
        for (const item of value) deepFreeze(item);
        Object.freeze(value);
        return value;
    }
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
    return value;
};

const expectedPrimaryKey = (definition, record) => {
    if (Array.isArray(definition.keyPath)) {
        const parts = definition.keyPath.map(path => record?.[path]);
        if (parts.some(part => part === undefined || part === null)) {
            throw new TypeError(`Write value for store "${definition.name}" is missing a primary key path component`);
        }
        return parts.map(normalizeKey);
    }
    const key = record?.[definition.keyPath];
    if (key === undefined || key === null) {
        throw new TypeError(`Write value for store "${definition.name}" is missing primary key "${definition.keyPath}"`);
    }
    return normalizeKey(key);
};

/** Validates one precomputed write entry so malformed operations fail before any IndexedDB transaction opens. */
export const validateWriteEntry = entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new TypeError('Each write entry must be an object');
    }
    const { store, key, op, value } = entry;
    if (typeof store !== 'string' || !STORE_DEFINITION_BY_NAME.has(store)) {
        throw new TypeError(`Unsupported write target store "${String(store)}"`);
    }
    const normalizedKey = normalizeKey(key);
    if (op !== 'put' && op !== 'delete') {
        throw new TypeError(`Write operation for "${store}" must be "put" or "delete"`);
    }
    if (op === 'delete') {
        return { store, key: normalizedKey, op };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`Put write for "${store}" requires a record object value`);
    }
    const definition = STORE_DEFINITION_BY_NAME.get(store);
    const primaryKey = expectedPrimaryKey(definition, value);
    if (encodeKey(primaryKey) !== encodeKey(normalizedKey)) {
        throw new TypeError(`Write key for store "${store}" must match the record primary key`);
    }
    if (store === 'nodes' && (!Number.isSafeInteger(value.label) || value.label <= 0)) {
        // Negative labels are an internal two-phase atomic apply trick only; callers always submit final positive safe-integer labels.
        throw new TypeError(`Node write for "${String(normalizedKey)}" requires a positive safe-integer label`);
    }
    return { store, key: normalizedKey, op, value };
};

/** Deep-clones, validates and freezes one action's complete write set before the caller releases any optimistic state. */
export const prepareWrites = writes => {
    if (!Array.isArray(writes)) throw new TypeError('writes must be an array');
    let cloned;
    try {
        cloned = structuredClone(writes);
    } catch (error) {
        throw new TypeError(`writes must be structured-cloneable: ${error.message}`);
    }
    return deepFreeze(cloned.map(validateWriteEntry));
};

/** Folds repeated writes by (store, key) in order; the last put/delete for each identity wins. */
export const foldWrites = writes => {
    const folded = new Map();
    for (const write of writes) folded.set(writeIdentity(write.store, write.key), write);
    return [...folded.values()];
};

/**
 * Applies already validated/folded write entries synchronously inside one IndexedDB transaction.
 * Nodes are first moved to unique negative labels or deleted, freeing old [containerId,label] unique index keys before final positive labels are written.
 */
export const applyFoldedWrites = (tx, writes) => {
    const nodePuts = [];
    const nodeDeletes = [];
    const otherPuts = [];
    const otherDeletes = [];
    for (const write of writes) {
        if (write.store === 'nodes') {
            if (write.op === 'put') nodePuts.push(write);
            else nodeDeletes.push(write);
        } else if (write.op === 'put') {
            otherPuts.push(write);
        } else {
            otherDeletes.push(write);
        }
    }
    // Pass 1: remove deleted rows and temporarily move changed nodes onto unique negative labels so swapped/permuted positive labels never collide.
    for (const write of nodeDeletes) tx.delete('nodes', write.key);
    for (const write of otherDeletes) tx.delete(write.store, write.key);
    nodePuts.forEach((write, index) => {
        tx.put('nodes', { ...write.value, label: -(index + 1) });
    });
    // Pass 2: write final positive labels and all other final records; readers only observe the transaction's committed final state.
    for (const write of nodePuts) tx.put('nodes', write.value);
    for (const write of otherPuts) tx.put(write.store, write.value);
};

/**
 * Atomically commits one accepted action's complete write set to the primary stores.
 * Always uses strict durability so a resolved call means the logical effect survived the transaction commit; any failure aborts every record together.
 */
export async function commitWriteSet(store, writes, { durability = 'strict' } = {}) {
    const prepared = prepareWrites(writes);
    if (prepared.length === 0) return;
    const folded = foldWrites(prepared);
    const storeNames = [...new Set(folded.map(write => write.store))];
    await store.runTransaction(storeNames, 'readwrite', tx => {
        applyFoldedWrites(tx, folded);
    }, { durability });
}

/**
 * Validates and folds historical v1 opJournal rows in ascending seq order for schema migration.
 * Each row is a self-contained precomputed write set; later rows override earlier records for the same identity.
 */
export function foldLegacyJournalRows(rows) {
    const list = Array.isArray(rows) ? [...rows] : [];
    list.sort((left, right) => Number(left?.seq) - Number(right?.seq));
    const folded = new Map();
    const seenSeqs = new Set();
    let highestSeq = 0;
    for (const row of list) {
        if (!row || !Number.isSafeInteger(row.seq) || row.seq < 1) {
            throw new Error('opJournal contains a row without a positive integer seq');
        }
        if (seenSeqs.has(row.seq)) throw new Error(`opJournal contains duplicate seq ${row.seq}`);
        seenSeqs.add(row.seq);
        if (row.kind !== 'write-set') {
            throw new Error(`Unsupported opJournal row kind "${String(row.kind)}" at seq ${row.seq}`);
        }
        if (!Array.isArray(row.writes)) {
            throw new Error(`opJournal row at seq ${row.seq} is missing its writes array`);
        }
        if (row.batchGroup !== undefined && row.batchGroup !== null
            && (typeof row.batchGroup !== 'string' || row.batchGroup.length === 0)) {
            throw new Error(`opJournal row at seq ${row.seq} has an invalid batchGroup`);
        }
        for (const write of prepareWrites(row.writes)) {
            folded.set(writeIdentity(write.store, write.key), write);
        }
        highestSeq = row.seq;
    }
    return {
        writes: [...folded.values()],
        highestSeq,
        rowCount: list.length
    };
}

// Deterministic in-memory driver with IndexedDB-like transactions, unique indexes, and snapshot isolation. Node unit tests use it to prove serial pipeline semantics without replacing the real Chromium IndexedDB suite.

import { STORE_DEFINITIONS, STORE_DEFINITION_BY_NAME } from '../../src/core/logical-store.js';
import { validateTransactionDurability } from '../../src/core/indexeddb-driver.js';
import { MAX_LABEL } from '../../src/core/order-labels.js';

const keyTypeRank = value => {
    if (typeof value === 'number') return 0;
    if (typeof value === 'string') return 2;
    if (Array.isArray(value)) return 4;
    throw new TypeError(`Unsupported key type: ${typeof value}`);
};

/** Compares two IndexedDB-like keys using number < string < array ordering and lexicographic array order. */
export const compareKeys = (left, right) => {
    const leftRank = keyTypeRank(left);
    const rightRank = keyTypeRank(right);
    if (leftRank !== rightRank) return leftRank - rightRank;
    if (Array.isArray(left)) {
        const shared = Math.min(left.length, right.length);
        for (let index = 0; index < shared; index += 1) {
            const comparison = compareKeys(left[index], right[index]);
            if (comparison !== 0) return comparison;
        }
        return left.length - right.length;
    }
    if (typeof left === 'number') {
        if (left === right) return 0;
        return left < right ? -1 : 1;
    }
    if (left === right) return 0;
    return left < right ? -1 : 1;
};

const normalizeKey = key => {
    if (Array.isArray(key)) return key.map(normalizeKey);
    if (typeof key === 'number') return Object.is(key, -0) ? 0 : key;
    if (typeof key === 'string') return key;
    throw new TypeError(`Unsupported IndexedDB key type: ${typeof key}`);
};

/** Stable map key that preserves the distinction between numeric and string keys and between arrays and scalar strings. */
export const encodeKey = key => JSON.stringify(normalizeKey(key));

const validateKey = key => {
    keyTypeRank(key);
    if (Array.isArray(key)) {
        for (const part of key) validateKey(part);
    } else if (typeof key === 'number' && !Number.isFinite(key)) {
        throw new TypeError('Numeric IndexedDB keys must be finite');
    }
    return normalizeKey(key);
};

const extractPrimaryKey = (definition, record) => {
    if (!record || typeof record !== 'object') {
        throw new TypeError(`Record for store "${definition.name}" must be an object`);
    }
    if (Array.isArray(definition.keyPath)) {
        return definition.keyPath.map(path => {
            const value = record[path];
            if (value === undefined || value === null) {
                throw new TypeError(`Record for store "${definition.name}" is missing key path component "${path}"`);
            }
            return validateKey(value);
        });
    }
    const value = record[definition.keyPath];
    if (value === undefined || value === null) {
        throw new TypeError(`Record for store "${definition.name}" is missing key path "${definition.keyPath}"`);
    }
    return validateKey(value);
};

const extractIndexKey = (index, record) => {
    if (Array.isArray(index.keyPath)) {
        const parts = index.keyPath.map(path => record?.[path]);
        if (parts.some(part => part === undefined || part === null)) return undefined;
        return parts.map(validateKey);
    }
    const value = record?.[index.keyPath];
    if (value === undefined || value === null) return undefined;
    return validateKey(value);
};

const cloneRecord = record => record === undefined ? undefined : structuredClone(record);

const keysEqual = (left, right) => compareKeys(left, right) === 0;

/** Matches an IndexedDB key or a minimal IDBKeyRange-like query ({ lower, upper, lowerOpen, upperOpen }). */
const matchesKeyQuery = (candidate, query) => {
    if (query === undefined) return true;
    if (query && typeof query === 'object' && !Array.isArray(query) && ('lower' in query || 'upper' in query)) {
        if (query.lower !== undefined && query.lower !== null) {
            const comparison = compareKeys(candidate, query.lower);
            if (comparison < 0 || (comparison === 0 && query.lowerOpen)) return false;
        }
        if (query.upper !== undefined && query.upper !== null) {
            const comparison = compareKeys(candidate, query.upper);
            if (comparison > 0 || (comparison === 0 && query.upperOpen)) return false;
        }
        return true;
    }
    return keysEqual(candidate, validateKey(query));
};

/**
 * MemoryLogicalDriver mirrors LogicalStore's store/index schema and transaction surface.
 * Every readwrite transaction runs against private staged store maps and replaces the committed maps only after the whole synchronous scope succeeds.
 */
export class MemoryLogicalDriver {
    #stores = new Map();
    #writeTail = Promise.resolve();
    #failures = [];

    constructor() {
        for (const definition of STORE_DEFINITIONS) {
            this.#stores.set(definition.name, new Map());
        }
        this.strictDurabilitySupported = true;
        this.lastTransactionDurability = null;
        // Mirrors LogicalStore.shadowMappingRevision so shared shadow indexes detect external mapping writes in Node tests.
        this.shadowMappingRevision = 0;
        this.transactionLog = [];
        /** Optional async hook awaited before a transaction runs; unit tests use it to pause replay or materialization deterministically. */
        this.beforeTransaction = null;
        this.closed = false;
    }

    async open() {
        this.closed = false;
        return this;
    }

    close() {
        this.closed = true;
    }

    get isOpen() {
        return !this.closed;
    }

    #requireStore(storeName) {
        if (!STORE_DEFINITION_BY_NAME.has(storeName)) {
            throw new TypeError(`Unknown IndexedDB object store "${String(storeName)}"`);
        }
        return STORE_DEFINITION_BY_NAME.get(storeName);
    }

    /** Returns a deep-cloned single record or undefined. */
    async read(storeName, key) {
        this.#requireStore(storeName);
        const encoded = encodeKey(validateKey(key));
        return cloneRecord(this.#stores.get(storeName).get(encoded));
    }

    /** Returns all records sorted by primary key like IDBObjectStore.getAll. */
    async readAll(storeName) {
        const definition = this.#requireStore(storeName);
        const rows = [...this.#stores.get(storeName).values()].map(record => ({
            key: extractPrimaryKey(definition, record),
            record
        }));
        rows.sort((left, right) => compareKeys(left.key, right.key));
        return rows.map(row => cloneRecord(row.record));
    }

    #indexedMatchesIn(records, definition, indexName, query) {
        const index = definition.indexes.find(candidate => candidate.name === indexName);
        if (!index) throw new TypeError(`Unknown index "${indexName}" on store "${definition.name}"`);
        if (query !== undefined) {
            const isRangeLike = query && typeof query === 'object' && !Array.isArray(query) && ('lower' in query || 'upper' in query);
            if (!isRangeLike) validateKey(query);
        }
        const matches = [];
        for (const record of records.values()) {
            const indexKey = extractIndexKey(index, record);
            if (indexKey === undefined || !matchesKeyQuery(indexKey, query)) continue;
            matches.push({ indexKey, primary: extractPrimaryKey(definition, record), record });
        }
        // IndexedDB index order sorts by index key first, then by primary key for duplicate index keys.
        matches.sort((left, right) => {
            const indexComparison = compareKeys(left.indexKey, right.indexKey);
            return indexComparison !== 0 ? indexComparison : compareKeys(left.primary, right.primary);
        });
        return matches;
    }

    async getByIndex(storeName, indexName, key) {
        const definition = this.#requireStore(storeName);
        const match = this.#indexedMatchesIn(this.#stores.get(storeName), definition, indexName, key)[0];
        return cloneRecord(match?.record);
    }

    async getAllByIndex(storeName, indexName, key) {
        const definition = this.#requireStore(storeName);
        return this.#indexedMatchesIn(this.#stores.get(storeName), definition, indexName, key).map(match => cloneRecord(match.record));
    }

    /** Mirrors LogicalStore.queryContainerPage filtering and neighbor-existence flag semantics using the in-memory nodes collection. */
    async queryContainerPage(containerId, options = {}) {
        const { afterLabel = null, beforeLabel = null, limit = 100 } = options;
        if (typeof containerId !== 'string' || containerId.length === 0) throw new TypeError('containerId must be a non-empty string');
        if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('limit must be a positive safe integer');
        for (const [name, value] of [['afterLabel', afterLabel], ['beforeLabel', beforeLabel]]) {
            if (value !== null && (!Number.isSafeInteger(value) || value < 0 || value > MAX_LABEL)) {
                throw new RangeError(`${name} must be null or a safe integer label within [0, MAX_LABEL]`);
            }
        }
        const page = { containerId, items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 0 };
        const group = this.#stores.get('nodes').get(encodeKey(containerId));
        if (group && group.kind === 'group') page.childCount = Number.isSafeInteger(group.childCount) ? group.childCount : 0;
        else {
            const session = this.#stores.get('sessions').get(encodeKey(containerId));
            if (session && Number.isSafeInteger(session.rootItemCount)) page.childCount = session.rootItemCount;
        }
        const emptyByBoundary = (afterLabel !== null && afterLabel >= MAX_LABEL)
            || (beforeLabel !== null && beforeLabel <= 0)
            || (afterLabel !== null && beforeLabel !== null && afterLabel >= beforeLabel);
        if (emptyByBoundary) return page;
        const reverse = beforeLabel !== null && afterLabel === null;
        const containerNodes = [...this.#stores.get('nodes').values()]
            .filter(node => node.containerId === containerId)
            .sort((left, right) => left.label - right.label);
        const eligible = containerNodes
            .filter(node => afterLabel === null || node.label > afterLabel)
            .filter(node => beforeLabel === null || node.label < beforeLabel);
        if (reverse) {
            page.items = eligible.slice(Math.max(0, eligible.length - limit)).map(cloneRecord);
        } else {
            page.items = eligible.slice(0, limit).map(cloneRecord);
        }
        if (page.items.length > 0) {
            // Flags reflect actual container neighbors outside the returned page range, matching LogicalStore's bounded index probes.
            const firstLabel = page.items[0].label;
            const lastLabel = page.items[page.items.length - 1].label;
            page.hasMoreBefore = containerNodes.length > 0 && containerNodes[0].label < firstLabel;
            page.hasMoreAfter = containerNodes.length > 0 && containerNodes[containerNodes.length - 1].label > lastLabel;
        }
        return page;
    }

    /** Queues a one-shot transaction failure, optionally narrowed by a predicate over transaction metadata and operations. */
    failNextTransaction(errorOrMessage, predicate = null) {
        const error = errorOrMessage instanceof Error ? errorOrMessage : new Error(errorOrMessage || 'Injected transaction failure');
        this.#failures.push({ error, predicate });
    }

    /** Produces an independent deep copy of committed state, useful for deterministic crash snapshots. */
    clone() {
        const copy = new MemoryLogicalDriver();
        for (const [name, store] of this.#stores) {
            copy.#stores.set(name, new Map([...store].map(([key, record]) => [key, cloneRecord(record)])));
        }
        return copy;
    }

    /**
     * Executes one transaction with snapshot isolation and atomic commit or rollback.
     * Readwrite transactions are serialized so a yielded microtask between scope submission and commit cannot interleave with another writer, matching IndexedDB's write lock.
     */
    async runTransaction(storeNames, mode, scopeFn, { durability = 'default' } = {}) {
        const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
        if (names.length === 0 || names.some(name => !STORE_DEFINITION_BY_NAME.has(name))) {
            throw new TypeError('Unknown or empty transaction store name list');
        }
        if (new Set(names).size !== names.length) throw new TypeError('Transaction store names must be unique');
        if (mode !== 'readonly' && mode !== 'readwrite') throw new TypeError(`Unsupported transaction mode "${mode}"`);
        if (typeof scopeFn !== 'function') throw new TypeError('runTransaction requires a synchronous scope function');
        const requestedDurability = validateTransactionDurability(durability);
        if (mode === 'readwrite') {
            const previous = this.#writeTail;
            let release;
            this.#writeTail = new Promise(resolve => { release = resolve; });
            await previous;
            try {
                return await this.#performTransaction(names, mode, scopeFn, requestedDurability);
            } finally {
                release();
            }
        }
        return this.#performTransaction(names, mode, scopeFn, requestedDurability);
    }

    async #performTransaction(names, mode, scopeFn, durability) {
        const info = { storeNames: [...names], mode, durability, operations: [], committed: false };
        if (typeof this.beforeTransaction === 'function') {
            await this.beforeTransaction(info);
        }
        const staged = new Map();
        for (const name of names) staged.set(name, new Map(this.#stores.get(name)));
        const logEntry = () => {
            if (mode === 'readwrite') this.transactionLog.push(info);
        };
        const requireInScope = storeName => {
            if (!names.includes(storeName)) throw new Error(`Store "${String(storeName)}" is outside this transaction`);
            return this.#requireStore(storeName);
        };
        const tx = Object.freeze({
            raw: null,
            put: (storeName, value) => {
                if (mode !== 'readwrite') throw new Error('ReadOnlyError: transaction is readonly');
                const definition = requireInScope(storeName);
                const record = structuredClone(value);
                const primaryKey = extractPrimaryKey(definition, record);
                const primaryEncoded = encodeKey(primaryKey);
                const store = staged.get(storeName);
                // Enforce unique indexes immediately against staged records so a colliding final label aborts the whole transaction just like a real IDB unique index.
                for (const index of definition.indexes.filter(candidate => candidate.unique)) {
                    const indexKey = extractIndexKey(index, record);
                    if (indexKey === undefined) continue;
                    for (const [otherEncoded, otherRecord] of store) {
                        if (otherEncoded === primaryEncoded) continue;
                        const otherKey = extractIndexKey(index, otherRecord);
                        if (otherKey !== undefined && keysEqual(indexKey, otherKey)) {
                            const error = new Error(`ConstraintError: unique index "${index.name}" on "${storeName}" would collide`);
                            error.name = 'ConstraintError';
                            throw error;
                        }
                    }
                }
                store.set(primaryEncoded, record);
                info.operations.push({ store: storeName, op: 'put', key: primaryKey });
            },
            delete: (storeName, key) => {
                if (mode !== 'readwrite') throw new Error('ReadOnlyError: transaction is readonly');
                requireInScope(storeName);
                const normalized = validateKey(key);
                staged.get(storeName).delete(encodeKey(normalized));
                info.operations.push({ store: storeName, op: 'delete', key: normalized });
            },
            clear: storeName => {
                if (mode !== 'readwrite') throw new Error('ReadOnlyError: transaction is readonly');
                requireInScope(storeName);
                staged.get(storeName).clear();
                info.operations.push({ store: storeName, op: 'clear' });
            },
            get: (storeName, key) => {
                requireInScope(storeName);
                const normalized = validateKey(key);
                return cloneRecord(staged.get(storeName).get(encodeKey(normalized)));
            },
            getAll: (storeName, query) => {
                const definition = requireInScope(storeName);
                if (query !== undefined) {
                    const isRangeLike = query && typeof query === 'object' && !Array.isArray(query) && ('lower' in query || 'upper' in query);
                    if (!isRangeLike) validateKey(query);
                }
                const rows = [...staged.get(storeName).values()].map(record => ({
                    key: extractPrimaryKey(definition, record),
                    record
                }));
                rows.sort((left, right) => compareKeys(left.key, right.key));
                return rows
                    .filter(row => matchesKeyQuery(row.key, query))
                    .map(row => cloneRecord(row.record));
            },
            getByIndex: (storeName, indexName, key) => {
                const definition = requireInScope(storeName);
                const match = this.#indexedMatchesIn(staged.get(storeName), definition, indexName, key)[0];
                return cloneRecord(match?.record);
            },
            getAllByIndex: (storeName, indexName, key) => {
                const definition = requireInScope(storeName);
                return this.#indexedMatchesIn(staged.get(storeName), definition, indexName, key).map(match => cloneRecord(match.record));
            }
        });
        try {
            const result = scopeFn(tx);
            if (result && typeof result.then === 'function') {
                throw new TypeError('Transaction scope must be synchronous and must not await non-IDB work');
            }
        } catch (error) {
            logEntry();
            throw error;
        }
        const failureIndex = this.#failures.findIndex(failure => !failure.predicate || failure.predicate(info));
        if (failureIndex !== -1) {
            const [{ error }] = this.#failures.splice(failureIndex, 1);
            logEntry();
            throw error;
        }
        if (mode === 'readonly') {
            // A readonly transaction only reads its snapshot; it has no writes to publish and must never replace concurrent committed state.
            this.lastTransactionDurability = durability;
            return;
        }
        // Yield one microtask before committing so durable-barrier observers can verify materialization is still pending; staged state is invisible until commit.
        await Promise.resolve();
        for (const name of names) {
            this.#stores.set(name, staged.get(name));
        }
        info.committed = true;
        this.lastTransactionDurability = durability;
        if (durability !== 'default') this.strictDurabilitySupported = true;
        if (names.includes('shadowContainers') || names.includes('shadowLinks')) this.shadowMappingRevision += 1;
        logEntry();
    }
}

export default MemoryLogicalDriver;

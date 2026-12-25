// Test-only instrumentation for the large-scale logical-store benchmark.
//
// Production `src/core/*` modules stay untouched. The benchmark drives the real
// direct-write LogicalRepository over a `ScalableMemoryDriver` wrapped by
// `CountingStoreProbe`.
//
// Why a scalable subclass of MemoryLogicalDriver instead of the base helper:
//   MemoryLogicalDriver enforces unique indexes by scanning the whole staged store on
//   every `put` (O(N^2) seeding), copies every store Map on each transaction (O(N) per
//   transaction), and scans the whole nodes collection on each `queryContainerPage`
//   (O(N) per page). Those costs are fine for small unit tests, but N=100,000 / 1,000,000
//   would be infeasible. `ScalableMemoryDriver` keeps the same public driver contract
//   and IndexedDB semantics (primary keys, unique `byContainerLabel` index, snapshot
//   isolation, synchronous transaction scopes, durability validation, transaction log)
//   while using:
//     - Map<encodedPrimaryKey, record> per store for O(1) primary-key access;
//     - a per-container chunked sorted label index for O(log blocks + limit) range
//       queries and O(log blocks + block size) insert/delete;
//     - an overlay-based transaction view that commits only changed records.
// It is only imported by `test/benchmark_logical_store.mjs` and never by production code.

import { STORE_DEFINITIONS, STORE_DEFINITION_BY_NAME } from '../../src/core/logical-store.js';
import { validateTransactionDurability } from '../../src/core/indexeddb-driver.js';
import { MAX_LABEL } from '../../src/core/order-labels.js';
import { MemoryLogicalDriver, compareKeys, encodeKey } from './memory-logical-driver.js';

/** Maximum queryContainerPage limit considered bounded for benchmark invariants. */
export const MAX_BOUNDED_QUERY_LIMIT = 200;

const LABEL_BLOCK_TARGET = 256;
const LABEL_BLOCK_MAX = 512;

const cloneRecord = record => (record === undefined ? undefined : structuredClone(record));

/** Normalizes an IndexedDB-valid key the same way MemoryLogicalDriver does. */
const normalizeKey = key => {
    if (Array.isArray(key)) return key.map(normalizeKey);
    if (typeof key === 'number') {
        if (!Number.isFinite(key)) throw new TypeError('Numeric IndexedDB keys must be finite');
        return Object.is(key, -0) ? 0 : key;
    }
    if (typeof key === 'string') return key;
    throw new TypeError(`Unsupported IndexedDB key type: ${typeof key}`);
};

const validateKey = key => {
    if (Array.isArray(key)) {
        for (const part of key) validateKey(part);
        return normalizeKey(key);
    }
    if (typeof key !== 'number' && typeof key !== 'string') {
        throw new TypeError(`Unsupported IndexedDB key type: ${typeof key}`);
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

/** Minimal IDBKeyRange-like query matcher for index helpers (exact keys and { lower, upper, lowerOpen, upperOpen }). */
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
    return compareKeys(candidate, validateKey(query)) === 0;
};

const uniqueConstraintError = (indexName, storeName, detail = undefined) => {
    const suffix = detail === undefined ? '' : ` (${detail})`;
    const error = new Error(`ConstraintError: unique index "${indexName}" on "${storeName}" would collide${suffix}`);
    error.name = 'ConstraintError';
    return error;
};

/**
 * Chunked sorted label index for one container's `byContainerLabel` unique index.
 * Blocks hold sorted `{ label, logicalId }` entries; block maxima form a binary-searchable
 * top level. Range queries visit O(log blocks + blockSize + limit) entries and never scan N.
 */
export class ContainerLabelIndex {
    #blocks = [];
    #size = 0;

    get size() {
        return this.#size;
    }

    /** First block index whose maximum label is >= value, or blocks.length. */
    #firstBlockMaxAtLeast(value) {
        let low = 0;
        let high = this.#blocks.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (this.#blocks[mid].max >= value) high = mid;
            else low = mid + 1;
        }
        return low;
    }

    /** First block index whose maximum label is > value, or blocks.length. */
    #firstBlockMaxGreater(value) {
        let low = 0;
        let high = this.#blocks.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (this.#blocks[mid].max > value) high = mid;
            else low = mid + 1;
        }
        return low;
    }

    /** Returns the existing logicalId when label is already present, otherwise inserts and returns null. */
    insert(label, logicalId) {
        if (this.#blocks.length === 0) {
            this.#blocks.push({ max: label, entries: [{ label, logicalId }] });
            this.#size = 1;
            return null;
        }
        let blockIndex = this.#firstBlockMaxAtLeast(label);
        if (blockIndex === this.#blocks.length) blockIndex = this.#blocks.length - 1;
        const block = this.#blocks[blockIndex];
        let low = 0;
        let high = block.entries.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (block.entries[mid].label < label) low = mid + 1;
            else high = mid;
        }
        if (low < block.entries.length && block.entries[low].label === label) {
            return block.entries[low].logicalId;
        }
        block.entries.splice(low, 0, { label, logicalId });
        block.max = block.entries[block.entries.length - 1].label;
        this.#size += 1;
        if (block.entries.length > LABEL_BLOCK_MAX) {
            const splitAt = Math.max(LABEL_BLOCK_TARGET, block.entries.length >> 1);
            const rightEntries = block.entries.splice(splitAt);
            block.max = block.entries[block.entries.length - 1].label;
            this.#blocks.splice(blockIndex + 1, 0, {
                max: rightEntries[rightEntries.length - 1].label,
                entries: rightEntries
            });
        }
        return null;
    }

    /** Removes label and returns the removed logicalId, or null when absent. */
    remove(label) {
        const blockIndex = this.#firstBlockMaxAtLeast(label);
        if (blockIndex === this.#blocks.length) return null;
        const block = this.#blocks[blockIndex];
        let low = 0;
        let high = block.entries.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (block.entries[mid].label < label) low = mid + 1;
            else high = mid;
        }
        if (low >= block.entries.length || block.entries[low].label !== label) return null;
        const [removed] = block.entries.splice(low, 1);
        this.#size -= 1;
        if (block.entries.length === 0) this.#blocks.splice(blockIndex, 1);
        else block.max = block.entries[block.entries.length - 1].label;
        return removed.logicalId;
    }

    find(label) {
        const blockIndex = this.#firstBlockMaxAtLeast(label);
        if (blockIndex === this.#blocks.length) return null;
        const entries = this.#blocks[blockIndex].entries;
        let low = 0;
        let high = entries.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (entries[mid].label < label) low = mid + 1;
            else high = mid;
        }
        if (low < entries.length && entries[low].label === label) return entries[low];
        return null;
    }

    first() {
        return this.#blocks.length === 0 ? null : this.#blocks[0].entries[0];
    }

    last() {
        if (this.#blocks.length === 0) return null;
        const entries = this.#blocks[this.#blocks.length - 1].entries;
        return entries[entries.length - 1];
    }

    /**
     * Returns up to `limit` label entries strictly inside the requested open bounds in ascending order.
     * When `reverse` is true, returns the nearest `limit` entries below `beforeExclusive` (still ascending).
     */
    entriesRange({ afterExclusive = null, beforeExclusive = null, limit, reverse = false }) {
        if (!Number.isSafeInteger(limit) || limit < 1 || this.#size === 0) return [];
        const collected = [];
        if (reverse) {
            if (beforeExclusive === null) return [];
            const firstCandidateBlock = this.#firstBlockMaxAtLeast(beforeExclusive);
            let startBlock = firstCandidateBlock === this.#blocks.length
                ? this.#blocks.length - 1
                : firstCandidateBlock;
            for (let blockIndex = startBlock; blockIndex >= 0 && collected.length < limit; blockIndex -= 1) {
                const entries = this.#blocks[blockIndex].entries;
                let end = entries.length - 1;
                if (blockIndex === startBlock) {
                    let low = 0;
                    let high = entries.length;
                    while (low < high) {
                        const mid = (low + high) >> 1;
                        if (entries[mid].label < beforeExclusive) low = mid + 1;
                        else high = mid;
                    }
                    end = low - 1;
                }
                for (let index = end; index >= 0 && collected.length < limit; index -= 1) {
                    collected.push(entries[index]);
                }
            }
            collected.reverse();
            return collected;
        }
        let startBlock = 0;
        let startIndex = 0;
        if (afterExclusive !== null) {
            startBlock = this.#firstBlockMaxGreater(afterExclusive);
            if (startBlock === this.#blocks.length) return [];
            const entries = this.#blocks[startBlock].entries;
            let low = 0;
            let high = entries.length;
            while (low < high) {
                const mid = (low + high) >> 1;
                if (entries[mid].label <= afterExclusive) low = mid + 1;
                else high = mid;
            }
            startIndex = low;
        }
        for (let blockIndex = startBlock; blockIndex < this.#blocks.length && collected.length < limit; blockIndex += 1) {
            const entries = this.#blocks[blockIndex].entries;
            const begin = blockIndex === startBlock ? startIndex : 0;
            for (let index = begin; index < entries.length && collected.length < limit; index += 1) {
                const entry = entries[index];
                if (beforeExclusive !== null && entry.label >= beforeExclusive) return collected;
                collected.push(entry);
            }
        }
        return collected;
    }
}

/**
 * Scales MemoryLogicalDriver storage to 100k/1M rows while preserving its observable driver semantics.
 * Explicitly overrides every public storage method because the base class keeps its maps private.
 */
export class ScalableMemoryDriver extends MemoryLogicalDriver {
    #stores = new Map();
    #containerLabels = new Map();
    #writeTail = Promise.resolve();
    #failures = [];

    constructor() {
        super();
        for (const definition of STORE_DEFINITIONS) this.#stores.set(definition.name, new Map());
    }

    async open() {
        this.closed = false;
        return this;
    }

    close() {
        this.closed = true;
    }

    #requireStore(storeName) {
        if (!STORE_DEFINITION_BY_NAME.has(storeName)) {
            throw new TypeError(`Unknown IndexedDB object store "${storeName}"`);
        }
        return STORE_DEFINITION_BY_NAME.get(storeName);
    }

    /** Adds one committed node to the per-container sorted label index. */
    #indexNode(record) {
        if (!record || record.containerId === undefined || record.label === undefined) return;
        let index = this.#containerLabels.get(record.containerId);
        if (!index) {
            index = new ContainerLabelIndex();
            this.#containerLabels.set(record.containerId, index);
        }
        const duplicate = index.insert(record.label, record.logicalId);
        if (duplicate !== null && duplicate !== record.logicalId) {
            throw uniqueConstraintError('byContainerLabel', 'nodes');
        }
    }

    /** Removes a committed node from the per-container sorted label index. */
    #unindexNode(record) {
        if (!record || record.containerId === undefined || record.label === undefined) return;
        const index = this.#containerLabels.get(record.containerId);
        if (!index) return;
        index.remove(record.label);
        if (index.size === 0) this.#containerLabels.delete(record.containerId);
    }

    async read(storeName, key) {
        this.#requireStore(storeName);
        const encoded = encodeKey(validateKey(key));
        return cloneRecord(this.#stores.get(storeName).get(encoded));
    }

    async readAll(storeName) {
        const definition = this.#requireStore(storeName);
        const rows = [...this.#stores.get(storeName).values()].map(record => ({
            key: extractPrimaryKey(definition, record),
            record
        }));
        rows.sort((left, right) => compareKeys(left.key, right.key));
        return rows.map(row => cloneRecord(row.record));
    }

    #indexedMatches(storeName, indexName, query) {
        const definition = this.#requireStore(storeName);
        const index = definition.indexes.find(candidate => candidate.name === indexName);
        if (!index) throw new TypeError(`Unknown index "${indexName}" on store "${storeName}"`);
        if (query !== undefined) {
            const isRangeLike = query && typeof query === 'object' && !Array.isArray(query) && ('lower' in query || 'upper' in query);
            if (!isRangeLike) validateKey(query);
        }
        // Fast path for bounded byContainerLabel equality probes (used by the benchmark/relabel tests).
        if (storeName === 'nodes' && indexName === 'byContainerLabel' && Array.isArray(query) && query.length === 2
            && !(query && typeof query === 'object' && ('lower' in query || 'upper' in query))) {
            const [containerId, label] = query;
            const match = this.#containerLabels.get(containerId)?.find(label);
            if (!match) return [];
            const record = this.#stores.get('nodes').get(encodeKey(match.logicalId));
            return record ? [{ indexKey: [containerId, label], record }] : [];
        }
        const matches = [];
        for (const record of this.#stores.get(storeName).values()) {
            const indexKey = extractIndexKey(index, record);
            if (indexKey === undefined || !matchesKeyQuery(indexKey, query)) continue;
            matches.push({ indexKey, record });
        }
        matches.sort((left, right) => {
            const comparison = compareKeys(left.indexKey, right.indexKey);
            if (comparison !== 0) return comparison;
            return compareKeys(extractPrimaryKey(definition, left.record), extractPrimaryKey(definition, right.record));
        });
        return matches;
    }

    async getByIndex(storeName, indexName, key) {
        const match = this.#indexedMatches(storeName, indexName, key)[0];
        return cloneRecord(match?.record);
    }

    async getAllByIndex(storeName, indexName, key) {
        return this.#indexedMatches(storeName, indexName, key).map(match => cloneRecord(match.record));
    }

    async queryContainerPage(containerId, options = {}) {
        const { afterLabel = null, beforeLabel = null, limit = 100 } = options;
        if (typeof containerId !== 'string' || containerId.length === 0) {
            throw new TypeError('containerId must be a non-empty string');
        }
        if (!Number.isSafeInteger(limit) || limit < 1) {
            throw new RangeError('limit must be a positive safe integer');
        }
        for (const [name, value] of [['afterLabel', afterLabel], ['beforeLabel', beforeLabel]]) {
            if (value !== null && (!Number.isSafeInteger(value) || value < 0 || value > MAX_LABEL)) {
                throw new RangeError(`${name} must be null or a safe integer label within [0, MAX_LABEL]`);
            }
        }
        const page = { containerId, items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 0 };
        const group = this.#stores.get('nodes').get(encodeKey(containerId));
        if (group && group.kind === 'group') {
            page.childCount = Number.isSafeInteger(group.childCount) ? group.childCount : 0;
        } else {
            const session = this.#stores.get('sessions').get(encodeKey(containerId));
            if (session && Number.isSafeInteger(session.rootItemCount)) page.childCount = session.rootItemCount;
        }
        const emptyByBoundary = (afterLabel !== null && afterLabel >= MAX_LABEL)
            || (beforeLabel !== null && beforeLabel <= 0)
            || (afterLabel !== null && beforeLabel !== null && afterLabel >= beforeLabel);
        if (emptyByBoundary) return page;
        const labelIndex = this.#containerLabels.get(containerId);
        if (!labelIndex || labelIndex.size === 0) return page;
        const reverse = beforeLabel !== null && afterLabel === null;
        const entries = labelIndex.entriesRange({
            afterExclusive: afterLabel,
            beforeExclusive: beforeLabel,
            limit,
            reverse
        });
        const nodeStore = this.#stores.get('nodes');
        page.items = entries
            .map(entry => cloneRecord(nodeStore.get(encodeKey(entry.logicalId))))
            .filter(Boolean);
        if (page.items.length > 0) {
            const minEntry = labelIndex.first();
            const maxEntry = labelIndex.last();
            page.hasMoreBefore = Boolean(minEntry && minEntry.label < page.items[0].label);
            page.hasMoreAfter = Boolean(maxEntry && maxEntry.label > page.items[page.items.length - 1].label);
        }
        return page;
    }

    failNextTransaction(errorOrMessage, predicate = null) {
        const error = errorOrMessage instanceof Error ? errorOrMessage : new Error(errorOrMessage || 'Injected transaction failure');
        this.#failures.push({ error, predicate });
    }

    clone() {
        const copy = new ScalableMemoryDriver();
        for (const [name, store] of this.#stores) {
            const target = copy.#stores.get(name);
            for (const [encoded, record] of store) {
                target.set(encoded, cloneRecord(record));
            }
        }
        // Rebuild every container label index in one O(N) pass over copied nodes.
        for (const record of copy.#stores.get('nodes').values()) copy.#indexNode(record);
        return copy;
    }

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

    /** Checks unique indexes against committed state plus the transaction's staged overlay (O(blockSize) for nodes). */
    #validateUniqueIndexes(storeName, definition, record, encodedKey, slot) {
        for (const index of definition.indexes) {
            if (!index.unique) continue;
            const indexKey = extractIndexKey(index, record);
            if (indexKey === undefined) continue;
            if (storeName === 'nodes' && index.name === 'byContainerLabel') {
                const [containerId, label] = indexKey;
                const existing = this.#containerLabels.get(containerId)?.find(label) ?? null;
                if (existing && existing.logicalId !== record.logicalId) {
                    const existingKey = encodeKey(existing.logicalId);
                    let stillConflicts = true;
                    if (slot.cleared) {
                        stillConflicts = false;
                    } else if (slot.deletes.has(existingKey)) {
                        stillConflicts = false;
                    } else if (slot.puts.has(existingKey)) {
                        const moved = slot.puts.get(existingKey);
                        if (!moved || moved.containerId !== containerId || moved.label !== label) stillConflicts = false;
                    }
                    if (stillConflicts) {
                        const committedExisting = this.#stores.get('nodes').get(encodeKey(existing.logicalId));
                        throw uniqueConstraintError(index.name, storeName, `store=${storeName} container=${containerId} label=${label} record=${record.logicalId} existingCommitted=${existing?.logicalId ?? 'none'} committedRecordLabel=${committedExisting?.label} existingOverlay=${existingKey}`);
                    }
                }
                for (const [otherEncoded, otherRecord] of slot.puts) {
                    if (otherEncoded === encodedKey) continue;
                    if (otherRecord.containerId === containerId && otherRecord.label === label) {
                        throw uniqueConstraintError(index.name, storeName, `overlay store=${storeName} container=${containerId} label=${label} record=${record.logicalId} other=${otherRecord.logicalId} encoded=${otherEncoded}`);
                    }
                }
                continue;
            }
            const committed = this.#stores.get(storeName);
            if (!slot.cleared) {
                for (const [otherEncoded, otherRecord] of committed) {
                    if (otherEncoded === encodedKey) continue;
                    if (slot.deletes.has(otherEncoded) || slot.puts.has(otherEncoded)) continue;
                    const otherKey = extractIndexKey(index, otherRecord);
                    if (otherKey !== undefined && compareKeys(indexKey, otherKey) === 0) {
                        throw uniqueConstraintError(index.name, storeName);
                    }
                }
            }
            for (const [otherEncoded, otherRecord] of slot.puts) {
                if (otherEncoded === encodedKey) continue;
                const otherKey = extractIndexKey(index, otherRecord);
                if (otherKey !== undefined && compareKeys(indexKey, otherKey) === 0) {
                    throw uniqueConstraintError(index.name, storeName);
                }
            }
        }
    }

    /** Builds the synchronous transaction helpers over committed state plus per-store overlay maps. */
    #createTransactionView(names, mode, info, overlay) {
        const requireInScope = storeName => {
            if (!names.includes(storeName)) throw new Error(`Store "${String(storeName)}" is outside this transaction`);
            return this.#requireStore(storeName);
        };
        const effectiveRecords = storeName => {
            const definition = this.#requireStore(storeName);
            const slot = overlay.get(storeName);
            const committed = this.#stores.get(storeName);
            const effective = new Map();
            if (!slot.cleared) {
                for (const [encoded, record] of committed) {
                    if (slot.deletes.has(encoded) || slot.puts.has(encoded)) continue;
                    effective.set(encoded, record);
                }
            }
            for (const [encoded, record] of slot.puts) effective.set(encoded, record);
            return { definition, effective };
        };
        return Object.freeze({
            raw: null,
            put: (storeName, value) => {
                if (mode !== 'readwrite') throw new Error('ReadOnlyError: transaction is readonly');
                const definition = requireInScope(storeName);
                const record = structuredClone(value);
                const primaryKey = extractPrimaryKey(definition, record);
                const encodedKey = encodeKey(primaryKey);
                const slot = overlay.get(storeName);
                this.#validateUniqueIndexes(storeName, definition, record, encodedKey, slot);
                slot.puts.set(encodedKey, record);
                slot.deletes.delete(encodedKey);
                info.operations.push({ store: storeName, op: 'put', key: primaryKey });
            },
            add: (storeName, value) => {
                if (mode !== 'readwrite') throw new Error('ReadOnlyError: transaction is readonly');
                const definition = requireInScope(storeName);
                const record = structuredClone(value);
                const primaryKey = extractPrimaryKey(definition, record);
                const encodedKey = encodeKey(primaryKey);
                const slot = overlay.get(storeName);
                const committed = this.#stores.get(storeName);
                if ((!slot.cleared && committed.has(encodedKey) && !slot.deletes.has(encodedKey)) || slot.puts.has(encodedKey)) {
                    throw new Error('ConstraintError: primary key already exists');
                }
                this.#validateUniqueIndexes(storeName, definition, record, encodedKey, slot);
                slot.puts.set(encodedKey, record);
                slot.deletes.delete(encodedKey);
                info.operations.push({ store: storeName, op: 'add', key: primaryKey });
            },
            delete: (storeName, key) => {
                if (mode !== 'readwrite') throw new Error('ReadOnlyError: transaction is readonly');
                requireInScope(storeName);
                const normalized = validateKey(key);
                const encodedKey = encodeKey(normalized);
                const slot = overlay.get(storeName);
                slot.puts.delete(encodedKey);
                slot.deletes.add(encodedKey);
                info.operations.push({ store: storeName, op: 'delete', key: normalized });
            },
            clear: storeName => {
                if (mode !== 'readwrite') throw new Error('ReadOnlyError: transaction is readonly');
                requireInScope(storeName);
                const slot = overlay.get(storeName);
                slot.cleared = true;
                slot.puts.clear();
                slot.deletes.clear();
                info.operations.push({ store: storeName, op: 'clear' });
            },
            get: (storeName, key) => {
                requireInScope(storeName);
                const normalized = validateKey(key);
                const encodedKey = encodeKey(normalized);
                const slot = overlay.get(storeName);
                if (slot.puts.has(encodedKey)) return cloneRecord(slot.puts.get(encodedKey));
                if (slot.cleared || slot.deletes.has(encodedKey)) return undefined;
                return cloneRecord(this.#stores.get(storeName).get(encodedKey));
            },
            getAll: (storeName, query) => {
                requireInScope(storeName);
                if (query !== undefined) {
                    const isRangeLike = query && typeof query === 'object' && !Array.isArray(query) && ('lower' in query || 'upper' in query);
                    if (!isRangeLike) validateKey(query);
                }
                const { definition, effective } = effectiveRecords(storeName);
                const rows = [...effective.values()].map(record => ({
                    key: extractPrimaryKey(definition, record),
                    record
                }));
                rows.sort((left, right) => compareKeys(left.key, right.key));
                return rows
                    .filter(row => matchesKeyQuery(row.key, query))
                    .map(row => cloneRecord(row.record));
            },
            getByIndex: (storeName, indexName, key) => {
                requireInScope(storeName);
                const matches = this.#matchesInEffective(storeName, indexName, key, overlay);
                return cloneRecord(matches[0]?.record);
            },
            getAllByIndex: (storeName, indexName, key) => {
                requireInScope(storeName);
                return this.#matchesInEffective(storeName, indexName, key, overlay).map(match => cloneRecord(match.record));
            }
        });
    }

    #matchesInEffective(storeName, indexName, query, overlay) {
        const definition = this.#requireStore(storeName);
        const index = definition.indexes.find(candidate => candidate.name === indexName);
        if (!index) throw new TypeError(`Unknown index "${indexName}" on store "${storeName}"`);
        if (query !== undefined) {
            const isRangeLike = query && typeof query === 'object' && !Array.isArray(query) && ('lower' in query || 'upper' in query);
            if (!isRangeLike) validateKey(query);
        }
        const slot = overlay.get(storeName);
        const committed = this.#stores.get(storeName);
        const effective = new Map();
        if (!slot.cleared) {
            for (const [encoded, record] of committed) {
                if (slot.deletes.has(encoded) || slot.puts.has(encoded)) continue;
                effective.set(encoded, record);
            }
        }
        for (const [encoded, record] of slot.puts) effective.set(encoded, record);
        const matches = [];
        for (const record of effective.values()) {
            const indexKey = extractIndexKey(index, record);
            if (indexKey === undefined || !matchesKeyQuery(indexKey, query)) continue;
            matches.push({ indexKey, record });
        }
        matches.sort((left, right) => {
            const comparison = compareKeys(left.indexKey, right.indexKey);
            if (comparison !== 0) return comparison;
            return compareKeys(extractPrimaryKey(definition, left.record), extractPrimaryKey(definition, right.record));
        });
        return matches;
    }

    async #performTransaction(names, mode, scopeFn, durability) {
        const info = { storeNames: [...names], mode, durability, operations: [], committed: false };
        if (typeof this.beforeTransaction === 'function') await this.beforeTransaction(info);
        const overlay = new Map();
        for (const name of names) overlay.set(name, { puts: new Map(), deletes: new Set(), cleared: false });
        const logEntry = () => {
            if (mode === 'readwrite') this.transactionLog.push(info);
        };
        const tx = mode === 'readwrite'
            ? this.#createTransactionView(names, mode, info, overlay)
            : Object.freeze({
                raw: null,
                put: () => { throw new Error('ReadOnlyError: transaction is readonly'); },
                add: () => { throw new Error('ReadOnlyError: transaction is readonly'); },
                delete: () => { throw new Error('ReadOnlyError: transaction is readonly'); },
                clear: () => { throw new Error('ReadOnlyError: transaction is readonly'); },
                get: (storeName, key) => {
                    if (!names.includes(storeName)) throw new Error(`Store "${String(storeName)}" is outside this transaction`);
                    this.#requireStore(storeName);
                    return cloneRecord(this.#stores.get(storeName).get(encodeKey(validateKey(key))));
                },
                getAll: (storeName, query) => {
                    if (!names.includes(storeName)) throw new Error(`Store "${String(storeName)}" is outside this transaction`);
                    const definition = this.#requireStore(storeName);
                    if (query !== undefined) {
                        const isRangeLike = query && typeof query === 'object' && !Array.isArray(query) && ('lower' in query || 'upper' in query);
                        if (!isRangeLike) validateKey(query);
                    }
                    const rows = [...this.#stores.get(storeName).values()].map(record => ({
                        key: extractPrimaryKey(definition, record),
                        record
                    }));
                    rows.sort((left, right) => compareKeys(left.key, right.key));
                    return rows.filter(row => matchesKeyQuery(row.key, query)).map(row => cloneRecord(row.record));
                },
                getByIndex: (storeName, indexName, key) => {
                    if (!names.includes(storeName)) throw new Error(`Store "${String(storeName)}" is outside this transaction`);
                    return cloneRecord(this.#indexedMatches(storeName, indexName, key)[0]?.record);
                },
                getAllByIndex: (storeName, indexName, key) => {
                    if (!names.includes(storeName)) throw new Error(`Store "${String(storeName)}" is outside this transaction`);
                    return this.#indexedMatches(storeName, indexName, key).map(match => cloneRecord(match.record));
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
            this.lastTransactionDurability = durability;
            return;
        }
        // Yield one microtask before publishing, matching MemoryLogicalDriver so durable-barrier observers can verify materialization pending.
        await Promise.resolve();
        this.#commitOverlay(names, overlay);
        info.committed = true;
        this.lastTransactionDurability = durability;
        if (durability !== 'default') this.strictDurabilitySupported = true;
        logEntry();
    }

    /** Applies staged deletes then puts to committed maps; node label-index updates run in two passes to handle swaps. */
    #commitOverlay(names, overlay) {
        for (const name of names) {
            const slot = overlay.get(name);
            if (slot.cleared && slot.deletes.size === 0 && slot.puts.size === 0) {
                this.#stores.get(name).clear();
                if (name === 'nodes') this.#containerLabels.clear();
                continue;
            }
            if (name === 'nodes') {
                const nodes = this.#stores.get('nodes');
                const touchedContainers = new Set();
                if (slot.cleared) {
                    nodes.clear();
                    this.#containerLabels.clear();
                } else {
                    for (const encodedKey of slot.deletes) {
                        const old = nodes.get(encodedKey);
                        if (old) {
                            touchedContainers.add(old.containerId);
                            this.#unindexNode(old);
                            nodes.delete(encodedKey);
                        }
                    }
                    // Remove old label entries for changed records before inserting final labels (label swaps stay collision-free).
                    for (const [encodedKey] of slot.puts) {
                        const old = nodes.get(encodedKey);
                        if (old) {
                            touchedContainers.add(old.containerId);
                            this.#unindexNode(old);
                        }
                    }
                }
                for (const [encodedKey, record] of slot.puts) {
                    touchedContainers.add(record.containerId);
                    nodes.set(encodedKey, record);
                    this.#indexNode(record);
                }
                // Drop empty container indexes left behind by deletes so query fast paths see only populated containers.
                for (const containerId of touchedContainers) {
                    const index = this.#containerLabels.get(containerId);
                    if (index && index.size === 0) this.#containerLabels.delete(containerId);
                }
                continue;
            }
            const store = this.#stores.get(name);
            if (slot.cleared) store.clear();
            else {
                for (const encodedKey of slot.deletes) store.delete(encodedKey);
            }
            for (const [encodedKey, record] of slot.puts) store.set(encodedKey, record);
        }
    }

    // ---- Test-only fixture helpers (outside the production driver contract; never used during measured windows) ----

    /** Directly inserts fixture records into a committed store, bypassing transaction overhead. */
    bulkLoad(storeName, records) {
        this.#requireStore(storeName);
        const store = this.#stores.get(storeName);
        const definition = STORE_DEFINITION_BY_NAME.get(storeName);
        for (const record of records) {
            const encoded = encodeKey(extractPrimaryKey(definition, record));
            store.set(encoded, record);
            if (storeName === 'nodes') this.#indexNode(record);
        }
    }

    /** Clears one committed store directly for fixture setup/teardown. */
    bulkClear(storeName) {
        this.#requireStore(storeName);
        this.#stores.get(storeName).clear();
        if (storeName === 'nodes') this.#containerLabels.clear();
    }

    /** Returns a direct committed record reference for fixture assertions (not a clone; do not mutate). */
    fixtureGet(storeName, key) {
        this.#requireStore(storeName);
        return this.#stores.get(storeName).get(encodeKey(validateKey(key)));
    }

    /** Returns committed store size for fixture assertions. */
    fixtureCount(storeName) {
        this.#requireStore(storeName);
        return this.#stores.get(storeName).size;
    }
}

/** Bookmark API counter used to prove benchmark scenarios make zero bookmark calls (shadow disabled). */
export class BookmarkApiCallCounter {
    #calls = 0;

    get totalCalls() {
        return this.#calls;
    }

    /** Wraps any bookmark API client so unexpected calls are counted rather than silently ignored. */
    wrap(api) {
        return new Proxy(api, {
            get: (target, property) => {
                const value = target[property];
                if (typeof value !== 'function') return value;
                return (...args) => {
                    this.#calls += 1;
                    return value.apply(target, args);
                };
            }
        });
    }
}

/** Internal mutable counter state for CountingStoreProbe; `toSnapshot()` emits JSON-safe plain data. */
class ProbeCounterState {
    constructor() {
        this.reset();
    }

    reset() {
        this.calls = {
            open: 0,
            close: 0,
            read: 0,
            readAll: 0,
            getByIndex: 0,
            getAllByIndex: 0,
            queryContainerPage: 0,
            runTransaction: 0
        };
        this.readByStore = new Map();
        this.readAllByStore = new Map();
        this.getByIndexByStore = new Map();
        this.queryItemsByStore = new Map();
        this.items = {
            read: 0,
            readAll: 0,
            getByIndex: 0,
            getAllByIndex: 0,
            queryContainerPage: 0,
            total: 0
        };
        this.cursorRowsVisitedProxy = 0;
        this.query = {
            calls: 0,
            itemsReturned: 0,
            limitSum: 0,
            maxLimit: 0,
            maxItems: 0,
            callsExceedingLimitCap: 0,
            fullContainerScans: 0
        };
        this.outboxRowsRead = 0;
        this.outboxReadCalls = 0;
        this.transactions = {
            attempts: 0,
            readonlyAttempts: 0,
            readwriteAttempts: 0,
            failed: 0,
            journalTransactions: 0,
            strictJournalTransactions: 0,
            journalRowsWritten: 0,
            maxJournalRowsPerTransaction: 0,
            materializationTransactions: 0,
            materializationJournalRowsDeleted: 0,
            materializationTransactionsWithOutbox: 0,
            directWriteTransactions: 0,
            otherReadwriteTransactions: 0,
            maxOutboxPutsPerTransaction: 0,
            duplicateOutboxKeyTransactions: 0
        };
        this.writeOperations = {
            total: 0,
            putByStore: new Map(),
            deleteByStore: new Map(),
            clearByStore: new Map()
        };
        this.domainWrites = {
            nodesPuts: 0,
            nodesFinalPositiveLabelPuts: 0,
            nodesTemporaryNegativeLabelPuts: 0,
            nodesDeletes: 0,
            exportOutboxUpserts: 0,
            exportOutboxDeletes: 0,
            liveLinksPuts: 0,
            sessionsPuts: 0,
            metaPuts: 0
        };
        this.outboxPutKeys = new Set();
        this.outboxPutKeyCounts = new Map();
    }

    incrementMap(map, key, amount = 1) {
        map.set(key, (map.get(key) ?? 0) + amount);
    }

    incrementCall(name) {
        this.calls[name] += 1;
    }

    toSnapshot() {
        const totalCalls = Object.values(this.calls).reduce((sum, value) => sum + value, 0);
        const mapToObject = map => Object.fromEntries([...map.entries()].sort(([left], [right]) => String(left).localeCompare(String(right))));
        const readCalls = this.calls.read + this.calls.readAll + this.calls.getByIndex + this.calls.getAllByIndex + this.calls.queryContainerPage;
        return {
            calls: totalCalls,
            callBreakdown: { ...this.calls, total: totalCalls, dataPlaneCalls: readCalls },
            itemsReadOrVisited: this.items.total,
            itemsBreakdown: { ...this.items },
            cursorRowsVisitedProxy: this.cursorRowsVisitedProxy,
            fullContainerScans: this.query.fullContainerScans,
            outboxRowsRead: this.outboxRowsRead,
            outboxReadCalls: this.outboxReadCalls,
            journalTransactions: this.transactions.journalTransactions,
            materializationTransactions: this.transactions.materializationTransactions,
            directWriteTransactions: this.transactions.directWriteTransactions,
            callBreakdownByStore: {
                read: mapToObject(this.readByStore),
                readAll: mapToObject(this.readAllByStore),
                getByIndex: mapToObject(this.getByIndexByStore),
                queryContainerPage: mapToObject(this.queryItemsByStore)
            },
            queryContainerPage: {
                calls: this.query.calls,
                itemsReturned: this.query.itemsReturned,
                averageItemsPerCall: this.query.calls > 0 ? this.query.itemsReturned / this.query.calls : 0,
                averageLimitPerCall: this.query.calls > 0 ? this.query.limitSum / this.query.calls : 0,
                maxLimit: this.query.maxLimit,
                maxItems: this.query.maxItems,
                callsExceedingLimitCap: this.query.callsExceedingLimitCap,
                fullContainerScans: this.query.fullContainerScans
            },
            transactions: { ...this.transactions },
            domainWrites: {
                ...this.domainWrites,
                exportOutboxPutKeysDistinct: this.outboxPutKeys.size
            },
            writeOperations: {
                total: this.writeOperations.total,
                putByStore: mapToObject(this.writeOperations.putByStore),
                deleteByStore: mapToObject(this.writeOperations.deleteByStore),
                clearByStore: mapToObject(this.writeOperations.clearByStore)
            }
        };
    }
}

/**
 * Wraps a LogicalStore-compatible driver and records operation counts made by the real
 * LogicalRepository without changing its behavior.
 *
 * Counter definitions (kept explicit so reports cannot overclaim):
 *  - calls: every probe method invocation during the measured window.
 *  - itemsReadOrVisited: records returned to callers by read (0/1), readAll (length),
 *    getByIndex (0/1), getAllByIndex (length), queryContainerPage (page.items.length).
 *    It does not include the driver's internal index bookkeeping work.
 *  - cursorRowsVisitedProxy: sum of queryContainerPage page.items.length. The production
 *    LogicalStore cursor also reads at most one lookahead row per non-empty page, so this
 *    is a lower-bound proxy for real IDB cursor rows visited; the scalable driver's
 *    chunked label index visits the same bounded page rows without scanning the container.
 *  - fullContainerScans: queryContainerPage calls with requested limit > 200 or returning
 *    more than 200 items (a container scan would exceed the bounded page cap).
 *  - directWriteTransactions: committed readwrite transactions that write domain stores
 *    directly (action-time write-through atomic write sets).
 *  - domainWrites: committed write-operation classifications. The direct atomic write
 *    set writes each changed node twice in one transaction: a temporary unique negative
 *    label then the final positive label, so `nodesPuts` counts both phases; use
 *    `nodesFinalPositiveLabelPuts` to count distinct final changed-node writes.
 *  - journalTransactions / materializationTransactions: legacy deferred-pipeline counters.
 *    Schema v2 has no opJournal store, so these must stay zero in every benchmark run.
 *  - outboxRowsRead: records returned from the exportOutbox store by read/readAll/index reads.
 */
export class CountingStoreProbe {
    #inner;
    #counters = new ProbeCounterState();
    #writeObserver = null;

    constructor(inner) {
        if (!inner) throw new TypeError('CountingStoreProbe requires a driver instance');
        this.#inner = inner;
    }

    /** Underlying driver exposed only for fixture seeding/assertions outside measured windows. */
    get driver() {
        return this.#inner;
    }

    get databaseName() {
        return this.#inner.databaseName;
    }

    get isOpen() {
        return this.#inner.isOpen;
    }

    get strictDurabilitySupported() {
        return this.#inner.strictDurabilitySupported;
    }

    set strictDurabilitySupported(value) {
        this.#inner.strictDurabilitySupported = value;
    }

    get lastTransactionDurability() {
        return this.#inner.lastTransactionDurability;
    }

    get transactionLog() {
        return this.#inner.transactionLog;
    }

    /** Optional observer invoked after each committed readwrite transaction with compact write entries. */
    setWriteObserver(observer) {
        this.#writeObserver = typeof observer === 'function' ? observer : null;
    }

    reset() {
        this.#counters.reset();
    }

    snapshot() {
        return this.#counters.toSnapshot();
    }

    async open() {
        this.#counters.incrementCall('open');
        await this.#inner.open();
        return this;
    }

    close() {
        this.#counters.incrementCall('close');
        return this.#inner.close();
    }

    async read(storeName, key) {
        this.#counters.incrementCall('read');
        this.#counters.incrementMap(this.#counters.readByStore, storeName);
        const result = await this.#inner.read(storeName, key);
        const count = result === undefined ? 0 : 1;
        this.#counters.items.read += count;
        this.#counters.items.total += count;
        if (storeName === 'exportOutbox') {
            this.#counters.outboxReadCalls += 1;
            this.#counters.outboxRowsRead += count;
        }
        return result;
    }

    async readAll(storeName) {
        this.#counters.incrementCall('readAll');
        this.#counters.incrementMap(this.#counters.readAllByStore, storeName);
        const result = await this.#inner.readAll(storeName);
        const count = Array.isArray(result) ? result.length : 0;
        this.#counters.items.readAll += count;
        this.#counters.items.total += count;
        if (storeName === 'exportOutbox') {
            this.#counters.outboxReadCalls += 1;
            this.#counters.outboxRowsRead += count;
        }
        return result;
    }

    async getByIndex(storeName, indexName, key) {
        this.#counters.incrementCall('getByIndex');
        this.#counters.incrementMap(this.#counters.getByIndexByStore, `${storeName}.${indexName}`);
        const result = await this.#inner.getByIndex(storeName, indexName, key);
        const count = Array.isArray(result) ? result.length : (result === undefined || result === null ? 0 : 1);
        this.#counters.items.getByIndex += count;
        this.#counters.items.total += count;
        if (storeName === 'exportOutbox') {
            this.#counters.outboxReadCalls += 1;
            this.#counters.outboxRowsRead += count;
        }
        return result;
    }

    async getAllByIndex(storeName, indexName, key) {
        this.#counters.incrementCall('getAllByIndex');
        this.#counters.incrementMap(this.#counters.getByIndexByStore, `${storeName}.${indexName}`);
        const result = await this.#inner.getAllByIndex(storeName, indexName, key);
        const count = Array.isArray(result) ? result.length : 0;
        this.#counters.items.getAllByIndex += count;
        this.#counters.items.total += count;
        if (storeName === 'exportOutbox') {
            this.#counters.outboxReadCalls += 1;
            this.#counters.outboxRowsRead += count;
        }
        return result;
    }

    async queryContainerPage(containerId, options = {}) {
        this.#counters.incrementCall('queryContainerPage');
        const limit = options.limit ?? 100;
        const page = await this.#inner.queryContainerPage(containerId, options);
        const items = Array.isArray(page.items) ? page.items.length : 0;
        this.#counters.query.calls += 1;
        this.#counters.query.itemsReturned += items;
        this.#counters.query.limitSum += limit;
        this.#counters.query.maxLimit = Math.max(this.#counters.query.maxLimit, limit);
        this.#counters.query.maxItems = Math.max(this.#counters.query.maxItems, items);
        const exceeds = limit > MAX_BOUNDED_QUERY_LIMIT || items > MAX_BOUNDED_QUERY_LIMIT;
        if (limit > MAX_BOUNDED_QUERY_LIMIT) this.#counters.query.callsExceedingLimitCap += 1;
        if (exceeds) this.#counters.query.fullContainerScans += 1;
        this.#counters.cursorRowsVisitedProxy += items;
        this.#counters.items.queryContainerPage += items;
        this.#counters.items.total += items;
        this.#counters.incrementMap(this.#counters.queryItemsByStore, containerId, items);
        return page;
    }

    /** Wraps the transaction helpers so committed writes can be classified without altering pipeline behavior. */
    async runTransaction(storeNames, mode, scopeFn, options = {}) {
        this.#counters.incrementCall('runTransaction');
        this.#counters.transactions.attempts += 1;
        if (mode === 'readonly') {
            this.#counters.transactions.readonlyAttempts += 1;
        } else {
            this.#counters.transactions.readwriteAttempts += 1;
        }
        if (typeof scopeFn !== 'function') {
            return this.#inner.runTransaction(storeNames, mode, scopeFn, options);
        }
        const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
        const txEntries = [];
        const wrappedScope = tx => scopeFn(this.#wrapTransactionHelpers(tx, txEntries));
        let result;
        try {
            result = await this.#inner.runTransaction(names, mode, wrappedScope, options);
        } catch (error) {
            this.#counters.transactions.failed += 1;
            throw error;
        }
        if (mode === 'readwrite') {
            this.#recordCommittedTransaction(names, options, txEntries);
        }
        return result;
    }

    /** Creates a transparent helper proxy that snapshots committed write summaries for classification. */
    #wrapTransactionHelpers(tx, txEntries) {
        const recordWrite = (storeName, op, valueOrKey) => {
            const entry = { store: storeName, op, key: valueOrKey };
            if (op === 'put' || op === 'add') {
                if (storeName === 'nodes') {
                    entry.node = {
                        logicalId: valueOrKey?.logicalId,
                        label: valueOrKey?.label,
                        revision: valueOrKey?.revision,
                        containerId: valueOrKey?.containerId,
                        kind: valueOrKey?.kind
                    };
                } else if (storeName === 'exportOutbox') {
                    entry.outbox = {
                        logicalId: valueOrKey?.logicalId,
                        revision: valueOrKey?.revision,
                        dirtyContent: valueOrKey?.dirtyContent,
                        dirtyPosition: valueOrKey?.dirtyPosition,
                        operation: valueOrKey?.operation,
                        seq: valueOrKey?.seq
                    };
                } else if (storeName === 'liveLinks') {
                    entry.live = {
                        nativeTabId: valueOrKey?.nativeTabId,
                        logicalId: valueOrKey?.logicalId,
                        lastPersistedUrl: valueOrKey?.lastPersistedUrl,
                        lastPersistedTitle: valueOrKey?.lastPersistedTitle,
                        unmountPending: valueOrKey?.unmountPending
                    };
                } else if (storeName === 'sessions') {
                    entry.session = {
                        sessionId: valueOrKey?.sessionId,
                        revision: valueOrKey?.revision,
                        rootItemCount: valueOrKey?.rootItemCount,
                        logicalTabCount: valueOrKey?.logicalTabCount,
                        lastActiveLogicalId: valueOrKey?.lastActiveLogicalId
                    };
                }
            }
            txEntries.push(entry);
        };
        return {
            get raw() {
                return tx.raw;
            },
            put: (storeName, value) => {
                recordWrite(storeName, 'put', value);
                return tx.put(storeName, value);
            },
            add: (storeName, value) => {
                recordWrite(storeName, 'add', value);
                return tx.add(storeName, value);
            },
            delete: (storeName, key) => {
                recordWrite(storeName, 'delete', key);
                return tx.delete(storeName, key);
            },
            clear: storeName => {
                recordWrite(storeName, 'clear', storeName);
                return tx.clear(storeName);
            },
            get: (storeName, key) => tx.get(storeName, key),
            getAll: (storeName, query) => tx.getAll(storeName, query),
            getByIndex: (storeName, indexName, key) => tx.getByIndex(storeName, indexName, key),
            getAllByIndex: (storeName, indexName, key) => tx.getAllByIndex(storeName, indexName, key)
        };
    }

    /** Classifies one committed readwrite transaction and folds its write counts into the snapshot state. */
    #recordCommittedTransaction(storeNames, options, entries) {
        const counters = this.#counters;
        const effectiveDurability = options?.durability ?? 'default';
        const summary = {
            opJournalPuts: 0,
            opJournalDeletes: 0,
            nodesPuts: 0,
            nodesFinalPositiveLabelPuts: 0,
            nodesTemporaryNegativeLabelPuts: 0,
            nodesDeletes: 0,
            exportOutboxPuts: 0,
            exportOutboxDeletes: 0,
            liveLinksPuts: 0,
            sessionsPuts: 0,
            metaPuts: 0
        };
        const outboxKeysInTx = new Set();
        let duplicateOutboxKeyInTx = false;
        for (const entry of entries) {
            const { store, op } = entry;
            if (op === 'put' || op === 'add') {
                counters.writeOperations.total += 1;
                counters.incrementMap(counters.writeOperations.putByStore, store);
                if (store === 'opJournal') summary.opJournalPuts += 1;
                else if (store === 'nodes') {
                    summary.nodesPuts += 1;
                    // The direct atomic writer puts changed nodes twice inside one transaction:
                    // first a temporary unique negative label, then the final positive label.
                    if (Number.isSafeInteger(entry.node?.label) && entry.node.label < 0) {
                        summary.nodesTemporaryNegativeLabelPuts += 1;
                    } else {
                        summary.nodesFinalPositiveLabelPuts += 1;
                    }
                }
                else if (store === 'exportOutbox') summary.exportOutboxPuts += 1;
                else if (store === 'liveLinks') summary.liveLinksPuts += 1;
                else if (store === 'sessions') summary.sessionsPuts += 1;
                else if (store === 'meta') summary.metaPuts += 1;
                if (store === 'exportOutbox') {
                    const key = entry.outbox?.logicalId ?? JSON.stringify(entry.key?.logicalId ?? entry.key);
                    if (outboxKeysInTx.has(key)) duplicateOutboxKeyInTx = true;
                    outboxKeysInTx.add(key);
                    counters.outboxPutKeys.add(key);
                    const previous = counters.outboxPutKeyCounts.get(key) ?? 0;
                    counters.outboxPutKeyCounts.set(key, previous + 1);
                }
            } else if (op === 'delete') {
                counters.writeOperations.total += 1;
                counters.incrementMap(counters.writeOperations.deleteByStore, store);
                if (store === 'opJournal') summary.opJournalDeletes += 1;
                else if (store === 'nodes') summary.nodesDeletes += 1;
                else if (store === 'exportOutbox') summary.exportOutboxDeletes += 1;
            } else if (op === 'clear') {
                counters.writeOperations.total += 1;
                counters.incrementMap(counters.writeOperations.clearByStore, store);
            }
        }
        let classification = 'other-readwrite';
        const touchesOpJournal = storeNames.includes('opJournal');
        if (summary.exportOutboxPuts > 0) {
            counters.transactions.maxOutboxPutsPerTransaction = Math.max(
                counters.transactions.maxOutboxPutsPerTransaction,
                summary.exportOutboxPuts
            );
            if (duplicateOutboxKeyInTx) counters.transactions.duplicateOutboxKeyTransactions += 1;
        }
        const touchesDomainStore = summary.nodesPuts + summary.exportOutboxPuts + summary.liveLinksPuts + summary.sessionsPuts > 0;
        if (touchesOpJournal && summary.opJournalPuts > 0 && summary.opJournalDeletes === 0) {
            classification = 'journal';
            counters.transactions.journalTransactions += 1;
            counters.transactions.journalRowsWritten += summary.opJournalPuts;
            counters.transactions.maxJournalRowsPerTransaction = Math.max(
                counters.transactions.maxJournalRowsPerTransaction,
                summary.opJournalPuts
            );
            // Chromium reports transaction.durability; MemoryLogicalDriver/ScalableMemoryDriver report the validated request.
            const observedDurability = options?.observedDurability ?? effectiveDurability;
            if (observedDurability === 'strict' || effectiveDurability === 'strict') {
                counters.transactions.strictJournalTransactions += 1;
            }
        } else if (touchesOpJournal && summary.opJournalDeletes > 0) {
            classification = 'materialization';
            counters.transactions.materializationTransactions += 1;
            counters.transactions.materializationJournalRowsDeleted += summary.opJournalDeletes;
            if (summary.exportOutboxPuts > 0) counters.transactions.materializationTransactionsWithOutbox += 1;
        } else if (!touchesOpJournal && touchesDomainStore) {
            classification = 'direct-write';
            counters.transactions.directWriteTransactions += 1;
        } else {
            counters.transactions.otherReadwriteTransactions += 1;
        }
        counters.domainWrites.nodesPuts += summary.nodesPuts;
        counters.domainWrites.nodesFinalPositiveLabelPuts += summary.nodesFinalPositiveLabelPuts;
        counters.domainWrites.nodesTemporaryNegativeLabelPuts += summary.nodesTemporaryNegativeLabelPuts;
        counters.domainWrites.nodesDeletes += summary.nodesDeletes;
        counters.domainWrites.exportOutboxUpserts += summary.exportOutboxPuts;
        counters.domainWrites.exportOutboxDeletes += summary.exportOutboxDeletes;
        counters.domainWrites.liveLinksPuts += summary.liveLinksPuts;
        counters.domainWrites.sessionsPuts += summary.sessionsPuts;
        counters.domainWrites.metaPuts += summary.metaPuts;
        if (this.#writeObserver) {
            this.#writeObserver({
                storeNames: [...storeNames],
                classification,
                durability: effectiveDurability,
                entries
            });
        }
    }
}

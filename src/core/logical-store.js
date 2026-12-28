// Production IndexedDB schema and low-level storage helpers for the InfiniTabs logical core. This module owns store/index creation, v1 -> v2 journal-drain migration and transaction mechanics, never domain reducers or bookmark rules.

import { getKeyRangeConstructor, openDatabase, openTransaction, requestToPromise, transactionDone, validateTransactionDurability } from './indexeddb-driver.js';
import { MAX_LABEL } from './order-labels.js';
import {
    DATABASE_NAME,
    SCHEMA_VERSION,
    DEFAULT_PAGE_LIMIT,
    STORE_DEFINITIONS,
    STORE_DEFINITION_BY_NAME,
    createDefaultMetaRecords
} from './store-schema.js';
import { applyFoldedWrites, foldLegacyJournalRows } from './atomic-write-set.js';

export { DATABASE_NAME, SCHEMA_VERSION, DEFAULT_PAGE_LIMIT, STORE_DEFINITIONS, STORE_DEFINITION_BY_NAME, createDefaultMetaRecords };

const ensureStore = (db, transaction, definition) => {
    const store = db.objectStoreNames.contains(definition.name)
        ? transaction.objectStore(definition.name)
        : db.createObjectStore(definition.name, { keyPath: definition.keyPath });
    for (const index of definition.indexes) {
        if (!store.indexNames.contains(index.name)) {
            store.createIndex(index.name, index.keyPath, { unique: index.unique });
        }
    }
    return store;
};

/** Aborts a failed versionchange transaction; the open request then rejects instead of exposing a half-upgraded database. */
const abortUpgrade = transaction => {
    try {
        transaction.abort();
    } catch { /* The transaction may already be inactive because of an earlier request error. */ }
};

/**
 * Upgrades a version 1 (0.26.x) database to version 2.
 * Any durable pending opJournal write sets are folded in seq order and applied directly to the primary stores in the same versionchange transaction;
 * legacy unmountPending markers are stripped and the obsolete journal store plus sequence watermarks are removed before normal operations start.
 */
const migrateVersion1ToVersion2 = (db, transaction, metaStore) => {
    const finalize = () => {
        const liveLinksStore = transaction.objectStore('liveLinks');
        const liveRequest = liveLinksStore.getAll();
        liveRequest.onerror = () => abortUpgrade(transaction);
        liveRequest.onsuccess = () => {
            try {
                for (const row of Array.isArray(liveRequest.result) ? liveRequest.result : []) {
                    if (!row || !Object.prototype.hasOwnProperty.call(row, 'unmountPending')) continue;
                    const normalized = { ...row };
                    delete normalized.unmountPending;
                    liveLinksStore.put(normalized);
                }
                metaStore.put({ key: 'schemaVersion', value: SCHEMA_VERSION });
                metaStore.delete('lastAllocatedSeq');
                metaStore.delete('lastMaterializedSeq');
                if (db.objectStoreNames.contains('opJournal')) db.deleteObjectStore('opJournal');
            } catch (error) {
                console.error('[LogicalStore] Failed to finalize v2 schema migration', error);
                abortUpgrade(transaction);
            }
        };
    };
    if (!db.objectStoreNames.contains('opJournal')) {
        finalize();
        return;
    }
    const journalRequest = transaction.objectStore('opJournal').getAll();
    journalRequest.onerror = () => abortUpgrade(transaction);
    journalRequest.onsuccess = () => {
        try {
            const folded = foldLegacyJournalRows(Array.isArray(journalRequest.result) ? journalRequest.result : []);
            if (folded.writes.length > 0) {
                applyFoldedWrites(createTransactionHelpers(transaction), folded.writes);
            }
            finalize();
        } catch (error) {
            console.error('[LogicalStore] Failed to drain legacy opJournal rows during v2 migration', error);
            abortUpgrade(transaction);
        }
    };
};

const upgradeSchema = (db, event) => {
    const transaction = event?.target?.transaction ?? event?.currentTarget?.transaction;
    if (!transaction) {
        throw new Error('IndexedDB upgrade event is missing its versionchange transaction');
    }
    const oldVersion = event.oldVersion ?? 0;
    if (oldVersion > SCHEMA_VERSION) {
        throw new Error(`Cannot downgrade InfiniTabs core database from schema version ${oldVersion} to ${SCHEMA_VERSION}`);
    }
    for (const definition of STORE_DEFINITIONS) ensureStore(db, transaction, definition);
    const metaStore = transaction.objectStore('meta');
    if (oldVersion === 0) {
        // Fresh profiles start directly at the current schema and never create the legacy opJournal store.
        for (const record of createDefaultMetaRecords()) metaStore.put(record);
        return;
    }
    if (oldVersion === 1) {
        migrateVersion1ToVersion2(db, transaction, metaStore);
        return;
    }
    throw new Error(`Unsupported InfiniTabs core schema upgrade path from version ${oldVersion} to ${SCHEMA_VERSION}`);
};

const normalizeStoreNames = storeNames => {
    const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
    if (names.length === 0 || names.some(name => typeof name !== 'string' || !STORE_DEFINITION_BY_NAME.has(name))) {
        throw new TypeError('Unknown or empty IndexedDB store name list');
    }
    if (new Set(names).size !== names.length) {
        throw new TypeError('IndexedDB transaction store names must be unique');
    }
    return names;
};

/** Creates transaction-scoped write helpers whose requests are submitted synchronously by the caller. */
const createTransactionHelpers = transaction => Object.freeze({
    raw: transaction,
    put(storeName, value) {
        return transaction.objectStore(storeName).put(value);
    },
    add(storeName, value) {
        return transaction.objectStore(storeName).add(value);
    },
    delete(storeName, key) {
        return transaction.objectStore(storeName).delete(key);
    },
    clear(storeName) {
        return transaction.objectStore(storeName).clear();
    },
    get(storeName, key) {
        return transaction.objectStore(storeName).get(key);
    },
    getAll(storeName, query) {
        return query === undefined ? transaction.objectStore(storeName).getAll() : transaction.objectStore(storeName).getAll(query);
    },
    getByIndex(storeName, indexName, key) {
        return transaction.objectStore(storeName).index(indexName).get(key);
    },
    getAllByIndex(storeName, indexName, key) {
        return transaction.objectStore(storeName).index(indexName).getAll(key);
    }
});

/**
 * LogicalStore owns the production IndexedDB connection and schema helpers.
 * It exposes single-record/index conveniences plus an atomic runTransaction scope; domain code computes each action's complete write set while the repository serializes actions and commits them atomically.
 */
export class LogicalStore {
    #openPromise = null;
    #database = null;

    constructor({ databaseName = DATABASE_NAME, idbFactory = globalThis.indexedDB } = {}) {
        if (typeof databaseName !== 'string' || databaseName.length === 0) {
            throw new TypeError('databaseName must be a non-empty string');
        }
        this.databaseName = databaseName;
        this.idbFactory = idbFactory;
        this.strictDurabilitySupported = true;
        this.lastTransactionDurability = null;
        // Monotonic count of committed readwrite transactions touching shadow mapping tables. Shared shadow indexes
        // (legacy migration) compare this token to detect external admin/restore writes and refresh instead of duplicating.
        this.shadowMappingRevision = 0;
    }

    /** The open IDBDatabase handle, exposed for schema diagnostics and test introspection only. */
    get db() {
        return this.#database;
    }

    get database() {
        return this.#database;
    }

    get isOpen() {
        return Boolean(this.#database);
    }

    /** Opens the database, creating the exact current schema on first use and migrating v1 profiles. Repeated calls share one open promise. */
    async open() {
        if (this.#database) return this;
        if (this.#openPromise) return this.#openPromise;
        if (!this.idbFactory) {
            throw new Error('IndexedDB is unavailable in this environment');
        }
        this.#openPromise = (async () => {
            const db = await openDatabase(this.databaseName, SCHEMA_VERSION, upgradeSchema, this.idbFactory);
            this.#database = db;
            // A later schema upgrade in another tab must not leave this connection blocking the versionchange forever.
            db.onversionchange = () => {
                try { db.close(); } catch { /* Closing an already closing handle is harmless. */ }
                if (this.#database === db) this.#database = null;
            };
            return this;
        })();
        try {
            return await this.#openPromise;
        } finally {
            this.#openPromise = null;
        }
    }

    /** Closes the connection; callers own connection lifetime separately from logical services. */
    close() {
        if (this.#database) {
            try { this.#database.close(); } catch { /* Ignore a double close during teardown. */ }
            this.#database = null;
        }
    }

    #requireDatabase() {
        if (!this.#database) throw new Error('LogicalStore is not open');
        return this.#database;
    }

    #validateStoreName(storeName) {
        if (!STORE_DEFINITION_BY_NAME.has(storeName)) {
            throw new TypeError(`Unknown IndexedDB object store "${String(storeName)}"`);
        }
        return storeName;
    }

    /**
     * Starts one transaction through the shared openTransaction implementation with validated durability.
     * Unsupported, unverifiable, or mismatched strict durability is rejected and marks strictDurabilitySupported false; invalid durability strings throw TypeError without changing that health flag.
     */
    #beginTransaction(storeNames, mode, durability = 'default') {
        const db = this.#requireDatabase();
        const names = normalizeStoreNames(storeNames);
        if (mode !== 'readonly' && mode !== 'readwrite') {
            throw new TypeError(`Unsupported IndexedDB transaction mode "${String(mode)}"`);
        }
        const requestedDurability = validateTransactionDurability(durability);
        try {
            const transaction = openTransaction(db, names, mode, { durability: requestedDurability });
            const reportedDurability = typeof transaction.durability === 'string'
                ? transaction.durability
                : (mode === 'readwrite' ? requestedDurability : 'default');
            this.lastTransactionDurability = reportedDurability;
            return { transaction, effectiveDurability: reportedDurability };
        } catch (error) {
            if (error && (error.name === 'DurabilityUnsupportedError' || error.name === 'DurabilityUnverifiableError' || error.name === 'DurabilityMismatchError')) {
                this.strictDurabilitySupported = false;
            }
            throw error;
        }
    }

    /**
     * Runs a synchronous request-submission scope inside one IndexedDB transaction and awaits only transaction completion.
     * Awaiting non-IndexedDB work inside scopeFn is rejected because an idle transaction can auto-commit and break atomicity.
     */
    async runTransaction(storeNames, mode, scopeFn, { durability = 'default' } = {}) {
        if (typeof scopeFn !== 'function') {
            throw new TypeError('runTransaction requires a synchronous scope function');
        }
        const { transaction, effectiveDurability } = this.#beginTransaction(storeNames, mode, durability);
        const done = transactionDone(transaction, { durability: effectiveDurability });
        const helpers = createTransactionHelpers(transaction);
        const touchesShadowMappings = mode === 'readwrite'
            && (Array.isArray(storeNames) ? storeNames : [storeNames])
                .some(name => name === 'shadowContainers' || name === 'shadowLinks');
        try {
            const result = scopeFn(helpers);
            if (result && typeof result.then === 'function') {
                throw new TypeError('IndexedDB transaction scope must not return a promise or await non-IDB work');
            }
        } catch (error) {
            try {
                if (transaction.readyState !== 'done') transaction.abort();
            } catch { /* The transaction may already have aborted because of a request error. */ }
            try { await done; } catch { /* Preserve the caller's original error instead of the rollback abort error. */ }
            throw error;
        }
        await done;
        if (touchesShadowMappings) this.shadowMappingRevision += 1;
    }

    /** Reads one record by primary key. */
    async read(storeName, key) {
        const name = this.#validateStoreName(storeName);
        const { transaction } = this.#beginTransaction([name], 'readonly');
        const done = transactionDone(transaction);
        try {
            const value = await requestToPromise(transaction.objectStore(name).get(key));
            await done;
            return value;
        } catch (error) {
            try { await done; } catch { /* The transaction abort is secondary to the request error. */ }
            throw error;
        }
    }

    /** Enumerates one store in primary-key order, matching IDBObjectStore.getAll ordering. */
    async readAll(storeName) {
        const name = this.#validateStoreName(storeName);
        const { transaction } = this.#beginTransaction([name], 'readonly');
        const done = transactionDone(transaction);
        try {
            const values = await requestToPromise(transaction.objectStore(name).getAll());
            await done;
            return values;
        } catch (error) {
            try { await done; } catch { /* Preserve the primary failure. */ }
            throw error;
        }
    }

    /** Returns the first record selected by an index key, matching IDBIndex.get semantics. */
    async getByIndex(storeName, indexName, key) {
        const name = this.#validateStoreName(storeName);
        const { transaction } = this.#beginTransaction([name], 'readonly');
        const done = transactionDone(transaction);
        try {
            const value = await requestToPromise(transaction.objectStore(name).index(indexName).get(key));
            await done;
            return value;
        } catch (error) {
            try { await done; } catch { /* Preserve the primary failure. */ }
            throw error;
        }
    }

    /** Returns all records matching a non-unique or range index query in index order. */
    async getAllByIndex(storeName, indexName, key) {
        const name = this.#validateStoreName(storeName);
        const { transaction } = this.#beginTransaction([name], 'readonly');
        const done = transactionDone(transaction);
        try {
            const values = await requestToPromise(transaction.objectStore(name).index(indexName).getAll(key));
            await done;
            return values;
        } catch (error) {
            try { await done; } catch { /* Preserve the primary failure. */ }
            throw error;
        }
    }

    /**
     * Queries one bounded page of a container through the unique byContainerLabel index without scanning the whole container.
     * Forward paging fetches at most limit records plus one lookahead record; reverse paging uses the same limit+1 bound before returning records in ascending label order.
     * hasMoreBefore/hasMoreAfter are answered by bounded key-cursor existence probes for an actual container neighbor outside the returned label range, never by non-null bound heuristics.
     */
    async queryContainerPage(containerId, options = {}) {
        const { afterLabel = null, beforeLabel = null, limit = DEFAULT_PAGE_LIMIT } = options;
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
        this.#requireDatabase();
        const page = { containerId, items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 0 };
        const reverse = beforeLabel !== null && afterLabel === null;
        const emptyByBoundary = (afterLabel !== null && afterLabel >= MAX_LABEL)
            || (beforeLabel !== null && beforeLabel <= 0)
            || (afterLabel !== null && beforeLabel !== null && afterLabel >= beforeLabel);
        if (emptyByBoundary) {
            page.childCount = await this.#readContainerChildCount(containerId);
            return page;
        }
        const { transaction } = this.#beginTransaction(['nodes'], 'readonly');
        const done = transactionDone(transaction);
        const KeyRange = getKeyRangeConstructor(this.idbFactory);
        let range;
        if (afterLabel !== null && beforeLabel !== null) {
            range = KeyRange.bound([containerId, afterLabel], [containerId, beforeLabel], true, true);
        } else if (afterLabel !== null) {
            range = KeyRange.bound([containerId, afterLabel], [containerId, MAX_LABEL], true, false);
        } else if (beforeLabel !== null) {
            range = KeyRange.bound([containerId, 0], [containerId, beforeLabel], false, true);
        } else {
            range = KeyRange.bound([containerId, 0], [containerId, MAX_LABEL], false, false);
        }
        const index = transaction.objectStore('nodes').index('byContainerLabel');
        try {
            await new Promise((resolve, reject) => {
                const request = index.openCursor(range, reverse ? 'prev' : 'next');
                request.onerror = () => reject(request.error || new Error('Container cursor failed'));
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) {
                        resolve();
                        return;
                    }
                    if (page.items.length < limit) {
                        page.items.push(cursor.value);
                        cursor.continue();
                    } else {
                        // Reading this cursor value is the single lookahead record; we stop without requesting another key, preserving the limit+1 read bound.
                        resolve();
                    }
                };
            });
            await done;
        } catch (error) {
            try { await done; } catch { /* Preserve the cursor failure. */ }
            throw error;
        }
        if (reverse) page.items.reverse();
        if (page.items.length > 0) {
            const firstLabel = page.items[0].label;
            const lastLabel = page.items[page.items.length - 1].label;
            const neighbors = await this.#probeNeighborExistence(containerId, firstLabel, lastLabel);
            page.hasMoreBefore = neighbors.hasMoreBefore;
            page.hasMoreAfter = neighbors.hasMoreAfter;
        }
        page.childCount = await this.#readContainerChildCount(containerId);
        return page;
    }

    /**
     * Probes whether any node in the container lies strictly before firstLabel or strictly after lastLabel.
     * Two bounded openKeyCursor requests inside one readonly transaction each read at most one index key; no container scan occurs.
     */
    async #probeNeighborExistence(containerId, firstLabel, lastLabel) {
        const { transaction } = this.#beginTransaction(['nodes'], 'readonly');
        const done = transactionDone(transaction);
        const KeyRange = getKeyRangeConstructor(this.idbFactory);
        const index = transaction.objectStore('nodes').index('byContainerLabel');
        try {
            const beforeRequest = firstLabel > 0
                ? index.openKeyCursor(KeyRange.bound([containerId, 0], [containerId, firstLabel], false, true), 'next')
                : null;
            const afterRequest = lastLabel < MAX_LABEL
                ? index.openKeyCursor(KeyRange.bound([containerId, lastLabel], [containerId, MAX_LABEL], true, false), 'next')
                : null;
            const [beforeCursor, afterCursor] = await Promise.all([
                beforeRequest ? requestToPromise(beforeRequest) : Promise.resolve(null),
                afterRequest ? requestToPromise(afterRequest) : Promise.resolve(null)
            ]);
            await done;
            return { hasMoreBefore: Boolean(beforeCursor), hasMoreAfter: Boolean(afterCursor) };
        } catch (error) {
            try { await done; } catch { /* Preserve the primary probe failure. */ }
            throw error;
        }
    }

    /** Reads the stored primary-model counter for a root session or group container without scanning children. */
    async #readContainerChildCount(containerId) {
        const group = await this.read('nodes', containerId);
        if (group && group.kind === 'group') return Number.isSafeInteger(group.childCount) ? group.childCount : 0;
        const session = await this.read('sessions', containerId);
        if (session && Number.isSafeInteger(session.rootItemCount)) return session.rootItemCount;
        return 0;
    }
}

export default LogicalStore;

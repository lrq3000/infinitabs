// Persistent serial mutation pipeline backed by the opJournal write-ahead log. Producers submit precomputed write sets synchronously; one serial consumer commits journal rows durably and later folds/materializes them atomically with journal-row deletion.

import { STORE_DEFINITION_BY_NAME } from './logical-store.js';

const DEFAULT_MAX_BATCH_SIZE = 64;
const RING_COMPACT_THRESHOLD = 64;
// Sequence watermarks are owned by the pipeline's journal and materialization transactions; caller write sets must not race or overwrite them.
const RESERVED_META_KEYS = new Set(['lastAllocatedSeq', 'lastMaterializedSeq']);

/** Minimal O(1)-amortized FIFO ring used instead of Array.shift so queueing large bursts never copies the unread tail. */
export class MutationRingBuffer {
    #buffer = [];
    #head = 0;

    get length() {
        return this.#buffer.length - this.#head;
    }

    push(value) {
        this.#buffer.push(value);
    }

    /** Returns the unread head entry without removing it so the consumer can detect exclusive unit boundaries before slicing a batch. */
    peek() {
        return this.length === 0 ? undefined : this.#buffer[this.#head];
    }

    /**
     * Removes entries from the head in one slice and advances the head pointer.
     * Normal ungrouped entries take at most maxItems and stop before an exclusive unit or before an atomic batch group so grouped entries always start their own contiguous slice.
     * When the head belongs to a batch group, every consecutive entry sharing that group key is returned regardless of maxItems so one plan's interdependent label writes stay in a single journal/materialization transaction.
     */
    dequeueBatch(maxItems, stopBefore = null, groupKeyOf = null) {
        if (this.length === 0 || maxItems <= 0) return [];
        let end = this.#head;
        const first = this.#buffer[this.#head];
        if (stopBefore && stopBefore(first)) return [];
        const firstGroup = groupKeyOf ? groupKeyOf(first) : null;
        if (firstGroup !== null && firstGroup !== undefined) {
            while (end < this.#buffer.length) {
                const candidate = this.#buffer[end];
                if (stopBefore && stopBefore(candidate)) break;
                if (groupKeyOf(candidate) !== firstGroup) break;
                end += 1;
            }
        } else {
            const limit = Math.min(this.#head + maxItems, this.#buffer.length);
            while (end < limit) {
                const candidate = this.#buffer[end];
                if (stopBefore && stopBefore(candidate)) break;
                const candidateGroup = groupKeyOf ? groupKeyOf(candidate) : null;
                if (candidateGroup !== null && candidateGroup !== undefined) break;
                end += 1;
            }
        }
        const batch = this.#buffer.slice(this.#head, end);
        this.#head = end;
        this.#compactIfNeeded();
        return batch;
    }

    /** Returns unread entries without mutating queue state; used when terminal failure must reject everything queued. */
    toArray() {
        return this.#buffer.slice(this.#head);
    }

    clear() {
        this.#buffer = [];
        this.#head = 0;
    }

    #compactIfNeeded() {
        if (this.#head === this.#buffer.length) {
            this.#buffer = [];
            this.#head = 0;
            return;
        }
        // Periodically drop the consumed prefix; doubling the head condition keeps total copying amortized O(1) per entry.
        if (this.#head >= RING_COMPACT_THRESHOLD && this.#head * 2 >= this.#buffer.length) {
            this.#buffer = this.#buffer.slice(this.#head);
            this.#head = 0;
        }
    }
}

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

const validateWriteEntry = entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new TypeError('Each write entry must be an object');
    }
    const { store, key, op, value } = entry;
    if (typeof store !== 'string' || !STORE_DEFINITION_BY_NAME.has(store) || store === 'opJournal') {
        throw new TypeError(`Unsupported write target store "${String(store)}"`);
    }
    const normalizedKey = normalizeKey(key);
    if (store === 'meta' && typeof normalizedKey === 'string' && RESERVED_META_KEYS.has(normalizedKey)) {
        throw new TypeError(`MutationPipeline owns reserved meta key "${normalizedKey}"; caller write sets must not put or delete it`);
    }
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
        // Negative labels are an internal two-phase materialization trick only; callers must submit final positive safe-integer labels.
        throw new TypeError(`Node write for "${String(normalizedKey)}" requires a positive safe-integer label`);
    }
    return { store, key: normalizedKey, op, value };
};

const prepareWrites = writes => {
    if (!Array.isArray(writes)) throw new TypeError('writes must be an array');
    let cloned;
    try {
        cloned = structuredClone(writes);
    } catch (error) {
        throw new TypeError(`writes must be structured-cloneable: ${error.message}`);
    }
    const normalized = cloned.map(validateWriteEntry);
    return deepFreeze(normalized);
};

const createDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    // Callers may await only durable or only materialized; suppressing the unused branch's unhandled-rejection warning keeps both barriers independently observable.
    promise.catch(() => {});
    return { promise, resolve, reject, settled: false };
};

const settleDeferred = (deferred, method, value) => {
    if (deferred.settled) return;
    deferred.settled = true;
    deferred[method](value);
};

const readSeqValue = record => {
    if (record && Number.isSafeInteger(record.value) && record.value >= 0) return record.value;
    return 0;
};

/**
 * MutationPipeline serializes precomputed write sets through opJournal.
 * enqueueWrites returns two independent barriers: durable resolves at journal commit, materialized resolves after domain writes and journal deletion commit atomically.
 */
export class MutationPipeline {
    #store;
    #maxBatchSize;
    #strictByDefault;
    #ring = new MutationRingBuffer();
    #inFlight = [];
    #initialized = false;
    #sequenceReady = false;
    #replaying = false;
    #closing = false;
    #closed = false;
    #nextSeq = 1;
    #lastAllocatedSeq = 0;
    #lastMaterializedSeq = 0;
    // Monotonic internal queue order covers both journal write sets and exclusive runExclusive units without persisting any extra sequence numbers.
    #nextOrder = 0;
    #lastCompletedOrder = 0;
    #terminalError = null;
    #initError = null;
    #initPromise = null;
    #readyPromise = null;
    #settleReady = null;
    #pendingReplayRows = [];
    #closePromise = null;
    #consumerPromise = null;
    #consumerRunning = false;
    #consumerScheduled = false;
    #barrierWaiters = [];
    #drainWaiters = [];
    #strictRequests = 0;
    #strictDurabilitySupported = true;

    constructor({ store, maxBatchSize = DEFAULT_MAX_BATCH_SIZE, strictByDefault = false } = {}) {
        if (!store || typeof store.read !== 'function' || typeof store.readAll !== 'function' || typeof store.runTransaction !== 'function') {
            throw new TypeError('MutationPipeline requires a LogicalStore-compatible store with read, readAll, and runTransaction');
        }
        if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1) {
            throw new RangeError('maxBatchSize must be a positive safe integer');
        }
        this.#store = store;
        this.#maxBatchSize = maxBatchSize;
        this.#strictByDefault = Boolean(strictByDefault);
    }

    /**
     * Public readiness barrier that resolves once sequence watermarks and pending opJournal maxima are loaded.
     * It resolves independently of replay completion, so callers may `await pipeline.ready` and enqueue while replay is still running; new seqs allocate above every existing/pending journal row and queue behind replay.
     * Accessing this getter starts the same cached initialization used by init(), allowing enqueue-only callers to bootstrap without a separate init() call.
     */
    get ready() {
        if (this.#readyPromise) return this.#readyPromise;
        if (this.#closed) return Promise.reject(new Error('MutationPipeline is closed'));
        this.#ensureInitializationStarted();
        return this.#readyPromise;
    }

    /**
     * Opens the store when needed, loads sequence watermarks, and replays every pending opJournal row in seq order before resolving.
     * New enqueues accepted after `await pipeline.ready` during replay receive higher seq values and remain queued until replay finishes.
     * A bootstrap failure is cached as initError; repeat init() calls return the same rejected promise and enqueueWrites reports that initialization failed.
     */
    async init() {
        if (this.#closed) throw new Error('MutationPipeline is closed');
        this.#ensureInitializationStarted();
        return this.#initPromise;
    }

    #ensureInitializationStarted() {
        if (this.#initPromise) return;
        let resolveReady;
        let rejectReady;
        this.#readyPromise = new Promise((resolve, reject) => {
            resolveReady = resolve;
            rejectReady = reject;
        });
        // Suppress unhandled-rejection noise when callers await only init() or ignore ready on a failed pipeline.
        this.#readyPromise.catch(() => {});
        this.#settleReady = { resolve: resolveReady, reject: rejectReady };
        this.#initPromise = (async () => {
            await this.#loadSequenceState();
            await this.#replayPendingRows();
        })();
        this.#initPromise.catch(() => {});
    }

    /** Loads meta watermarks and pending journal maxima, validates rows, and resolves ready before replay starts. */
    async #loadSequenceState() {
        try {
            if (typeof this.#store.open === 'function') {
                await this.#store.open();
            }
            const [allocatedRecord, materializedRecord, pendingRecords] = await Promise.all([
                this.#store.read('meta', 'lastAllocatedSeq'),
                this.#store.read('meta', 'lastMaterializedSeq'),
                this.#store.readAll('opJournal')
            ]);
            const pendingRows = Array.isArray(pendingRecords) ? [...pendingRecords].sort((left, right) => Number(left?.seq) - Number(right?.seq)) : [];
            let highestPendingSeq = 0;
            for (const row of pendingRows) {
                if (!row || !Number.isSafeInteger(row.seq) || row.seq < 1) {
                    throw new Error('opJournal contains a row without a positive integer seq');
                }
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
                highestPendingSeq = Math.max(highestPendingSeq, row.seq);
            }
            const metaAllocatedSeq = readSeqValue(allocatedRecord);
            const metaMaterializedSeq = readSeqValue(materializedRecord);
            const highestKnownSeq = Math.max(metaAllocatedSeq, metaMaterializedSeq, highestPendingSeq);
            this.#lastAllocatedSeq = highestKnownSeq;
            this.#lastMaterializedSeq = metaMaterializedSeq;
            this.#nextSeq = highestKnownSeq + 1;
            this.#pendingReplayRows = pendingRows;
            // Sequence state is now known; enqueues arriving during replay allocate above every pending journal row.
            this.#sequenceReady = true;
            this.#settleReady?.resolve();
            this.#settleReady = null;
        } catch (error) {
            const normalized = error instanceof Error ? error : new Error(String(error));
            this.#initError = normalized;
            // Init failure is terminal and cached: expose it through both fields so health checks and close() agree with repeat init()/enqueue behavior.
            this.#terminalError ??= normalized;
            this.#settleReady?.reject(normalized);
            this.#settleReady = null;
            this.#resolveDrainWaitersIfIdle();
            throw normalized;
        }
    }

    /** Replays pending opJournal rows in maxBatchSize chunks after sequence state is already available to enqueues. */
    async #replayPendingRows() {
        const pendingRows = this.#pendingReplayRows;
        this.#pendingReplayRows = [];
        if (pendingRows.length > 0) {
            this.#replaying = true;
            try {
                for (let offset = 0; offset < pendingRows.length;) {
                    const firstRow = pendingRows[offset];
                    const group = firstRow.batchGroup ?? null;
                    let end = offset + 1;
                    if (group !== null) {
                        // All rows persisted for one atomic plan group replay in a single transaction even when the group exceeds maxBatchSize, because splitting label permutations would collide on the unique byContainerLabel index.
                        while (end < pendingRows.length && (pendingRows[end].batchGroup ?? null) === group) end += 1;
                    } else {
                        // Legacy or ordinary rows stay in maxBatchSize replay batches and stop before a grouped plan so no group starts mid-batch.
                        while (end < pendingRows.length
                            && end - offset < this.#maxBatchSize
                            && (pendingRows[end].batchGroup ?? null) === null) {
                            end += 1;
                        }
                    }
                    const batchRows = pendingRows.slice(offset, end);
                    const entries = batchRows.map(row => ({
                        seq: row.seq,
                        writes: prepareWrites(row.writes)
                    }));
                    const materializedThrough = await this.#materializeEntries(entries);
                    this.#lastMaterializedSeq = Math.max(this.#lastMaterializedSeq, materializedThrough);
                    offset = end;
                }
            } catch (error) {
                this.#replaying = false;
                this.#terminalError = error instanceof Error ? error : new Error(String(error));
                this.#rejectQueuedEntries(this.#terminalError);
                this.#rejectBarriers(this.#terminalError);
                this.#resolveDrainWaitersIfIdle();
                throw this.#terminalError;
            }
            this.#replaying = false;
        }
        this.#initialized = true;
        this.#scheduleConsumer();
        this.#resolveDrainWaitersIfIdle();
    }

    /**
     * Synchronously validates, deep-clones/freezes the bounded write set, allocates seq, and queues it for the serial consumer.
     * No promise is awaited before returning; durable and materialized expose distinct persistence stages.
     */
    enqueueWrites(writes, options = {}) {
        if (this.#closed || this.#closing) throw new Error('MutationPipeline is closed');
        if (this.#initError) {
            throw new Error(`MutationPipeline initialization failed: ${this.#initError.message}`, { cause: this.#initError });
        }
        if (!this.#sequenceReady) {
            throw new Error('MutationPipeline is not ready; await pipeline.ready before calling enqueueWrites()');
        }
        if (this.#terminalError) throw this.#terminalError;
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('enqueueWrites options must be an object');
        }
        const batchGroup = options.batchGroup ?? null;
        if (batchGroup !== null && (typeof batchGroup !== 'string' || batchGroup.length === 0)) {
            throw new TypeError('batchGroup must be a non-empty string when provided');
        }
        const strict = options.strict === undefined ? this.#strictByDefault : Boolean(options.strict);
        const validatedWrites = prepareWrites(writes);
        const seq = this.#nextSeq;
        this.#nextSeq += 1;
        this.#lastAllocatedSeq = Math.max(this.#lastAllocatedSeq, seq);
        if (strict) this.#strictRequests += 1;
        const entry = {
            seq,
            order: ++this.#nextOrder,
            writes: validatedWrites,
            // Optional shared group id lets the consumer and replay keep every chunk of one atomic plan in the same materialization transaction.
            batchGroup,
            strict,
            createdAt: Date.now(),
            durable: createDeferred(),
            materialized: createDeferred()
        };
        this.#ring.push(entry);
        this.#scheduleConsumer();
        return {
            seq,
            durable: entry.durable.promise,
            materialized: entry.materialized.promise
        };
    }

    /**
     * Enqueues an exclusive zero-argument async task into the same serial ring after prior journal/materialization entries.
     * The consumer finishes materializing every earlier write batch, then awaits this task while no journal write or domain materialization transaction runs; entries enqueued during the task wait behind it.
     * Exclusive units never allocate journal sequence numbers or write opJournal rows, and a task rejection rejects only this caller without marking the pipeline terminal.
     * Tasks are not re-entrant: calling runExclusive, materializePending, or close from inside a running task deadlocks and is forbidden.
     */
    async runExclusive(task) {
        if (typeof task !== 'function') throw new TypeError('runExclusive requires a task function');
        if (this.#closed || this.#closing) throw new Error('MutationPipeline is closed');
        if (this.#initError) {
            throw new Error(`MutationPipeline initialization failed: ${this.#initError.message}`, { cause: this.#initError });
        }
        if (this.#terminalError) throw this.#terminalError;
        // runExclusive is allowed before explicit init(): initialize and finish replay first so the exclusive unit lands after all recovered work.
        if (!this.#initialized) await this.init();
        // Lifecycle can change while awaiting initialization/replay; re-check before pushing an orphaned unit into a closed or terminal pipeline.
        if (this.#closed || this.#closing) throw new Error('MutationPipeline is closed');
        if (this.#terminalError) throw this.#terminalError;
        const deferred = createDeferred();
        const entry = {
            exclusive: true,
            order: ++this.#nextOrder,
            task,
            deferred
        };
        this.#ring.push(entry);
        this.#scheduleConsumer();
        return deferred.promise;
    }

    /**
     * Resolves after every journal row or exclusive unit submitted before this call has completed.
     * Rejects when the pipeline has hit a terminal journal or materialization failure.
     */
    async materializePending() {
        if (!this.#initPromise) {
            throw new Error('MutationPipeline.init() must be called before materializePending()');
        }
        await this.#initPromise;
        if (this.#terminalError) throw this.#terminalError;
        const hasPendingInMemory = this.#ring.length > 0 || this.#inFlight.length > 0 || this.#consumerRunning;
        if (!hasPendingInMemory) return;
        // Orders cover exclusive units as well as write sets, so a barrier cannot resolve before an earlier exclusive task finishes.
        const targetOrder = this.#nextOrder;
        if (targetOrder <= this.#lastCompletedOrder) return;
        return new Promise((resolve, reject) => {
            this.#barrierWaiters.push({ targetOrder, resolve, reject });
            this.#notifyBarriers();
        });
    }

    /** Number of in-memory operations accepted but not yet materialized (includes the active batch). */
    getPendingCount() {
        return this.#ring.length + this.#inFlight.length;
    }

    /** Snapshot of pipeline durability health and sequence watermarks for verification and diagnostics. */
    getHealth() {
        return Object.freeze({
            initialized: this.#initialized,
            closed: this.#closed,
            pendingCount: this.getPendingCount(),
            lastAllocatedSeq: this.#lastAllocatedSeq,
            lastMaterializedSeq: this.#lastMaterializedSeq,
            strictDurabilitySupported: this.#strictDurabilitySupported && this.#store.strictDurabilitySupported !== false,
            strictDurabilityRequests: this.#strictRequests,
            terminalError: this.#terminalError,
            initError: this.#initError
        });
    }

    /**
     * Gracefully stops accepting new operations and waits for already queued work to drain or fail.
     * The underlying store stays open because LogicalRepository queries may share it; callers close the store separately.
     */
    async close() {
        if (this.#closed) return;
        if (this.#closePromise) return this.#closePromise;
        this.#closing = true;
        this.#closePromise = (async () => {
            if (this.#initPromise) {
                try { await this.#initPromise; } catch { /* A failed init leaves terminalError; close still releases callers. */ }
            }
            if (this.#sequenceReady && !this.#terminalError) {
                if (this.#ring.length > 0) this.#scheduleConsumer();
                if (this.#consumerRunning || this.#ring.length > 0 || this.#replaying) {
                    await new Promise(resolve => this.#drainWaiters.push(resolve));
                }
            }
            this.#closed = true;
            this.#resolveDrainWaitersIfIdle();
        })();
        return this.#closePromise;
    }

    #scheduleConsumer() {
        if (this.#consumerScheduled || this.#consumerRunning || this.#replaying || !this.#initialized || this.#closed || this.#terminalError) return;
        if (this.#ring.length === 0) return;
        this.#consumerScheduled = true;
        // A microtask lets a synchronous burst of enqueues collect into one group-commit batch while still keeping enqueueWrites fully synchronous.
        queueMicrotask(() => {
            this.#consumerScheduled = false;
            this.#runConsumer();
        });
    }

    #runConsumer() {
        if (this.#consumerRunning) return this.#consumerPromise;
        this.#consumerRunning = true;
        this.#consumerPromise = (async () => {
            try {
                while (!this.#terminalError && !this.#replaying && this.#ring.length > 0) {
                    const head = this.#ring.peek();
                    if (!head) break;
                    if (head.exclusive) {
                        // Consume the exclusive unit alone; it has no journal row and must wait for all earlier materialization transactions.
                        this.#ring.dequeueBatch(1);
                        this.#inFlight = [head];
                        await this.#runExclusiveEntry(head);
                        this.#inFlight = [];
                        continue;
                    }
                    // Normal batches stop at the first exclusive unit or atomic batch group so one group never mixes with unrelated entries and journal/materialization transactions stay bounded per plan.
                    const batch = this.#ring.dequeueBatch(this.#maxBatchSize, entry => entry.exclusive === true, entry => entry.batchGroup ?? null);
                    if (batch.length === 0) break;
                    this.#inFlight = batch;
                    await this.#processBatch(batch);
                    this.#inFlight = [];
                }
            } catch (error) {
                const terminal = error instanceof Error ? error : new Error(String(error));
                this.#terminalError ??= terminal;
                for (const entry of this.#inFlight) {
                    if (entry.exclusive) {
                        this.#lastCompletedOrder = Math.max(this.#lastCompletedOrder, entry.order);
                        settleDeferred(entry.deferred, 'reject', this.#terminalError);
                        continue;
                    }
                    settleDeferred(entry.durable, 'reject', this.#terminalError);
                    settleDeferred(entry.materialized, 'reject', this.#terminalError);
                }
                this.#rejectQueuedEntries(this.#terminalError);
                this.#rejectBarriers(this.#terminalError);
            } finally {
                this.#consumerRunning = false;
                this.#inFlight = [];
                this.#resolveDrainWaitersIfIdle();
                if (this.#ring.length > 0 && !this.#terminalError && !this.#closed && !this.#replaying) this.#scheduleConsumer();
            }
        })();
        return this.#consumerPromise;
    }

    /** Executes one exclusive unit and always absorbs task failure locally so the serial consumer continues with later writes. */
    async #runExclusiveEntry(entry) {
        try {
            const result = await entry.task();
            this.#lastCompletedOrder = Math.max(this.#lastCompletedOrder, entry.order);
            settleDeferred(entry.deferred, 'resolve', result);
        } catch (error) {
            // Prior journal rows were already materialized before this unit started, so only this caller observes the task error; pipeline health stays usable.
            this.#lastCompletedOrder = Math.max(this.#lastCompletedOrder, entry.order);
            settleDeferred(entry.deferred, 'reject', error);
        } finally {
            this.#notifyBarriers();
        }
    }

    async #processBatch(batch) {
        // Only seqs actually included in this journal transaction may advance the durable watermark; later enqueued-but-unjournaled entries belong to future serial batches.
        const journaledMaxSeq = batch.reduce((maxSeq, entry) => Math.max(maxSeq, entry.seq), 0);
        const durability = batch.some(entry => entry.strict) ? 'strict' : 'default';
        const journalRows = batch.map(entry => {
            const row = {
                seq: entry.seq,
                kind: 'write-set',
                writes: entry.writes,
                createdAt: entry.createdAt
            };
            // Ordinary rows keep the historical row shape; atomic plan group rows persist their shared id so crash replay can reconstruct the whole transaction.
            if (entry.batchGroup !== null && entry.batchGroup !== undefined) row.batchGroup = entry.batchGroup;
            return row;
        });
        try {
            await this.#store.runTransaction(['opJournal', 'meta'], 'readwrite', tx => {
                for (const row of journalRows) tx.put('opJournal', row);
                tx.put('meta', { key: 'lastAllocatedSeq', value: journaledMaxSeq });
            }, { durability });
        } catch (error) {
            const terminal = error instanceof Error ? error : new Error(String(error));
            this.#terminalError = terminal;
            this.#strictDurabilitySupported = this.#store.strictDurabilitySupported !== false && this.#strictDurabilitySupported;
            for (const entry of batch) {
                settleDeferred(entry.durable, 'reject', terminal);
                settleDeferred(entry.materialized, 'reject', terminal);
            }
            this.#rejectQueuedEntries(terminal);
            this.#rejectBarriers(terminal);
            this.#resolveDrainWaitersIfIdle();
            return;
        }
        this.#strictDurabilitySupported = this.#store.strictDurabilitySupported !== false && this.#strictDurabilitySupported;
        // Journal durability is now proven; resolve the durable barrier for every seq committed in this group transaction.
        for (const entry of batch) {
            settleDeferred(entry.durable, 'resolve', undefined);
        }
        try {
            const materializedThrough = await this.#materializeEntries(batch);
            this.#lastMaterializedSeq = Math.max(this.#lastMaterializedSeq, materializedThrough);
            // Advance the internal queue completion watermark only after the materialization transaction commits, including every folded write set in this batch.
            const batchLastOrder = batch.length > 0 ? batch[batch.length - 1].order : 0;
            this.#lastCompletedOrder = Math.max(this.#lastCompletedOrder, batchLastOrder);
        } catch (error) {
            const terminal = error instanceof Error ? error : new Error(String(error));
            this.#terminalError = terminal;
            for (const entry of batch) {
                settleDeferred(entry.materialized, 'reject', terminal);
            }
            this.#rejectQueuedEntries(terminal);
            this.#rejectBarriers(terminal);
            this.#resolveDrainWaitersIfIdle();
            return;
        }
        for (const entry of batch) {
            settleDeferred(entry.materialized, 'resolve', undefined);
        }
        this.#notifyBarriers();
    }

    /** Folds writes by (store,key) in seq order and atomically applies final records plus journal-row deletion. */
    async #materializeEntries(entries) {
        const folded = new Map();
        for (const entry of entries) {
            for (const write of entry.writes) {
                // Map.set replaces the prior value for the same identity while retaining insertion order; the last put/delete in seq order wins.
                folded.set(writeIdentity(write.store, write.key), write);
            }
        }
        const nodePuts = [];
        const nodeDeletes = [];
        const otherPuts = [];
        const otherDeletes = [];
        const touchedStores = new Set(['opJournal', 'meta']);
        for (const write of folded.values()) {
            touchedStores.add(write.store);
            if (write.store === 'nodes') {
                if (write.op === 'put') nodePuts.push(write);
                else nodeDeletes.push(write);
            } else if (write.op === 'put') {
                otherPuts.push(write);
            } else {
                otherDeletes.push(write);
            }
        }
        const seqs = entries.map(entry => entry.seq);
        const batchLastSeq = seqs.length > 0 ? seqs[seqs.length - 1] : 0;
        const nextMaterializedSeq = Math.max(this.#lastMaterializedSeq, batchLastSeq);
        await this.#store.runTransaction([...touchedStores], 'readwrite', tx => {
            // First pass removes deleted records and temporarily moves every changed node onto unique negative labels, freeing old positive (containerId,label) index keys.
            for (const write of nodeDeletes) tx.delete('nodes', write.key);
            for (const write of otherDeletes) tx.delete(write.store, write.key);
            nodePuts.forEach((write, index) => {
                tx.put('nodes', { ...write.value, label: -(index + 1) });
            });
            // Second pass writes final positive-label nodes and all other final records; no intermediate state can escape because the whole transaction commits or aborts once.
            for (const write of nodePuts) tx.put('nodes', write.value);
            for (const write of otherPuts) tx.put(write.store, write.value);
            for (const seq of seqs) tx.delete('opJournal', seq);
            tx.put('meta', { key: 'lastMaterializedSeq', value: nextMaterializedSeq });
        });
        return nextMaterializedSeq;
    }

    #rejectQueuedEntries(error) {
        const queued = this.#ring.toArray();
        this.#ring.clear();
        for (const entry of queued) {
            if (entry.exclusive) {
                settleDeferred(entry.deferred, 'reject', error);
                continue;
            }
            settleDeferred(entry.durable, 'reject', error);
            settleDeferred(entry.materialized, 'reject', error);
        }
    }

    #rejectBarriers(error) {
        const waiters = this.#barrierWaiters;
        this.#barrierWaiters = [];
        for (const waiter of waiters) waiter.reject(error);
    }

    #notifyBarriers() {
        if (this.#barrierWaiters.length === 0) return;
        const remaining = [];
        for (const waiter of this.#barrierWaiters) {
            if (this.#terminalError) waiter.reject(this.#terminalError);
            else if (waiter.targetOrder <= this.#lastCompletedOrder) waiter.resolve();
            else remaining.push(waiter);
        }
        this.#barrierWaiters = remaining;
    }

    #resolveDrainWaitersIfIdle() {
        if (!this.#terminalError && !this.#initError && (this.#consumerRunning || this.#ring.length > 0 || this.#replaying || (!this.#initialized && !this.#closed))) return;
        const waiters = this.#drainWaiters;
        this.#drainWaiters = [];
        for (const resolve of waiters) resolve();
    }
}

export default MutationPipeline;

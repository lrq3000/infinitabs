// LogicalRepository is the domain reducer and query facade over the direct, action-time IndexedDB store.
// It keeps only bounded hot caches (nodes, container max-label summaries) and the small live-link maps as derived accelerators; every accepted mutation is computed into one complete write set and committed atomically to the actual primary records before success is reported.

import { commitWriteSet } from './atomic-write-set.js';
import {
    LABEL_GAP,
    MAX_LABEL,
    RELABEL_BLOCK,
    computeRelabelAssignments,
    initialLabel,
    labelAfterLast
} from './order-labels.js';
import { validateBookmarkImportPlan } from './bookmark-importer.js';

const DEFAULT_CACHE_SIZE = 512;
const MAX_GET_NODES_BATCH = 500;
const ADMIN_IMPORT_BATCH_SIZE = 200;
// Bounded retry count for injected UUID factories so an always-colliding factory fails with an explicit error instead of looping forever.
const MAX_UUID_GENERATION_ATTEMPTS = 10;
const RELATION_VALUES = new Set(['before', 'after']);

/**
 * Read-only dynamic view over an internal Set. It keeps instanceof Set true while forwarding reads to the live backing Set and rejecting mutation with TypeError.
 */
class ReadOnlySetView extends Set {
    #target;

    constructor(target) {
        super();
        this.#target = target;
    }

    get size() { return this.#target.size; }
    has(value) { return this.#target.has(value); }
    keys() { return this.#target.keys(); }
    values() { return this.#target.values(); }
    entries() { return this.#target.entries(); }
    [Symbol.iterator]() { return this.#target[Symbol.iterator](); }
    forEach(callbackFn, thisArg) {
        for (const value of this.#target) callbackFn.call(thisArg, value, value, this);
    }
    add() { throw new TypeError('Read-only set view does not support add()'); }
    delete() { throw new TypeError('Read-only set view does not support delete()'); }
    clear() { throw new TypeError('Read-only set view does not support clear()'); }
}

/**
 * Read-only dynamic view over an internal Map used for live-tab exposure. It forwards get/has/size/iterators/forEach to the live backing Map and throws TypeError on set/delete/clear.
 * Extending Map preserves instanceof Map for live placement callers that detect native Map inputs, while wrapping values protects nested Sets from external mutation.
 */
class ReadOnlyMapView extends Map {
    #target;
    #wrapValue;

    constructor(target, wrapValue = value => value) {
        super();
        this.#target = target;
        this.#wrapValue = wrapValue;
    }

    get size() { return this.#target.size; }
    get(key) {
        if (!this.#target.has(key)) return undefined;
        return this.#wrapValue(this.#target.get(key));
    }
    has(key) { return this.#target.has(key); }
    keys() { return this.#target.keys(); }
    *values() {
        for (const value of this.#target.values()) yield this.#wrapValue(value);
    }
    *entries() {
        for (const [key, value] of this.#target.entries()) yield [key, this.#wrapValue(value)];
    }
    [Symbol.iterator]() { return this.entries(); }
    forEach(callbackFn, thisArg) {
        for (const [key, value] of this.#target.entries()) callbackFn.call(thisArg, this.#wrapValue(value), key, this);
    }
    set() { throw new TypeError('Read-only map view does not support set()'); }
    delete() { throw new TypeError('Read-only map view does not support delete()'); }
    clear() { throw new TypeError('Read-only map view does not support clear()'); }
}

const clone = value => (value === undefined ? undefined : structuredClone(value));

const createLocalWorkerEpoch = () => (typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `epoch-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const isRecordObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const assertNonEmptyString = (value, label) => {
    if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
    return value;
};

const assertString = (value, label) => {
    if (typeof value !== 'string') throw new TypeError(`${label} must be a string`);
    return value;
};

const assertRelation = (value, label = 'relation') => {
    if (!RELATION_VALUES.has(value)) throw new TypeError(`${label} must be "before" or "after"`);
    return value;
};

const assertSafeInteger = (value, label, { allowNegative = true } = {}) => {
    if (!Number.isSafeInteger(value) || (!allowNegative && value < 0)) {
        throw new RangeError(`${label} must be a ${allowNegative ? '' : 'non-negative '}safe integer`);
    }
    return value;
};

const makeNoopReceipt = value => ({
    seq: 0,
    value: value === undefined ? undefined : clone(value),
    durable: Promise.resolve(),
    materialized: Promise.resolve()
});

const normalizePosition = position => {
    if (!isRecordObject(position)) throw new TypeError('position must be an object');
    const endOfContainer = position.endOfContainer === true;
    if (endOfContainer) {
        return {
            endOfContainer: true,
            anchorLogicalId: null,
            relation: null,
            exportAnchorLogicalId: null,
            exportRelation: null
        };
    }
    const anchorLogicalId = assertNonEmptyString(position.anchorLogicalId, 'position.anchorLogicalId');
    const relation = assertRelation(position.relation ?? 'after', 'position.relation');
    let exportAnchorLogicalId = null;
    let exportRelation = null;
    if (Object.prototype.hasOwnProperty.call(position, 'exportAnchorLogicalId')) {
        exportAnchorLogicalId = position.exportAnchorLogicalId === null || position.exportAnchorLogicalId === undefined
            ? null
            : assertNonEmptyString(position.exportAnchorLogicalId, 'position.exportAnchorLogicalId');
        if (exportAnchorLogicalId === null) {
            exportRelation = null;
        } else {
            exportRelation = assertRelation(position.exportRelation ?? relation, 'position.exportRelation');
        }
    }
    return { endOfContainer: false, anchorLogicalId, relation, exportAnchorLogicalId, exportRelation };
};

const outboxTemplate = (logicalId, nodeKind) => ({
    logicalId,
    // seq is assigned by #buildWriteSet while the mutation lock is held; it becomes durable in the same transaction as the node record.
    seq: undefined,
    operation: 'upsert',
    nodeKind,
    bookmarkId: null,
    dirtyContent: false,
    dirtyPosition: false,
    dirtyGroupMeta: false,
    anchorLogicalId: null,
    positionRelation: null,
    tombstone: null,
    revision: 0
});

const compareContainerItems = (left, right) => {
    if (left.label !== right.label) return left.label - right.label;
    return String(left.logicalId).localeCompare(String(right.logicalId));
};

export class LogicalRepository {
    #store;
    #createUuid;
    #clock;
    #listeners = new Set();
    #nodeCache = new Map();
    #sessions = new Map();
    #containerSummaries = new Map();
    #liveRecordsByNative = new Map();
    #liveNativeToLogical = new Map();
    #liveLogicalToNatives = new Map();
    #liveByNativeTabIdView;
    #liveByLogicalIdView;
    #readOnlySetViews = new WeakMap();
    #nextActionSeq = 1;
    #nextOutboxSeq = 1;
    // Ephemeral worker/session sync tokens: O(T) memory, never persisted to IndexedDB.
    #workerEpoch;
    #sessionSeq = new Map();
    #initPromise = null;
    #initialized = false;
    #mutationTail = Promise.resolve();
    #adminImportActive = false;
    #exclusiveActive = false;

    constructor({
        store,
        cacheSize = DEFAULT_CACHE_SIZE,
        createUuid = () => crypto.randomUUID(),
        clock = () => Date.now(),
        workerEpoch = null
    } = {}) {
        if (!store || typeof store.read !== 'function' || typeof store.readAll !== 'function'
            || typeof store.runTransaction !== 'function' || typeof store.queryContainerPage !== 'function') {
            throw new TypeError('LogicalRepository requires a LogicalStore-compatible store');
        }
        if (!Number.isSafeInteger(cacheSize) || cacheSize < 0) {
            throw new RangeError('cacheSize must be a non-negative safe integer');
        }
        if (typeof createUuid !== 'function') throw new TypeError('createUuid must be a function');
        if (typeof clock !== 'function') throw new TypeError('clock must be a function');
        this.cacheSize = cacheSize;
        this.#store = store;
        this.#createUuid = createUuid;
        this.#clock = clock;
        this.#workerEpoch = typeof workerEpoch === 'string' && workerEpoch.length > 0 ? workerEpoch : createLocalWorkerEpoch();
        this.#liveByNativeTabIdView = new ReadOnlyMapView(this.#liveNativeToLogical);
        this.#liveByLogicalIdView = new ReadOnlyMapView(this.#liveLogicalToNatives, set => this.#getReadOnlySetView(set));
    }

    /** Public read-only store handle required by bookmark shadow/importer integration. */
    get store() {
        return this.#store;
    }

    /** Ephemeral worker epoch used by sync tokens; changes whenever a new worker core initializes. */
    getWorkerEpoch() {
        return this.#workerEpoch;
    }

    /** Sets a fresh worker epoch and clears the in-memory per-session sequence map without touching IndexedDB. */
    setWorkerEpoch(workerEpoch) {
        assertNonEmptyString(workerEpoch, 'workerEpoch');
        if (workerEpoch === this.#workerEpoch) return;
        this.#workerEpoch = workerEpoch;
        this.#sessionSeq.clear();
    }

    /** O(1) expected in-memory sync token lookup; never reads IndexedDB. */
    getSessionSyncToken(sessionId) {
        assertNonEmptyString(sessionId, 'sessionId');
        return {
            workerEpoch: this.#workerEpoch,
            sessionSeq: this.#sessionSeq.get(sessionId) ?? 0
        };
    }

    /** Small dynamic read-only nativeTabId -> logicalId Map view used by live placement; size scales with M live tabs. */
    get liveByNativeTabId() {
        return this.#liveByNativeTabIdView;
    }

    /** Small dynamic read-only logicalId -> Set<nativeTabId> Map view; values are read-only Set views over live maps sized by M live tabs, never N logical items. */
    get liveByLogicalId() {
        return this.#liveByLogicalIdView;
    }

    #getReadOnlySetView(set) {
        if (!(set instanceof Set)) return set;
        let view = this.#readOnlySetViews.get(set);
        if (!view) {
            view = new ReadOnlySetView(set);
            this.#readOnlySetViews.set(set, view);
        }
        return view;
    }

    /** Introspection for cache-bound tests and diagnostics; not part of the domain write path. */
    getCacheStats() {
        return {
            nodeCacheSize: this.#nodeCache.size,
            containerSummaryCount: this.#containerSummaries.size,
            liveNativeCount: this.#liveRecordsByNative.size,
            liveLogicalCount: this.#liveLogicalToNatives.size,
            sessionCount: this.#sessions.size,
            cacheSize: this.cacheSize
        };
    }

    /**
     * Opens the store (whose schema migration drains any legacy opJournal rows before resolving), then loads only the small session/live-link maps and outbox sequence watermark.
     */
    async init() {
        if (this.#initPromise) return this.#initPromise;
        this.#initPromise = (async () => {
            if (typeof this.#store.open === 'function') await this.#store.open();
            await this.#loadStateFromStore();
            this.#initialized = true;
        })();
        this.#initPromise.catch(() => { /* Keep the rejection observable to callers while avoiding unhandled noise. */ });
        return this.#initPromise;
    }

    /** Subscribes to committed domain events; returns an idempotent unsubscribe function. */
    onDomainEvent(listener) {
        if (typeof listener !== 'function') throw new TypeError('listener must be a function');
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    /** Clears derived hot caches and reloads committed sessions/liveLinks/outbox watermarks from IndexedDB. */
    async reloadCacheFromStore() {
        if (this.#exclusiveActive) {
            await this.#loadStateFromStore();
            return;
        }
        await this.#withMutationLock(() => this.#loadStateFromStore());
    }

    /**
     * Runs fn while repository mutations are blocked; direct shadow/importer bookkeeping transactions use this fence so they never interleave with an action commit.
     * fn must not call repository mutation methods (non-reentrant) and should use the direct store handle instead.
     */
    async runExclusive(fn) {
        if (typeof fn !== 'function') throw new TypeError('runExclusive requires a function');
        return this.#withMutationLock(async () => {
            this.#exclusiveActive = true;
            try {
                return await fn();
            } finally {
                this.#exclusiveActive = false;
            }
        });
    }

    /** Serializes action planning and direct commit so concurrent async callers observe one deterministic committed order. */
    #withMutationLock(task) {
        const run = this.#mutationTail.then(task, task);
        this.#mutationTail = run.then(() => undefined, () => undefined);
        return run;
    }

    async #loadStateFromStore() {
        const [sessions, liveLinks, metaOutbox, outboxRows] = await Promise.all([
            this.#store.readAll('sessions'),
            this.#store.readAll('liveLinks'),
            this.#store.read('meta', 'lastOutboxSeq'),
            this.#store.readAll('exportOutbox')
        ]);
        this.#nodeCache.clear();
        this.#containerSummaries.clear();
        this.#sessions.clear();
        for (const session of Array.isArray(sessions) ? sessions : []) {
            this.#sessions.set(session.sessionId, clone(session));
        }
        this.#liveRecordsByNative.clear();
        this.#liveNativeToLogical.clear();
        this.#liveLogicalToNatives.clear();
        for (const link of Array.isArray(liveLinks) ? liveLinks : []) {
            this.#setLiveRecordInMemory(clone(link));
        }
        let highestOutboxSeq = Number.isSafeInteger(metaOutbox?.value) && metaOutbox.value >= 0 ? metaOutbox.value : 0;
        for (const row of Array.isArray(outboxRows) ? outboxRows : []) {
            if (Number.isSafeInteger(row?.seq) && row.seq > highestOutboxSeq) highestOutboxSeq = row.seq;
        }
        this.#nextOutboxSeq = highestOutboxSeq + 1;
    }

    #newPlan() {
        return {
            nodeChanges: new Map(),
            sessionChanges: new Map(),
            sessionDeleteRevisions: new Map(),
            liveChanges: new Map(),
            nativeGroupLinkChanges: new Map(),
            outboxChanges: new Map(),
            summaryUpdates: new Map(),
            summaryInvalidations: new Set(),
            relabeledExistingIds: new Set(),
            nodeEventSpecs: [],
            directEvents: [],
            liveEventLogicalIds: new Set(),
            // Captured node sessionId/revision per live-change logicalId so cold detach/replace/delete events never fall back to revision 0/null session.
            liveEventMeta: new Map(),
            // Descendant sessionId-only updates are ordered after core node/counter/session writes within the same atomic write set.
            bulkNodeUpdateIds: new Set(),
            hasNodeLabelAssignment: false,
            hasMultipleMoverAssignments: false,
            changesExistingLabels: false,
            hasNodeDelete: false
        };
    }

    #touchCacheEntry(map, key, value) {
        if (map.has(key)) map.delete(key);
        map.set(key, value);
        while (map.size > this.cacheSize) {
            const oldest = map.keys().next().value;
            map.delete(oldest);
        }
    }

    #cacheNode(record) {
        if (!record) return;
        this.#touchCacheEntry(this.#nodeCache, record.logicalId, clone(record));
    }

    #getCachedNode(logicalId) {
        if (!this.#nodeCache.has(logicalId)) return null;
        const record = this.#nodeCache.get(logicalId);
        this.#nodeCache.delete(logicalId);
        this.#nodeCache.set(logicalId, record);
        return record;
    }

    #summaryGet(containerId) {
        if (!this.#containerSummaries.has(containerId)) return undefined;
        const summary = this.#containerSummaries.get(containerId);
        this.#containerSummaries.delete(containerId);
        this.#containerSummaries.set(containerId, summary);
        return summary;
    }

    #summarySet(containerId, summary) {
        this.#touchCacheEntry(this.#containerSummaries, containerId, summary);
    }

    #setLiveRecordInMemory(link) {
        const previous = this.#liveRecordsByNative.get(link.nativeTabId);
        if (previous) {
            const oldSet = this.#liveLogicalToNatives.get(previous.logicalId);
            if (oldSet) {
                oldSet.delete(previous.nativeTabId);
                if (oldSet.size === 0) this.#liveLogicalToNatives.delete(previous.logicalId);
            }
        }
        this.#liveRecordsByNative.set(link.nativeTabId, link);
        this.#liveNativeToLogical.set(link.nativeTabId, link.logicalId);
        let set = this.#liveLogicalToNatives.get(link.logicalId);
        if (!set) {
            set = new Set();
            this.#liveLogicalToNatives.set(link.logicalId, set);
        }
        set.add(link.nativeTabId);
    }

    #removeLiveRecordInMemory(nativeTabId) {
        const previous = this.#liveRecordsByNative.get(nativeTabId);
        if (!previous) return null;
        this.#liveRecordsByNative.delete(nativeTabId);
        this.#liveNativeToLogical.delete(nativeTabId);
        const set = this.#liveLogicalToNatives.get(previous.logicalId);
        if (set) {
            set.delete(nativeTabId);
            if (set.size === 0) this.#liveLogicalToNatives.delete(previous.logicalId);
        }
        return previous;
    }

    #liveTabIdsFor(logicalId) {
        const set = this.#liveLogicalToNatives.get(logicalId);
        return set ? [...set].sort((left, right) => left - right) : [];
    }

    #emit(event, durabilityState = 'committed') {
        const delivered = { ...event, durabilityState };
        for (const listener of [...this.#listeners]) {
            try {
                listener(delivered);
            } catch (error) {
                // Listener failures must not abort a committed domain mutation after its durable transaction has already landed.
                console.error('[LogicalRepository] domain event listener failed', error);
            }
        }
    }

    /** Reads the unique shadowLinks row for a logicalId while tolerating drivers that return either a single record or a one-element array from getByIndex. */
    async #readShadowLink(logicalId) {
        if (typeof this.#store.getByIndex !== 'function') return null;
        const result = await this.#store.getByIndex('shadowLinks', 'byLogicalId', logicalId);
        if (Array.isArray(result)) return result[0] ?? null;
        return result ?? null;
    }

    /** Records affected live-change logicalIds with the revision/session captured during planning instead of re-reading evicted/removed cache entries at emit time. */
    #recordLiveEvent(plan, logicalId, meta = null) {
        plan.liveEventLogicalIds.add(logicalId);
        const previous = plan.liveEventMeta.get(logicalId);
        const sessionId = meta && Object.prototype.hasOwnProperty.call(meta, 'sessionId') && meta.sessionId !== undefined
            ? meta.sessionId
            : (previous?.sessionId ?? null);
        const revision = meta && Number.isSafeInteger(meta.revision)
            ? meta.revision
            : (previous?.revision ?? 0);
        plan.liveEventMeta.set(logicalId, { sessionId, revision });
    }

    /** Loads an affected logical node through the plan view/cache/store before recording its live-change metadata, so cold cache paths still carry revision and sessionId. */
    async #planLiveEventFor(plan, logicalId, fallback = {}) {
        const node = await this.#getPlanNode(plan, logicalId);
        this.#recordLiveEvent(plan, logicalId, {
            sessionId: node?.sessionId ?? fallback.sessionId ?? null,
            revision: Number.isSafeInteger(node?.revision) ? node.revision : (fallback.revision ?? 0)
        });
    }

    /** Allocates one fresh UUID that collides with no committed node/session/outbox/shadow mapping, retrying a bounded number of times. */
    async #generateUniqueId(kind, plan = null) {
        let lastCandidate = null;
        for (let attempt = 1; attempt <= MAX_UUID_GENERATION_ATTEMPTS; attempt += 1) {
            const candidate = assertNonEmptyString(this.#createUuid(), 'createUuid()');
            lastCandidate = candidate;
            if (await this.#isCandidateIdTaken(kind, candidate, plan)) continue;
            return candidate;
        }
        throw new Error(`UUID collision guard exhausted ${MAX_UUID_GENERATION_ATTEMPTS} attempts for ${kind}: last candidate ${lastCandidate} already exists`);
    }

    async #isCandidateIdTaken(kind, candidate, plan) {
        if (kind === 'session') {
            if (this.#sessions.has(candidate) || this.#nodeCache.has(candidate)
                || plan?.sessionChanges.has(candidate) || plan?.nodeChanges.has(candidate)) {
                return true;
            }
            const [existingSession, existingNode, pendingOutbox, shadowLink] = await Promise.all([
                this.#store.read('sessions', candidate),
                this.#store.read('nodes', candidate),
                this.#store.read('exportOutbox', candidate),
                this.#readShadowLink(candidate)
            ]);
            return Boolean(existingSession || existingNode || pendingOutbox || shadowLink);
        }
        if (this.#nodeCache.has(candidate) || this.#sessions.has(candidate)
            || plan?.nodeChanges.has(candidate) || plan?.sessionChanges.has(candidate)) {
            return true;
        }
        const [existingNode, existingSession, pendingOutbox, shadowLink] = await Promise.all([
            this.#store.read('nodes', candidate),
            this.#store.read('sessions', candidate),
            this.#store.read('exportOutbox', candidate),
            this.#readShadowLink(candidate)
        ]);
        return Boolean(existingNode || existingSession || pendingOutbox || shadowLink);
    }

    #planNodeEvent(plan, type, logicalId, extra = {}) {
        plan.nodeEventSpecs.push({ type, logicalId, extra });
    }

    async #getPlanNode(plan, logicalId) {
        if (plan.nodeChanges.has(logicalId)) return plan.nodeChanges.get(logicalId);
        const cached = this.#getCachedNode(logicalId);
        if (cached) return cached;
        const record = await this.#store.read('nodes', logicalId);
        if (record) this.#cacheNode(record);
        return record ?? null;
    }

    async #getPlanSession(plan, sessionId) {
        if (plan.sessionChanges.has(sessionId)) return plan.sessionChanges.get(sessionId);
        if (this.#sessions.has(sessionId)) return this.#sessions.get(sessionId);
        const session = await this.#store.read('sessions', sessionId);
        if (session) this.#sessions.set(sessionId, clone(session));
        return session ?? null;
    }

    async #getPlanLive(plan, nativeTabId) {
        if (plan.liveChanges.has(nativeTabId)) return plan.liveChanges.get(nativeTabId);
        if (this.#liveRecordsByNative.has(nativeTabId)) return this.#liveRecordsByNative.get(nativeTabId);
        const link = await this.#store.read('liveLinks', nativeTabId);
        if (link) this.#setLiveRecordInMemory(clone(link));
        return link ?? null;
    }

    async #resolveContainer(plan, containerId) {
        assertNonEmptyString(containerId, 'containerId');
        if (this.#sessions.has(containerId) || plan.sessionChanges.has(containerId)) {
            const session = await this.#getPlanSession(plan, containerId);
            if (!session) throw new Error(`Session container not found: ${containerId}`);
            return { containerId, sessionId: containerId, isRoot: true, group: null, session };
        }
        const node = await this.#getPlanNode(plan, containerId);
        if (!node || node.kind !== 'group') throw new Error(`Target container is not a session or group: ${containerId}`);
        const session = await this.#getPlanSession(plan, node.sessionId);
        if (!session) throw new Error(`Session not found for group container: ${containerId}`);
        return { containerId, sessionId: node.sessionId, isRoot: false, group: node, session };
    }

    async #validateContainerForSession(plan, sessionId, containerId) {
        const container = await this.#resolveContainer(plan, containerId);
        if (container.sessionId !== sessionId) {
            throw new Error(`Container ${containerId} does not belong to session ${sessionId}`);
        }
        return container;
    }

    /**
     * Adjusts primary-model counters without touching domain revision or outbox state.
     * directDelta applies only to the target container; tabDelta propagates through all group ancestors to the owning session.
     */
    async #adjustCounters(plan, { containerId, sessionId, directDelta = 0, tabDelta = 0 }) {
        if (directDelta === 0 && tabDelta === 0) return;
        if (containerId !== sessionId) {
            let currentId = containerId;
            const visited = new Set();
            while (currentId !== sessionId) {
                if (visited.has(currentId)) throw new Error('Group containment cycle detected while updating counters');
                visited.add(currentId);
                const group = await this.#getPlanNode(plan, currentId);
                if (!group || group.kind !== 'group') throw new Error(`Invalid group container for counters: ${currentId}`);
                const updated = clone(group);
                if (currentId === containerId && directDelta !== 0) {
                    updated.childCount = Math.max(0, (updated.childCount ?? 0) + directDelta);
                }
                if (tabDelta !== 0) {
                    updated.logicalTabCount = Math.max(0, (updated.logicalTabCount ?? 0) + tabDelta);
                }
                plan.nodeChanges.set(currentId, updated);
                currentId = group.containerId;
            }
        }
        const session = await this.#getPlanSession(plan, sessionId);
        if (!session) throw new Error(`Session not found for counters: ${sessionId}`);
        const updatedSession = clone(session);
        if (containerId === sessionId && directDelta !== 0) {
            updatedSession.rootItemCount = Math.max(0, (updatedSession.rootItemCount ?? 0) + directDelta);
        }
        if (tabDelta !== 0) {
            updatedSession.logicalTabCount = Math.max(0, (updatedSession.logicalTabCount ?? 0) + tabDelta);
        }
        // Counter maintenance is an internal invariant update; updatedAt reflects activity but revision does not change.
        updatedSession.updatedAt = this.#clock();
        plan.sessionChanges.set(sessionId, updatedSession);
    }

    #setNewOutboxUpsert(plan, node, {
        dirtyContent = false,
        dirtyPosition = false,
        dirtyGroupMeta = false,
        anchorIntent = null
    } = {}) {
        // New UUID nodes cannot already have an outbox row or shadow link, so creation avoids cold reads and stays O(1) planning.
        const record = outboxTemplate(node.logicalId, node.kind);
        record.bookmarkId = null;
        record.dirtyContent = Boolean(dirtyContent);
        record.dirtyPosition = Boolean(dirtyPosition);
        record.dirtyGroupMeta = Boolean(dirtyGroupMeta);
        if (anchorIntent) {
            record.anchorLogicalId = anchorIntent.anchorLogicalId ?? null;
            record.positionRelation = anchorIntent.positionRelation ?? null;
        }
        record.tombstone = null;
        record.revision = node.revision;
        plan.outboxChanges.set(node.logicalId, record);
        return record;
    }

    async #mergeOutboxUpsert(plan, node, {
        dirtyContent = false,
        dirtyPosition = false,
        dirtyGroupMeta = false,
        anchorIntent = null
    } = {}) {
        const logicalId = node.logicalId;
        let old = plan.outboxChanges.has(logicalId) ? plan.outboxChanges.get(logicalId) : undefined;
        if (old === undefined) {
            old = await this.#store.read('exportOutbox', logicalId);
        }
        if (!old || old.operation === 'delete') old = null;
        let bookmarkId = old?.bookmarkId ?? null;
        if (bookmarkId === null) {
            // Upsert rows must carry the existing bookmark mapping so later upsert->delete coalescing retains parent tombstone data and the exporter updates rather than creates duplicates.
            const shadowLink = await this.#readShadowLink(logicalId);
            if (shadowLink?.bookmarkId) bookmarkId = shadowLink.bookmarkId;
        }
        const record = outboxTemplate(logicalId, node.kind);
        record.bookmarkId = bookmarkId;
        record.dirtyContent = Boolean(old?.dirtyContent) || Boolean(dirtyContent);
        record.dirtyPosition = Boolean(old?.dirtyPosition) || Boolean(dirtyPosition);
        record.dirtyGroupMeta = Boolean(old?.dirtyGroupMeta) || Boolean(dirtyGroupMeta);
        if (anchorIntent) {
            record.anchorLogicalId = anchorIntent.anchorLogicalId ?? null;
            record.positionRelation = anchorIntent.positionRelation ?? null;
        } else {
            record.anchorLogicalId = old?.anchorLogicalId ?? null;
            record.positionRelation = old?.positionRelation ?? null;
        }
        record.tombstone = null;
        record.revision = node.revision;
        plan.outboxChanges.set(logicalId, record);
        return record;
    }

    async #mergeOutboxDelete(plan, node, revision) {
        const logicalId = node.logicalId;
        let old = plan.outboxChanges.has(logicalId) ? plan.outboxChanges.get(logicalId) : undefined;
        if (old === undefined) {
            old = await this.#store.read('exportOutbox', logicalId);
        }
        if (old && old.operation === 'delete') old = old; // Keep an already coalesced delete record stable if ever re-planned.
        let bookmarkId = old?.bookmarkId ?? null;
        let shadowLink = null;
        // Fetch shadowLinks whenever the bookmark mapping is unknown OR the old outbox row is a mapped upsert whose tombstone has no parent yet.
        if (bookmarkId === null || old?.tombstone?.parentBookmarkId == null) {
            shadowLink = await this.#readShadowLink(logicalId);
            if (bookmarkId === null && shadowLink?.bookmarkId) bookmarkId = shadowLink.bookmarkId;
        }
        if (bookmarkId === null) {
            if (old) plan.outboxChanges.set(logicalId, null);
            return { logicalId, bookmarkId: null };
        }
        const tombstone = {
            title: node.kind === 'tab' ? (node.title ?? '') : (node.name ?? ''),
            url: node.kind === 'tab' ? (node.url ?? null) : null,
            parentBookmarkId: old?.tombstone?.parentBookmarkId ?? shadowLink?.baseParentBookmarkId ?? null
        };
        const record = outboxTemplate(logicalId, node.kind);
        record.operation = 'delete';
        record.bookmarkId = bookmarkId;
        record.dirtyContent = Boolean(old?.dirtyContent);
        record.dirtyPosition = Boolean(old?.dirtyPosition);
        record.dirtyGroupMeta = Boolean(old?.dirtyGroupMeta);
        record.anchorLogicalId = old?.anchorLogicalId ?? null;
        record.positionRelation = old?.positionRelation ?? null;
        record.tombstone = tombstone;
        record.revision = revision;
        plan.outboxChanges.set(logicalId, record);
        return { logicalId, bookmarkId };
    }

    /** External imports only update an existing outbox row's revision/semantic intent; they never create or newly dirty a row. */
    async #mergeExternalOutboxTouch(plan, node, { anchorIntent = null } = {}) {
        const logicalId = node.logicalId;
        const old = await this.#store.read('exportOutbox', logicalId);
        if (!old) return null;
        const record = clone(old);
        record.seq = undefined;
        record.revision = node.revision;
        if (record.operation !== 'delete' && record.bookmarkId == null) {
            const shadowLink = await this.#readShadowLink(logicalId);
            if (shadowLink?.bookmarkId) record.bookmarkId = shadowLink.bookmarkId;
        }
        if (anchorIntent) {
            record.anchorLogicalId = anchorIntent.anchorLogicalId ?? null;
            record.positionRelation = anchorIntent.positionRelation ?? null;
        }
        plan.outboxChanges.set(logicalId, record);
        return record;
    }

    #buildWriteSet(plan) {
        const writes = [];
        const pushNodeChange = logicalId => {
            const value = plan.nodeChanges.get(logicalId);
            if (value === null) {
                plan.hasNodeDelete = true;
                writes.push({ store: 'nodes', key: logicalId, op: 'delete' });
            } else {
                writes.push({ store: 'nodes', key: logicalId, op: 'put', value: clone(value) });
            }
        };
        // Core node moves/counter nodes first, then session counter updates, then bulk descendant sessionId-only updates; all land in one atomic transaction.
        for (const [logicalId] of plan.nodeChanges) {
            if (!plan.bulkNodeUpdateIds.has(logicalId)) pushNodeChange(logicalId);
        }
        for (const [sessionId, value] of plan.sessionChanges) {
            if (value === null) writes.push({ store: 'sessions', key: sessionId, op: 'delete' });
            else writes.push({ store: 'sessions', key: sessionId, op: 'put', value: clone(value) });
        }
        for (const [logicalId] of plan.nodeChanges) {
            if (plan.bulkNodeUpdateIds.has(logicalId)) pushNodeChange(logicalId);
        }
        for (const [nativeTabId, value] of plan.liveChanges) {
            if (value === null) writes.push({ store: 'liveLinks', key: nativeTabId, op: 'delete' });
            else writes.push({ store: 'liveLinks', key: nativeTabId, op: 'put', value: clone(value) });
        }
        for (const change of plan.nativeGroupLinkChanges.values()) {
            if (change.value === null) writes.push({ store: 'nativeGroupLinks', key: change.key, op: 'delete' });
            else writes.push({ store: 'nativeGroupLinks', key: change.key, op: 'put', value: clone(change.value) });
        }
        let nextOutboxSeq = this.#nextOutboxSeq;
        let highestOutboxSeq = null;
        for (const [logicalId, value] of plan.outboxChanges) {
            if (value === null) {
                writes.push({ store: 'exportOutbox', key: logicalId, op: 'delete' });
                continue;
            }
            const seq = nextOutboxSeq;
            nextOutboxSeq += 1;
            highestOutboxSeq = seq;
            writes.push({
                store: 'exportOutbox',
                key: logicalId,
                op: 'put',
                value: { ...clone(value), seq }
            });
        }
        if (highestOutboxSeq !== null) {
            writes.push({
                store: 'meta',
                key: 'lastOutboxSeq',
                op: 'put',
                value: { key: 'lastOutboxSeq', value: highestOutboxSeq }
            });
        }
        return { writes, nextOutboxSeq };
    }

    #applyPlanToCaches(plan) {
        for (const [logicalId, node] of plan.nodeChanges) {
            if (node === null) {
                this.#nodeCache.delete(logicalId);
            } else {
                this.#cacheNode(node);
            }
        }
        for (const [sessionId, session] of plan.sessionChanges) {
            if (session === null) this.#sessions.delete(sessionId);
            else this.#sessions.set(sessionId, clone(session));
        }
        for (const [nativeTabId, link] of plan.liveChanges) {
            if (link === null) this.#removeLiveRecordInMemory(nativeTabId);
            else this.#setLiveRecordInMemory(clone(link));
        }
        for (const containerId of plan.summaryInvalidations) this.#containerSummaries.delete(containerId);
        for (const [containerId, maxLabel] of plan.summaryUpdates) {
            this.#summarySet(containerId, { maxLabel });
        }
    }

    /**
     * Projects one committed plan into a complete, deduplicated event batch.
     * Explicit node events win first; remaining committed nodeChanges (notably ancestor group counter
     * updates from #adjustCounters) become node-upsert events so unhydrated/collapsed sidebars stay exact.
     * The same batch sequence and a final actionComplete marker let SessionEventBridge coalesce the action
     * into one sidebar delta without changing the public per-event listener contract.
     */
    #emitPlanEvents(plan, { actionSeq = null } = {}) {
        const outboxChanged = plan.outboxChanges.size > 0;
        const prepared = [];
        const emit = (event, durabilityState = 'committed') => prepared.push({ event, durabilityState });
        const emittedNodeIds = new Set();
        const deletedNodeIds = new Set();
        for (const spec of plan.nodeEventSpecs) {
            if (spec.type === 'node-delete') deletedNodeIds.add(spec.logicalId);
        }
        for (const logicalId of plan.nodeChanges.keys()) {
            if (plan.nodeChanges.get(logicalId) === null) deletedNodeIds.add(logicalId);
        }
        for (const spec of plan.nodeEventSpecs) {
            const finalNode = plan.nodeChanges.has(spec.logicalId) ? plan.nodeChanges.get(spec.logicalId) : null;
            if (spec.type === 'node-delete') {
                // A node deleted in this plan is never eligible for a same-commit upsert and its delete is emitted once.
                if (emittedNodeIds.has(spec.logicalId)) continue;
                const { deletedNode, ...deleteExtra } = spec.extra;
                const oldNode = deletedNode ?? null;
                emit({
                    type: 'node-delete',
                    logicalId: spec.logicalId,
                    sessionId: deleteExtra.sessionId ?? oldNode?.sessionId ?? null,
                    revision: deleteExtra.revision,
                    nodeKind: deleteExtra.nodeKind ?? oldNode?.kind ?? null,
                    ...(oldNode ? { node: clone(oldNode) } : {}),
                    ...deleteExtra
                });
                emittedNodeIds.add(spec.logicalId);
                continue;
            }
            if (!finalNode || deletedNodeIds.has(spec.logicalId) || emittedNodeIds.has(spec.logicalId)) continue;
            const { deletedNode: _deletedNode, ...extra } = spec.extra;
            emit({
                type: spec.type,
                logicalId: spec.logicalId,
                sessionId: finalNode.sessionId,
                revision: finalNode.revision,
                node: clone(finalNode),
                ...extra
            });
            emittedNodeIds.add(spec.logicalId);
        }
        for (const logicalId of plan.relabeledExistingIds) {
            if (emittedNodeIds.has(logicalId) || deletedNodeIds.has(logicalId)) continue;
            const finalNode = plan.nodeChanges.get(logicalId);
            if (!finalNode) continue;
            emit({
                type: 'node-upsert',
                logicalId,
                sessionId: finalNode.sessionId,
                revision: finalNode.revision,
                node: clone(finalNode),
                relabelOnly: true
            });
            emittedNodeIds.add(logicalId);
        }
        // Complete projection: any remaining live nodeChanges record was changed in this committed plan
        // (for example an ancestor group's childCount/logicalTabCount updated by #adjustCounters, whose
        // revision intentionally does not change) and must reach the sidebar as a node upsert exactly once.
        for (const [logicalId, finalNode] of plan.nodeChanges) {
            if (!finalNode || emittedNodeIds.has(logicalId) || deletedNodeIds.has(logicalId)) continue;
            emit({
                type: 'node-upsert',
                logicalId,
                sessionId: finalNode.sessionId,
                revision: finalNode.revision,
                node: clone(finalNode),
                counterUpdate: true
            });
            emittedNodeIds.add(logicalId);
        }
        for (const [sessionId, session] of plan.sessionChanges) {
            if (!session) {
                if (!plan.sessionDeleteRevisions.has(sessionId)) continue;
                emit({
                    type: 'session-delete',
                    sessionId,
                    revision: plan.sessionDeleteRevisions.get(sessionId)
                });
                continue;
            }
            emit({
                type: 'session-meta',
                sessionId,
                session: clone(session),
                revision: session.revision
            });
        }
        for (const logicalId of plan.liveEventLogicalIds) {
            const meta = plan.liveEventMeta.get(logicalId) ?? null;
            const node = plan.nodeChanges.get(logicalId) ?? this.#getCachedNode(logicalId);
            emit({
                type: 'live-change',
                logicalId,
                sessionId: meta?.sessionId ?? node?.sessionId ?? null,
                liveTabIds: this.#liveTabIdsFor(logicalId),
                revision: meta?.revision ?? node?.revision ?? 0
            });
        }
        for (const event of plan.directEvents) emit(event);
        this.#publishEventBatch(prepared, { outboxChanged, actionSeq });
    }

    /**
     * Publishes one committed action's prepared events as one token-bearing batch.
     * Every affected session gets exactly one monotonic sequence increment for the action; events carry
     * {workerEpoch, sessionSeq} for their own session and previousSessionSeq for cross-session moves.
     */
    #publishEventBatch(prepared, { outboxChanged = false, actionSeq = null } = {}) {
        if (prepared.length === 0) return;
        const sessionOfEvent = event => event.sessionId
            ?? event.session?.sessionId
            ?? event.node?.sessionId
            ?? null;
        const affectedSessions = new Set();
        for (const { event } of prepared) {
            const primary = sessionOfEvent(event);
            if (primary) affectedSessions.add(primary);
            if (event.previousSessionId) affectedSessions.add(event.previousSessionId);
        }
        const tokens = new Map();
        for (const sessionId of affectedSessions) {
            const sessionSeq = (this.#sessionSeq.get(sessionId) ?? 0) + 1;
            this.#sessionSeq.set(sessionId, sessionSeq);
            tokens.set(sessionId, { workerEpoch: this.#workerEpoch, sessionSeq });
        }
        const deletedSessions = new Set();
        for (let index = 0; index < prepared.length; index += 1) {
            const { event, durabilityState } = prepared[index];
            const primary = sessionOfEvent(event);
            const token = primary ? tokens.get(primary) : null;
            const previousToken = event.previousSessionId ? tokens.get(event.previousSessionId) : null;
            if (event.type === 'session-delete' && event.sessionId) deletedSessions.add(event.sessionId);
            this.#emit({
                ...event,
                outboxChanged,
                ...(actionSeq !== null ? { actionSeq } : {}),
                // The marker on the last event lets the bridge flush synchronously after the final event of this commit.
                ...(actionSeq !== null && index === prepared.length - 1 ? { actionComplete: true } : {}),
                ...(token ? { workerEpoch: token.workerEpoch, sessionSeq: token.sessionSeq } : {}),
                ...(event.previousSessionId && previousToken
                    ? { previousWorkerEpoch: previousToken.workerEpoch, previousSessionSeq: previousToken.sessionSeq }
                    : {})
            }, durabilityState);
        }
        // Keep the per-session map O(active sessions): deleted session ids cannot be refreshed again.
        for (const sessionId of deletedSessions) this.#sessionSeq.delete(sessionId);
    }

    /**
     * Atomically commits one action's complete precomputed write set to the primary stores in one strict transaction.
     * Derived caches and domain events update only after commit succeeds; a failed transaction leaves committed state, caches and outbox sequence untouched and rejects the action.
     */
    async #commitPlan(plan, { value = undefined } = {}) {
        const { writes, nextOutboxSeq } = this.#buildWriteSet(plan);
        if (writes.length === 0) return makeNoopReceipt(value);
        const seq = this.#nextActionSeq;
        await commitWriteSet(this.#store, writes);
        this.#nextActionSeq += 1;
        this.#nextOutboxSeq = nextOutboxSeq;
        this.#applyPlanToCaches(plan);
        this.#emitPlanEvents(plan, { actionSeq: seq });
        const committed = Promise.resolve();
        return {
            seq,
            value: value === undefined ? undefined : clone(value),
            durable: committed,
            materialized: committed
        };
    }

    #cacheStoreNode(record) {
        if (record) this.#cacheNode(record);
        return record ? clone(record) : null;
    }

    async getNode(logicalId) {
        assertNonEmptyString(logicalId, 'logicalId');
        const cached = this.#getCachedNode(logicalId);
        if (cached) return clone(cached);
        const record = await this.#store.read('nodes', logicalId);
        if (!record) return null;
        this.#cacheNode(record);
        return clone(record);
    }

    /**
     * Reads up to 500 nodes by primary key. Returns only non-null records in the exact input order; duplicates in input yield duplicate records at their positions, and missing IDs are omitted.
     */
    async getNodesByIds(logicalIds) {
        if (!Array.isArray(logicalIds)) throw new TypeError('logicalIds must be an array');
        if (logicalIds.length > MAX_GET_NODES_BATCH) {
            throw new RangeError(`getNodesByIds accepts at most ${MAX_GET_NODES_BATCH} ids per call`);
        }
        for (const id of logicalIds) assertNonEmptyString(id, 'logicalIds[]');
        const records = new Map();
        const missing = new Set();
        for (const id of logicalIds) {
            const cached = this.#getCachedNode(id);
            if (cached) records.set(id, cached);
            else if (!records.has(id)) missing.add(id);
        }
        if (missing.size > 0) {
            const reads = await Promise.all([...missing].map(async id => [id, await this.#store.read('nodes', id)]));
            for (const [id, record] of reads) {
                if (record) {
                    this.#cacheNode(record);
                    records.set(id, record);
                }
            }
        }
        const result = [];
        for (const id of logicalIds) {
            const record = records.get(id);
            if (record) result.push(clone(record));
        }
        return result;
    }

    async listSessions() {
        return [...this.#sessions.values()]
            .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0)
                || String(left.sessionId).localeCompare(String(right.sessionId)))
            .map(session => ({
                sessionId: session.sessionId,
                name: session.name,
                lastActiveLogicalId: session.lastActiveLogicalId ?? null,
                logicalTabCount: session.logicalTabCount ?? 0
            }));
    }

    async getSession(sessionId) {
        assertNonEmptyString(sessionId, 'sessionId');
        if (this.#sessions.has(sessionId)) return clone(this.#sessions.get(sessionId));
        const session = await this.#store.read('sessions', sessionId);
        if (!session) return null;
        this.#sessions.set(sessionId, clone(session));
        return clone(session);
    }

    async getLiveLinksForWindow(windowId) {
        assertSafeInteger(windowId, 'windowId');
        return [...this.#liveRecordsByNative.values()]
            .filter(link => link.windowId === windowId)
            .sort((left, right) => left.nativeTabId - right.nativeTabId)
            .map(clone);
    }

    async getLiveLinksForLogical(logicalId) {
        assertNonEmptyString(logicalId, 'logicalId');
        const nativeIds = this.#liveLogicalToNatives.get(logicalId);
        if (!nativeIds) return [];
        return [...nativeIds]
            .sort((left, right) => left - right)
            .map(nativeTabId => this.#liveRecordsByNative.get(nativeTabId))
            .filter(Boolean)
            .map(clone);
    }

    async getLiveLogicalIdsForSession(sessionId) {
        assertNonEmptyString(sessionId, 'sessionId');
        const ids = new Set();
        for (const link of this.#liveRecordsByNative.values()) {
            if (link.sessionId === sessionId) ids.add(link.logicalId);
        }
        return ids;
    }

    /** Reads native group links for one window in ascending nativeGroupId order after materializing any accepted pending write sets. */
    async getNativeGroupLinks(windowId) {
        assertSafeInteger(windowId, 'windowId');
        const rows = await this.#store.readAll('nativeGroupLinks');
        return (Array.isArray(rows) ? rows : [])
            .filter(link => link?.windowId === windowId)
            .sort((left, right) => left.nativeGroupId - right.nativeGroupId)
            .map(clone);
    }

    /** Upserts one native group link directly in one atomic IndexedDB transaction on nativeGroupLinks. */
    async upsertNativeGroupLink(link) {
        if (!isRecordObject(link)) throw new TypeError('link must be an object');
        const windowId = assertSafeInteger(link.windowId, 'link.windowId');
        const nativeGroupId = assertSafeInteger(link.nativeGroupId, 'link.nativeGroupId');
        const sessionId = assertNonEmptyString(link.sessionId, 'link.sessionId');
        const logicalGroupId = assertNonEmptyString(link.logicalGroupId, 'link.logicalGroupId');
        const updatedAt = Number.isFinite(link.updatedAt) ? link.updatedAt : this.#clock();
        const record = { windowId, nativeGroupId, sessionId, logicalGroupId, updatedAt };
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            plan.nativeGroupLinkChanges.set(`${windowId}:${nativeGroupId}`, {
                key: [windowId, nativeGroupId],
                value: record
            });
            return this.#commitPlan(plan, { value: record });
        });
    }

    /** Deletes one native group link directly in one atomic transaction; no-op when the committed key is absent. */
    async deleteNativeGroupLink(windowId, nativeGroupId) {
        assertSafeInteger(windowId, 'windowId');
        assertSafeInteger(nativeGroupId, 'nativeGroupId');
        return this.#withMutationLock(async () => {
            const existing = await this.#store.read('nativeGroupLinks', [windowId, nativeGroupId]);
            if (!existing) return makeNoopReceipt(undefined);
            const plan = this.#newPlan();
            plan.nativeGroupLinkChanges.set(`${windowId}:${nativeGroupId}`, {
                key: [windowId, nativeGroupId],
                value: null
            });
            return this.#commitPlan(plan);
        });
    }

    async getContainerPage(containerId, { afterLabel = null, beforeLabel = null, limit = 100 } = {}) {
        assertNonEmptyString(containerId, 'containerId');
        const page = await this.#store.queryContainerPage(containerId, { afterLabel, beforeLabel, limit });
        for (const item of page.items) this.#cacheNode(item);
        return { ...page, items: page.items.map(clone) };
    }

    async #queryAdjacent(containerId, label, direction, excludeLogicalIds) {
        if (direction !== 'next' && direction !== 'prev') {
            throw new TypeError('direction must be "next" or "prev"');
        }
        assertSafeInteger(label, 'label', { allowNegative: false });
        const excluded = excludeLogicalIds instanceof Set ? excludeLogicalIds : new Set(excludeLogicalIds ?? []);
        const limit = Math.max(1, excluded.size + 1);
        let cursor = label;
        while (true) {
            if (direction === 'next') {
                if (cursor >= MAX_LABEL) return null;
                const page = await this.#store.queryContainerPage(containerId, { afterLabel: cursor, limit });
                if (page.items.length === 0) return null;
                for (const item of page.items) {
                    if (!excluded.has(item.logicalId)) return item;
                }
                const lastLabel = page.items[page.items.length - 1].label;
                if (!page.hasMoreAfter || lastLabel <= cursor) return null;
                cursor = lastLabel;
            } else {
                if (cursor <= 0) return null;
                const page = await this.#store.queryContainerPage(containerId, { beforeLabel: cursor, limit });
                if (page.items.length === 0) return null;
                for (let index = page.items.length - 1; index >= 0; index -= 1) {
                    const item = page.items[index];
                    if (!excluded.has(item.logicalId)) return item;
                }
                const firstLabel = page.items[0].label;
                if (!page.hasMoreBefore || firstLabel >= cursor) return null;
                cursor = firstLabel;
            }
        }
    }

    async getAdjacentInContainer(containerId, label, direction, excludeLogicalIds = new Set()) {
        assertNonEmptyString(containerId, 'containerId');
        const found = await this.#queryAdjacent(containerId, label, direction, excludeLogicalIds);
        if (found) this.#cacheNode(found);
        return found ? clone(found) : null;
    }

    async getFirstContainerItem(containerId) {
        assertNonEmptyString(containerId, 'containerId');
        const page = await this.#store.queryContainerPage(containerId, { limit: 1 });
        const first = page.items[0];
        if (!first) return null;
        this.#cacheNode(first);
        return clone(first);
    }

    async #getLastInContainer(containerId, excludeLogicalIds = new Set()) {
        const excluded = excludeLogicalIds instanceof Set ? excludeLogicalIds : new Set(excludeLogicalIds ?? []);
        // Labels can legally equal MAX_LABEL from labelAfterLast; probe that single possible key separately before reverse paging.
        if (MAX_LABEL > 0) {
            const top = await this.#store.queryContainerPage(containerId, { afterLabel: MAX_LABEL - 1, limit: 1 });
            const topItem = top.items[0];
            if (topItem && !excluded.has(topItem.logicalId)) return topItem;
        }
        let beforeLabel = MAX_LABEL;
        const limit = Math.max(1, excluded.size + 1);
        while (beforeLabel > 0) {
            const page = await this.#store.queryContainerPage(containerId, { beforeLabel, limit });
            if (page.items.length === 0) return null;
            for (let index = page.items.length - 1; index >= 0; index -= 1) {
                const item = page.items[index];
                if (!excluded.has(item.logicalId)) return item;
            }
            const firstLabel = page.items[0].label;
            if (!page.hasMoreBefore || firstLabel >= beforeLabel) return null;
            beforeLabel = firstLabel;
        }
        return null;
    }

    async #fetchNearestLeft(containerId, leftNode, count, excludeIds) {
        const result = [];
        if (!leftNode || count <= 0) return result;
        result.push(leftNode);
        let cursor = leftNode.label;
        while (result.length < count && cursor > 0) {
            const need = count - result.length;
            const limit = Math.min(1000, need + excludeIds.size);
            const page = await this.#store.queryContainerPage(containerId, { beforeLabel: cursor, limit });
            if (page.items.length === 0) break;
            for (let index = page.items.length - 1; index >= 0 && result.length < count; index -= 1) {
                const item = page.items[index];
                if (!excludeIds.has(item.logicalId)) result.push(item);
            }
            const firstLabel = page.items[0].label;
            if (!page.hasMoreBefore || firstLabel >= cursor) break;
            cursor = firstLabel;
        }
        return result;
    }

    async #fetchNearestRight(containerId, rightNode, count, excludeIds) {
        const result = [];
        if (!rightNode || count <= 0) return result;
        result.push(rightNode);
        let cursor = rightNode.label;
        while (result.length < count && cursor < MAX_LABEL) {
            const need = count - result.length;
            const limit = Math.min(1000, need + excludeIds.size);
            const page = await this.#store.queryContainerPage(containerId, { afterLabel: cursor, limit });
            if (page.items.length === 0) break;
            for (const item of page.items) {
                if (result.length >= count) break;
                if (!excludeIds.has(item.logicalId)) result.push(item);
            }
            const lastLabel = page.items[page.items.length - 1].label;
            if (!page.hasMoreAfter || lastLabel <= cursor) break;
            cursor = lastLabel;
        }
        return result;
    }

    async #applyRelabelAssignments(plan, assignments, movingSet) {
        for (const [logicalId, label] of assignments) {
            if (movingSet.has(logicalId)) continue;
            const current = await this.#getPlanNode(plan, logicalId);
            if (!current) continue;
            if (current.label === label) continue;
            const updated = clone(current);
            updated.label = label;
            plan.nodeChanges.set(logicalId, updated);
            plan.changesExistingLabels = true;
            plan.summaryInvalidations.add(updated.containerId);
            plan.relabeledExistingIds.add(logicalId);
        }
    }

    /**
     * Plans labels for one contiguous block at a target position. Normally midpoint/spaced math suffices; when the local interval is exhausted, up to RELABEL_BLOCK surrounding records are relabeled together and expanded by doubling only if the boundaries still cannot fit.
     * Relabeled existing nodes keep their domain revision and never receive outbox writes.
     */
    async #planBlockPlacement(plan, {
        containerId,
        leftNode,
        rightNode,
        movingIdsOrdered,
        excludeIds,
        endOfContainer
    }) {
        const movingCount = movingIdsOrdered.length;
        if (movingCount === 0) return { assignments: new Map(), relabeledIds: new Set() };
        // Record label-write dependencies before assigning slots: multiple movers can reuse each other's vacated labels, and any existing-node relabel is flagged by #applyRelabelAssignments.
        plan.hasNodeLabelAssignment = true;
        if (movingCount > 1) plan.hasMultipleMoverAssignments = true;
        if (endOfContainer) {
            if (!leftNode) {
                const labels = new Map();
                for (let index = 0; index < movingCount; index += 1) {
                    labels.set(movingIdsOrdered[index], initialLabel(index));
                }
                return { assignments: labels, relabeledIds: new Set() };
            }
            const labels = new Map();
            let fits = true;
            for (let index = 0; index < movingCount; index += 1) {
                const next = leftNode.label + (index + 1) * LABEL_GAP;
                if (!Number.isSafeInteger(next) || next > MAX_LABEL) {
                    fits = false;
                    break;
                }
                labels.set(movingIdsOrdered[index], next);
            }
            if (fits) return { assignments: labels, relabeledIds: new Set() };
        } else {
            const lower = leftNode?.label ?? 0;
            const upper = rightNode?.label ?? MAX_LABEL;
            const step = Math.floor((upper - lower) / (movingCount + 1));
            if (upper > lower && step >= 1) {
                const labels = new Map();
                let fits = true;
                for (let index = 0; index < movingCount; index += 1) {
                    const label = lower + (index + 1) * step;
                    if (!Number.isSafeInteger(label) || label <= lower || label >= upper || label <= 0) {
                        fits = false;
                        break;
                    }
                    labels.set(movingIdsOrdered[index], label);
                }
                if (fits) return { assignments: labels, relabeledIds: new Set() };
            }
        }

        const existingBudget = Math.max(0, RELABEL_BLOCK - movingCount);
        let takeLeft = Math.ceil(existingBudget / 2);
        let takeRight = Math.floor(existingBudget / 2);
        while (true) {
            const leftList = await this.#fetchNearestLeft(containerId, leftNode, takeLeft + 1, excludeIds);
            const rightList = await this.#fetchNearestRight(containerId, rightNode, takeRight + 1, excludeIds);
            const leftSelectedCount = Math.min(takeLeft, leftList.length);
            const rightSelectedCount = Math.min(takeRight, rightList.length);
            const leftBlock = leftList.slice(0, leftSelectedCount).reverse();
            const rightBlock = rightList.slice(0, rightSelectedCount);
            const lower = leftList.length > leftSelectedCount ? leftList[leftSelectedCount].label : 0;
            const upper = rightList.length > rightSelectedCount ? rightList[rightSelectedCount].label : MAX_LABEL;
            const blockIds = [
                ...leftBlock.map(node => node.logicalId),
                ...movingIdsOrdered,
                ...rightBlock.map(node => node.logicalId)
            ];
            const step = Math.floor((upper - lower) / (blockIds.length + 1));
            if (step >= 1) {
                const assignments = computeRelabelAssignments(blockIds, lower, upper);
                return {
                    assignments,
                    relabeledIds: new Set([...leftBlock, ...rightBlock].map(node => node.logicalId))
                };
            }
            const exhaustedLeft = leftList.length <= leftSelectedCount;
            const exhaustedRight = rightList.length <= rightSelectedCount;
            if (exhaustedLeft && exhaustedRight) {
                // Whole-container relabel: derive a fresh spacing from MAX_LABEL so every final label is positive and unique.
                const fullStep = Math.floor(MAX_LABEL / (blockIds.length + 1));
                if (fullStep < 1) throw new RangeError('Container has too many items to relabel safely');
                const assignments = new Map();
                blockIds.forEach((logicalId, index) => assignments.set(logicalId, (index + 1) * fullStep));
                return {
                    assignments,
                    relabeledIds: new Set([...leftBlock, ...rightBlock].map(node => node.logicalId))
                };
            }
            if (!exhaustedLeft) takeLeft = Math.max(1, takeLeft * 2, takeLeft + 1);
            if (!exhaustedRight) takeRight = Math.max(1, takeRight * 2, takeRight + 1);
        }
    }

    async #resolveAnchorForPlacement(plan, containerId, position, movingSet) {
        if (position.anchorLogicalId && movingSet.has(position.anchorLogicalId)) {
            throw new Error('anchorLogicalId must not be part of the moving set');
        }
        const anchor = await this.#getPlanNode(plan, position.anchorLogicalId);
        if (!anchor) throw new Error(`Anchor node not found: ${position.anchorLogicalId}`);
        if (anchor.containerId !== containerId) {
            throw new Error(`Anchor node ${position.anchorLogicalId} is not in container ${containerId}`);
        }
        return anchor;
    }

    async #planCreatePlacement(plan, { containerId, movingIdsOrdered, anchorLogicalId, relation, wasEmpty }) {
        if (!anchorLogicalId) {
            const summary = this.#summaryGet(containerId);
            if (summary) {
                const next = summary.maxLabel === null ? LABEL_GAP : labelAfterLast(summary.maxLabel);
                if (next !== null) {
                    plan.summaryUpdates.set(containerId, next);
                    return { assignments: new Map([[movingIdsOrdered[0], next]]), endOfContainer: true };
                }
            } else if (wasEmpty) {
                plan.summaryUpdates.set(containerId, LABEL_GAP);
                return { assignments: new Map([[movingIdsOrdered[0], LABEL_GAP]]), endOfContainer: true };
            }
            const last = await this.#getLastInContainer(containerId, new Set());
            const next = last ? labelAfterLast(last.label) : LABEL_GAP;
            if (next !== null) {
                plan.summaryUpdates.set(containerId, next);
                return { assignments: new Map([[movingIdsOrdered[0], next]]), endOfContainer: true };
            }
            const movingSet = new Set(movingIdsOrdered);
            const placement = await this.#planBlockPlacement(plan, {
                containerId,
                leftNode: last,
                rightNode: null,
                movingIdsOrdered,
                excludeIds: movingSet,
                endOfContainer: true
            });
            await this.#applyRelabelAssignments(plan, placement.assignments, movingSet);
            plan.summaryInvalidations.add(containerId);
            return { assignments: placement.assignments, endOfContainer: true };
        }
        const anchor = await this.#resolveAnchorForPlacement(plan, containerId, { anchorLogicalId }, new Set(movingIdsOrdered));
        let leftNode;
        let rightNode;
        if (relation === 'after') {
            leftNode = anchor;
            rightNode = await this.#queryAdjacent(containerId, anchor.label, 'next', new Set(movingIdsOrdered));
        } else {
            rightNode = anchor;
            leftNode = await this.#queryAdjacent(containerId, anchor.label, 'prev', new Set(movingIdsOrdered));
        }
        const movingSet = new Set(movingIdsOrdered);
        const placement = await this.#planBlockPlacement(plan, {
            containerId,
            leftNode,
            rightNode,
            movingIdsOrdered,
            excludeIds: movingSet,
            endOfContainer: false
        });
        await this.#applyRelabelAssignments(plan, placement.assignments, movingSet);
        plan.summaryInvalidations.add(containerId);
        return { assignments: placement.assignments, endOfContainer: false };
    }

    async #getContainerItemsForPlanning(plan, containerId) {
        const byId = new Map();
        let afterLabel = null;
        while (true) {
            const page = await this.#store.queryContainerPage(containerId, { afterLabel, limit: 200 });
            if (page.items.length === 0) break;
            for (const record of page.items) {
                let current = plan.nodeChanges.has(record.logicalId) ? plan.nodeChanges.get(record.logicalId) : record;
                if (!current || current.containerId !== containerId) continue;
                byId.set(record.logicalId, current);
            }
            const last = page.items[page.items.length - 1];
            if (!page.hasMoreAfter) break;
            afterLabel = last.label;
        }
        for (const [logicalId, value] of plan.nodeChanges) {
            if (!value || value.containerId !== containerId || byId.has(logicalId)) continue;
            byId.set(logicalId, value);
        }
        return [...byId.values()].sort(compareContainerItems);
    }

    async #collectSubtreeNodes(plan, rootGroupId) {
        const descendants = [];
        const queue = [rootGroupId];
        const visited = new Set([rootGroupId]);
        // Index-based BFS consumes the queue in O(G) without Array.shift()'s per-node tail copy.
        for (let head = 0; head < queue.length; head += 1) {
            const containerId = queue[head];
            const children = await this.#getContainerItemsForPlanning(plan, containerId);
            for (const child of children) {
                if (visited.has(child.logicalId)) continue;
                visited.add(child.logicalId);
                descendants.push(child);
                if (child.kind === 'group') queue.push(child.logicalId);
            }
        }
        return descendants;
    }

    #updateLiveLinksSessionForLogical(plan, logicalId, newSessionId) {
        const nativeIds = this.#liveLogicalToNatives.get(logicalId);
        if (!nativeIds || nativeIds.size === 0) return;
        const plannedNode = plan.nodeChanges.get(logicalId) ?? null;
        for (const nativeTabId of nativeIds) {
            const current = plan.liveChanges.has(nativeTabId)
                ? plan.liveChanges.get(nativeTabId)
                : this.#liveRecordsByNative.get(nativeTabId);
            if (!current || current.sessionId === newSessionId) continue;
            const updated = clone(current);
            updated.sessionId = newSessionId;
            updated.updatedAt = this.#clock();
            plan.liveChanges.set(nativeTabId, updated);
            this.#recordLiveEvent(plan, logicalId, {
                sessionId: plannedNode?.sessionId ?? newSessionId,
                revision: plannedNode?.revision ?? 0
            });
        }
    }

    async #removeLiveLinksForLogical(plan, logicalId) {
        // Committed links are indexed by logicalId in #liveLogicalToNatives (updated in lockstep by the live record
        // cache helpers), so only plan.liveChanges needs a small overlay for links attached earlier in this same plan.
        const nativeIds = new Set(this.#liveLogicalToNatives.get(logicalId) ?? []);
        for (const [nativeTabId, link] of plan.liveChanges) {
            if (link?.logicalId === logicalId) nativeIds.add(nativeTabId);
        }
        if (nativeIds.size === 0) return;
        let changed = false;
        for (const nativeTabId of nativeIds) {
            const current = plan.liveChanges.has(nativeTabId)
                ? plan.liveChanges.get(nativeTabId)
                : this.#liveRecordsByNative.get(nativeTabId);
            if (!current || current.logicalId !== logicalId) continue;
            plan.liveChanges.set(nativeTabId, null);
            changed = true;
        }
        if (changed) await this.#planLiveEventFor(plan, logicalId);
    }

    async #relocateNode(plan, oldNode, {
        targetContainerId,
        targetSessionId,
        label,
        incrementRevision = true,
        outboxMode = 'normal',
        dirtyPosition = false,
        anchorIntent = null,
        eventType = null,
        eventExtra = {},
        updateDescendantSessions = true,
        skipDescendantIds = null
    }) {
        const updated = clone(oldNode);
        updated.containerId = targetContainerId;
        updated.sessionId = targetSessionId;
        updated.label = label;
        if (incrementRevision) updated.revision = oldNode.revision + 1;
        plan.nodeChanges.set(oldNode.logicalId, updated);
        const tabDelta = oldNode.kind === 'tab' ? 1 : (oldNode.logicalTabCount ?? 0);
        if (oldNode.containerId !== targetContainerId) {
            await this.#adjustCounters(plan, {
                containerId: oldNode.containerId,
                sessionId: oldNode.sessionId,
                directDelta: -1,
                tabDelta: -tabDelta
            });
            await this.#adjustCounters(plan, {
                containerId: targetContainerId,
                sessionId: targetSessionId,
                directDelta: 1,
                tabDelta
            });
        }
        if (outboxMode === 'normal') {
            await this.#mergeOutboxUpsert(plan, updated, { dirtyPosition, anchorIntent });
        } else if (outboxMode === 'external') {
            await this.#mergeExternalOutboxTouch(plan, updated, { anchorIntent });
        }
        const sessionChanged = oldNode.sessionId !== targetSessionId;
        if (sessionChanged) {
            this.#updateLiveLinksSessionForLogical(plan, oldNode.logicalId, targetSessionId);
            if (oldNode.kind === 'group' && updateDescendantSessions) {
                const descendants = await this.#collectSubtreeNodes(plan, oldNode.logicalId);
                for (const descendant of descendants) {
                    if (skipDescendantIds?.has(descendant.logicalId)) continue;
                    const current = await this.#getPlanNode(plan, descendant.logicalId);
                    if (!current || current.sessionId === targetSessionId) continue;
                    const descendantUpdated = clone(current);
                    descendantUpdated.sessionId = targetSessionId;
                    plan.nodeChanges.set(descendant.logicalId, descendantUpdated);
                    // Descendants are emitted after the moved root/counters/session writes when chunking so large cross-session moves stay bounded and ordered.
                    plan.bulkNodeUpdateIds.add(descendant.logicalId);
                    this.#updateLiveLinksSessionForLogical(plan, descendant.logicalId, targetSessionId);
                    this.#planNodeEvent(plan, 'node-upsert', descendant.logicalId, { internalUpdate: true });
                }
            }
        }
        if (eventType) {
            this.#planNodeEvent(plan, eventType, oldNode.logicalId, {
                previousContainerId: oldNode.containerId,
                previousSessionId: oldNode.sessionId,
                anchorLogicalId: anchorIntent?.anchorLogicalId ?? null,
                relation: anchorIntent?.positionRelation ?? null,
                ...eventExtra
            });
        }
        return updated;
    }

    async #deleteSingleNode(plan, originalNode) {
        const current = await this.#getPlanNode(plan, originalNode.logicalId);
        if (!current) return null;
        const tabDelta = current.kind === 'tab' ? 1 : (current.logicalTabCount ?? 0);
        await this.#adjustCounters(plan, {
            containerId: current.containerId,
            sessionId: current.sessionId,
            directDelta: -1,
            tabDelta: -tabDelta
        });
        const newRevision = current.revision + 1;
        const mapping = await this.#mergeOutboxDelete(plan, current, newRevision);
        await this.#removeLiveLinksForLogical(plan, current.logicalId);
        plan.nodeChanges.set(current.logicalId, null);
        plan.summaryInvalidations.add(current.containerId);
        this.#planNodeEvent(plan, 'node-delete', current.logicalId, {
            sessionId: current.sessionId,
            revision: newRevision,
            nodeKind: current.kind,
            deletedNode: clone(current)
        });
        // Product rule: deleting the last child tab of a supported flat (session-root-owned) group
        // auto-deletes the now-empty group in the same plan/transaction. Move-out and explicit group
        // deletion do not trigger this rule; saved-only siblings keep childCount > 0 and preserve the group.
        if (current.kind === 'tab' && current.containerId !== current.sessionId) {
            const parentGroup = await this.#getPlanNode(plan, current.containerId);
            if (parentGroup && parentGroup.kind === 'group'
                && parentGroup.containerId === parentGroup.sessionId
                && Number.isSafeInteger(parentGroup.childCount) && parentGroup.childCount <= 0) {
                // Defensive emptiness check before auto-delete: persisted group counters can drift after
                // concurrent native group events, so never orphan actual children based on childCount alone.
                // On a healthy final-tab deletion this costs one bounded empty-container page read; on stale
                // counters it keeps the group until its real last child is deleted.
                const remainingChildren = await this.#getContainerItemsForPlanning(plan, current.containerId);
                if (remainingChildren.length === 0) await this.#deleteSingleNode(plan, parentGroup);
            }
        }
        return mapping;
    }

    async createSession({ name } = {}) {
        assertString(name, 'name');
        return this.#withMutationLock(async () => {
            const sessionId = await this.#generateUniqueId('session');
            const now = this.#clock();
            const session = {
                sessionId,
                name,
                createdAt: now,
                updatedAt: now,
                lastActiveLogicalId: null,
                lastBoundWindowId: null,
                logicalTabCount: 0,
                rootItemCount: 0,
                revision: 1
            };
            const plan = this.#newPlan();
            plan.sessionChanges.set(sessionId, session);
            return this.#commitPlan(plan, { value: session });
        });
    }

    async updateSessionMeta(sessionId, patch) {
        assertNonEmptyString(sessionId, 'sessionId');
        if (!isRecordObject(patch)) throw new TypeError('patch must be an object');
        const allowed = new Set(['name', 'lastBoundWindowId', 'lastActiveLogicalId']);
        for (const key of Object.keys(patch)) {
            if (!allowed.has(key)) throw new TypeError(`Unsupported session metadata field: ${key}`);
        }
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const current = await this.#getPlanSession(plan, sessionId);
            if (!current) throw new Error(`Session not found: ${sessionId}`);
            const updated = clone(current);
            let changed = false;
            if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
                assertString(patch.name, 'patch.name');
                if (patch.name !== updated.name) {
                    updated.name = patch.name;
                    changed = true;
                }
            }
            if (Object.prototype.hasOwnProperty.call(patch, 'lastBoundWindowId')) {
                const value = patch.lastBoundWindowId;
                if (value !== null) assertSafeInteger(value, 'patch.lastBoundWindowId');
                if (value !== updated.lastBoundWindowId) {
                    updated.lastBoundWindowId = value;
                    changed = true;
                }
            }
            if (Object.prototype.hasOwnProperty.call(patch, 'lastActiveLogicalId')) {
                const value = patch.lastActiveLogicalId;
                if (value !== null) {
                    assertNonEmptyString(value, 'patch.lastActiveLogicalId');
                    const target = await this.#getPlanNode(plan, value);
                    if (!target || target.sessionId !== sessionId) {
                        throw new Error(`Active logical node ${value} does not belong to session ${sessionId}`);
                    }
                }
                if (value !== updated.lastActiveLogicalId) {
                    updated.lastActiveLogicalId = value;
                    changed = true;
                }
            }
            if (!changed) return makeNoopReceipt(current);
            updated.updatedAt = this.#clock();
            updated.revision = current.revision + 1;
            plan.sessionChanges.set(sessionId, updated);
            return this.#commitPlan(plan, { value: updated });
        });
    }

    async #createNode(kind, {
        sessionId,
        containerId,
        url,
        title,
        name,
        color,
        anchorLogicalId = null,
        relation = 'after',
        liveLink = null,
        nativeGroupLink = null
    }) {
        assertNonEmptyString(sessionId, 'sessionId');
        assertNonEmptyString(containerId, 'containerId');
        if (anchorLogicalId !== null && anchorLogicalId !== undefined) assertNonEmptyString(anchorLogicalId, 'anchorLogicalId');
        const effectiveRelation = anchorLogicalId ? assertRelation(relation) : null;
        if (liveLink !== null && kind !== 'tab') throw new TypeError('liveLink is only supported when creating a tab node');
        if (nativeGroupLink !== null && kind !== 'group') throw new TypeError('nativeGroupLink is only supported when creating a group node');
        const normalizedLiveLink = liveLink === null ? null : this.#normalizeNativeSnapshot(liveLink);
        let normalizedGroupLink = null;
        if (nativeGroupLink !== null) {
            if (!isRecordObject(nativeGroupLink)) throw new TypeError('nativeGroupLink must be an object');
            const windowId = assertSafeInteger(nativeGroupLink.windowId, 'nativeGroupLink.windowId');
            const nativeGroupId = assertSafeInteger(nativeGroupLink.nativeGroupId, 'nativeGroupLink.nativeGroupId');
            normalizedGroupLink = { windowId, nativeGroupId };
        }
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const session = await this.#getPlanSession(plan, sessionId);
            if (!session) throw new Error(`Session not found: ${sessionId}`);
            const container = await this.#validateContainerForSession(plan, sessionId, containerId);
            const wasEmpty = container.isRoot
                ? (session.rootItemCount ?? 0) === 0
                : (container.group.childCount ?? 0) === 0;
            const logicalId = await this.#generateUniqueId('node', plan);
            const placement = await this.#planCreatePlacement(plan, {
                containerId,
                movingIdsOrdered: [logicalId],
                anchorLogicalId: anchorLogicalId ?? null,
                relation: effectiveRelation,
                wasEmpty
            });
            const label = placement.assignments.get(logicalId);
            const now = this.#clock();
            const node = kind === 'tab'
                ? {
                    logicalId,
                    sessionId,
                    kind: 'tab',
                    containerId,
                    label,
                    revision: 1,
                    url,
                    title,
                    createdAt: now,
                    updatedAt: now
                }
                : {
                    logicalId,
                    sessionId,
                    kind: 'group',
                    containerId,
                    label,
                    revision: 1,
                    name,
                    color,
                    childCount: 0,
                    logicalTabCount: 0
                };
            plan.nodeChanges.set(logicalId, node);
            await this.#adjustCounters(plan, {
                containerId,
                sessionId,
                directDelta: 1,
                tabDelta: kind === 'tab' ? 1 : 0
            });
            const anchorIntent = anchorLogicalId
                ? { anchorLogicalId, positionRelation: effectiveRelation }
                : { anchorLogicalId: null, positionRelation: null };
            this.#setNewOutboxUpsert(plan, node, {
                dirtyContent: kind === 'tab',
                dirtyPosition: true,
                dirtyGroupMeta: kind === 'group',
                anchorIntent
            });
            if (anchorLogicalId) plan.summaryInvalidations.add(containerId);
            if (normalizedLiveLink) {
                const existingLive = await this.#getPlanLive(plan, normalizedLiveLink.nativeTabId);
                if (existingLive && existingLive.logicalId !== logicalId) {
                    throw new Error(`Native tab ${normalizedLiveLink.nativeTabId} is already linked to logical ${existingLive.logicalId}`);
                }
                const link = this.#createLiveLinkRecord(normalizedLiveLink, logicalId, node, now);
                plan.liveChanges.set(link.nativeTabId, link);
                this.#recordLiveEvent(plan, logicalId, { sessionId: node.sessionId, revision: node.revision });
            }
            if (normalizedGroupLink) {
                const updatedAt = now;
                plan.nativeGroupLinkChanges.set(`${normalizedGroupLink.windowId}:${normalizedGroupLink.nativeGroupId}`, {
                    key: [normalizedGroupLink.windowId, normalizedGroupLink.nativeGroupId],
                    value: {
                        windowId: normalizedGroupLink.windowId,
                        nativeGroupId: normalizedGroupLink.nativeGroupId,
                        sessionId,
                        logicalGroupId: logicalId,
                        updatedAt
                    }
                });
            }
            this.#planNodeEvent(plan, 'node-upsert', logicalId);
            return this.#commitPlan(plan, { value: node });
        });
    }

    async createTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after', liveLink = null } = {}) {
        assertString(url, 'url');
        assertString(title, 'title');
        return this.#createNode('tab', { sessionId, containerId, url, title, anchorLogicalId, relation, liveLink });
    }

    async createGroup({ sessionId, containerId, name, color = 'grey', anchorLogicalId = null, relation = 'after', nativeGroupLink = null } = {}) {
        assertString(name, 'name');
        assertString(color, 'color');
        return this.#createNode('group', { sessionId, containerId, name, color, anchorLogicalId, relation, nativeGroupLink });
    }

    async #isSingleMoveNoop(plan, node, targetContainerId, targetSessionId, position, movingSet) {
        if (node.containerId !== targetContainerId || node.sessionId !== targetSessionId) return false;
        if (position.endOfContainer) {
            const next = await this.#queryAdjacent(targetContainerId, node.label, 'next', movingSet);
            return next === null;
        }
        if (position.relation === 'after') {
            const prev = await this.#queryAdjacent(targetContainerId, node.label, 'prev', movingSet);
            return prev?.logicalId === position.anchorLogicalId;
        }
        const next = await this.#queryAdjacent(targetContainerId, node.label, 'next', movingSet);
        return next?.logicalId === position.anchorLogicalId;
    }

    async moveNodes(logicalIds, targetContainerId, position) {
        if (!Array.isArray(logicalIds) || logicalIds.length === 0) {
            throw new TypeError('logicalIds must be a non-empty array');
        }
        for (const id of logicalIds) assertNonEmptyString(id, 'logicalIds[]');
        if (new Set(logicalIds).size !== logicalIds.length) throw new TypeError('logicalIds must be unique');
        assertNonEmptyString(targetContainerId, 'targetContainerId');
        const normalizedPosition = normalizePosition(position);
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const targetContainer = await this.#resolveContainer(plan, targetContainerId);
            const movingNodes = [];
            for (const logicalId of logicalIds) {
                const node = await this.#getPlanNode(plan, logicalId);
                if (!node) throw new Error(`Node not found: ${logicalId}`);
                movingNodes.push(node);
            }
            const movingSet = new Set(logicalIds);
            const movingGroupIds = new Set(movingNodes.filter(node => node.kind === 'group').map(node => node.logicalId));
            if (movingGroupIds.has(targetContainerId)) throw new Error('A group cannot be moved into itself');
            let ancestorId = targetContainer.isRoot ? null : targetContainer.group.logicalId;
            const visited = new Set();
            while (ancestorId && ancestorId !== targetContainer.sessionId) {
                if (movingGroupIds.has(ancestorId)) throw new Error('A group cannot be moved into one of its descendants');
                if (visited.has(ancestorId)) throw new Error('Group containment cycle detected');
                visited.add(ancestorId);
                const group = await this.#getPlanNode(plan, ancestorId);
                if (!group || group.kind !== 'group') break;
                ancestorId = group.containerId;
            }
            if (ancestorId && movingGroupIds.has(ancestorId)) throw new Error('A group cannot be moved into one of its descendants');
            if (!normalizedPosition.endOfContainer) {
                await this.#resolveAnchorForPlacement(plan, targetContainerId, normalizedPosition, movingSet);
            }
            // Stable transitive sort: containers keep first-seen input order; nodes within one container sort by label.
            const containerOrder = new Map();
            for (const node of movingNodes) {
                if (!containerOrder.has(node.containerId)) containerOrder.set(node.containerId, containerOrder.size);
            }
            const orderedNodes = [...movingNodes].sort((left, right) => {
                const containerDelta = containerOrder.get(left.containerId) - containerOrder.get(right.containerId);
                if (containerDelta !== 0) return containerDelta;
                return left.label - right.label;
            });
            const orderedIds = orderedNodes.map(node => node.logicalId);
            if (orderedNodes.length === 1 && await this.#isSingleMoveNoop(
                plan,
                orderedNodes[0],
                targetContainerId,
                targetContainer.sessionId,
                normalizedPosition,
                movingSet
            )) {
                return makeNoopReceipt(undefined);
            }
            let placement;
            if (normalizedPosition.endOfContainer) {
                const leftNode = await this.#getLastInContainer(targetContainerId, movingSet);
                placement = await this.#planBlockPlacement(plan, {
                    containerId: targetContainerId,
                    leftNode,
                    rightNode: null,
                    movingIdsOrdered: orderedIds,
                    excludeIds: movingSet,
                    endOfContainer: true
                });
            } else {
                const anchor = await this.#resolveAnchorForPlacement(plan, targetContainerId, normalizedPosition, movingSet);
                let leftNode;
                let rightNode;
                if (normalizedPosition.relation === 'after') {
                    leftNode = anchor;
                    rightNode = await this.#queryAdjacent(targetContainerId, anchor.label, 'next', movingSet);
                } else {
                    rightNode = anchor;
                    leftNode = await this.#queryAdjacent(targetContainerId, anchor.label, 'prev', movingSet);
                }
                placement = await this.#planBlockPlacement(plan, {
                    containerId: targetContainerId,
                    leftNode,
                    rightNode,
                    movingIdsOrdered: orderedIds,
                    excludeIds: movingSet,
                    endOfContainer: false
                });
            }
            await this.#applyRelabelAssignments(plan, placement.assignments, movingSet);
            plan.summaryInvalidations.add(targetContainerId);
            for (const node of orderedNodes) plan.summaryInvalidations.add(node.containerId);
            for (let index = 0; index < orderedNodes.length; index += 1) {
                const oldNode = orderedNodes[index];
                const newLabel = placement.assignments.get(oldNode.logicalId);
                if (oldNode.containerId === targetContainerId && oldNode.sessionId === targetContainer.sessionId
                    && oldNode.label === newLabel) {
                    continue;
                }
                let anchorIntent;
                if (index === 0) {
                    if (normalizedPosition.endOfContainer) {
                        anchorIntent = { anchorLogicalId: null, positionRelation: null };
                    } else if (normalizedPosition.exportAnchorLogicalId !== null) {
                        anchorIntent = {
                            anchorLogicalId: normalizedPosition.exportAnchorLogicalId,
                            positionRelation: normalizedPosition.exportRelation
                        };
                    } else {
                        anchorIntent = {
                            anchorLogicalId: normalizedPosition.anchorLogicalId,
                            positionRelation: normalizedPosition.relation
                        };
                    }
                } else {
                    anchorIntent = { anchorLogicalId: orderedIds[index - 1], positionRelation: 'after' };
                }
                await this.#relocateNode(plan, oldNode, {
                    targetContainerId,
                    targetSessionId: targetContainer.sessionId,
                    label: newLabel,
                    incrementRevision: true,
                    outboxMode: 'normal',
                    dirtyPosition: true,
                    anchorIntent,
                    eventType: 'node-move',
                    eventExtra: { label: newLabel },
                    skipDescendantIds: movingSet
                });
            }
            return this.#commitPlan(plan);
        });
    }

    async updateTabMetadata(logicalId, { url, title, favIconUrl = undefined } = {}) {
        assertNonEmptyString(logicalId, 'logicalId');
        if (url !== undefined) assertString(url, 'url');
        if (title !== undefined) assertString(title, 'title');
        if (favIconUrl !== undefined && favIconUrl !== null) assertString(favIconUrl, 'favIconUrl');
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const current = await this.#getPlanNode(plan, logicalId);
            if (!current || current.kind !== 'tab') return makeNoopReceipt(null);
            const newUrl = url !== undefined ? url : current.url;
            const newTitle = title !== undefined ? title : current.title;
            const newFavIconUrl = favIconUrl === undefined ? current.favIconUrl : favIconUrl;
            const contentChanged = newUrl !== current.url || newTitle !== current.title;
            const favChanged = newFavIconUrl !== current.favIconUrl;
            if (!contentChanged && !favChanged) return makeNoopReceipt(current);
            const updated = clone(current);
            if (url !== undefined) updated.url = url;
            if (title !== undefined) updated.title = title;
            if (favIconUrl !== undefined) {
                if (favIconUrl === null) delete updated.favIconUrl;
                else updated.favIconUrl = favIconUrl;
            }
            updated.revision = current.revision + 1;
            updated.updatedAt = this.#clock();
            plan.nodeChanges.set(logicalId, updated);
            if (contentChanged) {
                await this.#mergeOutboxUpsert(plan, updated, { dirtyContent: true });
            } else {
                // Favicon-only changes revise the logical node but do not dirty bookmark content.
                await this.#mergeExternalOutboxTouch(plan, updated);
            }
            // The node metadata and every attached live link's last-known/last-persisted content commit in one transaction.
            const nativeIds = this.#liveLogicalToNatives.get(logicalId);
            if (nativeIds) {
                for (const nativeTabId of nativeIds) {
                    const currentLink = await this.#getPlanLive(plan, nativeTabId);
                    if (!currentLink) continue;
                    const updatedLink = clone(currentLink);
                    updatedLink.lastKnownUrl = updated.url ?? '';
                    updatedLink.lastKnownTitle = updated.title ?? '';
                    updatedLink.lastPersistedUrl = updated.url ?? '';
                    updatedLink.lastPersistedTitle = updated.title ?? '';
                    updatedLink.updatedAt = this.#clock();
                    plan.liveChanges.set(nativeTabId, updatedLink);
                }
            }
            this.#planNodeEvent(plan, 'node-upsert', logicalId);
            return this.#commitPlan(plan, { value: updated });
        });
    }

    async updateGroupMeta(logicalId, { name, color } = {}) {
        assertNonEmptyString(logicalId, 'logicalId');
        if (name !== undefined) assertString(name, 'name');
        if (color !== undefined) assertString(color, 'color');
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const current = await this.#getPlanNode(plan, logicalId);
            if (!current || current.kind !== 'group') return makeNoopReceipt(null);
            const newName = name !== undefined ? name : current.name;
            const newColor = color !== undefined ? color : current.color;
            if (newName === current.name && newColor === current.color) return makeNoopReceipt(current);
            const updated = clone(current);
            updated.name = newName;
            updated.color = newColor;
            updated.revision = current.revision + 1;
            plan.nodeChanges.set(logicalId, updated);
            await this.#mergeOutboxUpsert(plan, updated, { dirtyGroupMeta: true });
            this.#planNodeEvent(plan, 'node-upsert', logicalId);
            return this.#commitPlan(plan, { value: updated });
        });
    }

    #normalizeNativeSnapshot(snapshot) {
        if (!isRecordObject(snapshot)) throw new TypeError('nativeTabSnapshot must be an object');
        const nativeTabId = snapshot.nativeTabId ?? snapshot.id ?? snapshot.tabId;
        assertSafeInteger(nativeTabId, 'nativeTabSnapshot.nativeTabId');
        const windowId = snapshot.windowId;
        assertSafeInteger(windowId, 'nativeTabSnapshot.windowId');
        const nativeGroupId = snapshot.nativeGroupId ?? snapshot.groupId ?? -1;
        assertSafeInteger(nativeGroupId, 'nativeTabSnapshot.nativeGroupId');
        const lastKnownIndex = snapshot.lastKnownIndex ?? snapshot.index ?? 0;
        assertSafeInteger(lastKnownIndex, 'nativeTabSnapshot.lastKnownIndex');
        return {
            nativeTabId,
            windowId,
            nativeGroupId,
            lastKnownIndex,
            lastKnownUrl: snapshot.lastKnownUrl ?? snapshot.url ?? '',
            lastKnownTitle: snapshot.lastKnownTitle ?? snapshot.title ?? ''
        };
    }

    /** Builds the full liveLinks row from a normalized native snapshot and the owning logical node, never storing any close-time marker field. */
    #createLiveLinkRecord(snapshot, logicalId, node, updatedAt = this.#clock()) {
        return {
            nativeTabId: snapshot.nativeTabId,
            logicalId,
            sessionId: node.sessionId,
            windowId: snapshot.windowId,
            nativeGroupId: snapshot.nativeGroupId,
            lastKnownUrl: snapshot.lastKnownUrl || node.url || '',
            lastKnownTitle: snapshot.lastKnownTitle || node.title || '',
            lastKnownIndex: snapshot.lastKnownIndex,
            lastPersistedUrl: node.url ?? '',
            lastPersistedTitle: node.title ?? '',
            updatedAt
        };
    }

    async attachLive(nativeTabSnapshot, logicalId) {
        assertNonEmptyString(logicalId, 'logicalId');
        const snapshot = this.#normalizeNativeSnapshot(nativeTabSnapshot);
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const node = await this.#getPlanNode(plan, logicalId);
            if (!node) throw new Error(`Logical node not found: ${logicalId}`);
            const existing = await this.#getPlanLive(plan, snapshot.nativeTabId);
            // Always construct the full row for both new and existing nativeTabId attachments so a cross-window move
            // refreshes windowId and the target logical node's current sessionId on the existing liveLinks record too.
            const link = this.#createLiveLinkRecord(snapshot, logicalId, node);
            plan.liveChanges.set(link.nativeTabId, link);
            this.#recordLiveEvent(plan, logicalId, { sessionId: node.sessionId, revision: node.revision });
            if (existing && existing.logicalId !== logicalId) {
                const previousNode = await this.#getPlanNode(plan, existing.logicalId);
                this.#recordLiveEvent(plan, existing.logicalId, {
                    sessionId: previousNode?.sessionId ?? existing.sessionId ?? null,
                    revision: previousNode?.revision ?? 0
                });
            }
            return this.#commitPlan(plan);
        });
    }

    async detachLive(nativeTabId, { expectedLogicalId = null } = {}) {
        assertSafeInteger(nativeTabId, 'nativeTabId');
        if (expectedLogicalId !== null) assertNonEmptyString(expectedLogicalId, 'expectedLogicalId');
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const existing = await this.#getPlanLive(plan, nativeTabId);
            if (!existing) return makeNoopReceipt(null);
            if (expectedLogicalId !== null && existing.logicalId !== expectedLogicalId) {
                return makeNoopReceipt(null);
            }
            // Load the affected logical node during planning so cold-cache detach events carry the real revision and sessionId.
            const node = await this.#getPlanNode(plan, existing.logicalId);
            plan.liveChanges.set(nativeTabId, null);
            this.#recordLiveEvent(plan, existing.logicalId, {
                sessionId: node?.sessionId ?? existing.sessionId ?? null,
                revision: Number.isSafeInteger(node?.revision) ? node.revision : 0
            });
            return this.#commitPlan(plan, { value: existing.logicalId });
        });
    }

    /**
     * Atomically detaches multiple existing liveLinks rows in one transaction, optionally enforcing each entry's expected logical owner.
     * Used by unmount so the complete unmount logical effect (all source live links removed) commits before native tabs are closed.
     */
    async detachLiveLinks(entries) {
        if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
        const normalized = [];
        const seen = new Set();
        for (const entry of entries) {
            if (!isRecordObject(entry)) throw new TypeError('Each detachLiveLinks entry must be an object');
            const nativeTabId = assertSafeInteger(entry.nativeTabId, 'entries[].nativeTabId');
            const expectedLogicalId = entry.expectedLogicalId === undefined || entry.expectedLogicalId === null
                ? null
                : assertNonEmptyString(entry.expectedLogicalId, 'entries[].expectedLogicalId');
            if (seen.has(nativeTabId)) continue;
            seen.add(nativeTabId);
            normalized.push({ nativeTabId, expectedLogicalId });
        }
        if (normalized.length === 0) return makeNoopReceipt({ detached: [], skipped: [] });
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const detached = [];
            const skipped = [];
            const nodeMeta = new Map();
            const nodeFor = async logicalId => {
                if (!nodeMeta.has(logicalId)) nodeMeta.set(logicalId, await this.#getPlanNode(plan, logicalId));
                return nodeMeta.get(logicalId);
            };
            for (const entry of normalized) {
                const existing = await this.#getPlanLive(plan, entry.nativeTabId);
                if (!existing) {
                    skipped.push({ nativeTabId: entry.nativeTabId, reason: 'no-link' });
                    continue;
                }
                if (entry.expectedLogicalId !== null && existing.logicalId !== entry.expectedLogicalId) {
                    skipped.push({ nativeTabId: entry.nativeTabId, reason: 'not-owner' });
                    continue;
                }
                const node = await nodeFor(existing.logicalId);
                plan.liveChanges.set(entry.nativeTabId, null);
                this.#recordLiveEvent(plan, existing.logicalId, {
                    sessionId: node?.sessionId ?? existing.sessionId ?? null,
                    revision: Number.isSafeInteger(node?.revision) ? node.revision : 0
                });
                detached.push({ nativeTabId: entry.nativeTabId, logicalId: existing.logicalId });
            }
            if (detached.length === 0) return makeNoopReceipt({ detached, skipped });
            return this.#commitPlan(plan, { value: { detached, skipped } });
        });
    }

    async replaceLiveLinks(links) {
        if (!Array.isArray(links)) throw new TypeError('links must be an array');
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const desired = new Map();
            const nodesById = new Map();
            for (const input of links) {
                if (!isRecordObject(input)) throw new TypeError('Each live link must be an object');
                const snapshot = this.#normalizeNativeSnapshot(input);
                const logicalId = assertNonEmptyString(input.logicalId, 'link.logicalId');
                if (desired.has(snapshot.nativeTabId)) {
                    throw new TypeError(`Duplicate nativeTabId in replaceLiveLinks: ${snapshot.nativeTabId}`);
                }
                let node = nodesById.get(logicalId);
                if (node === undefined) {
                    node = await this.#getPlanNode(plan, logicalId);
                    nodesById.set(logicalId, node);
                }
                if (!node) throw new Error(`Logical node not found for live link: ${logicalId}`);
                const link = {
                    nativeTabId: snapshot.nativeTabId,
                    logicalId,
                    sessionId: node.sessionId,
                    windowId: snapshot.windowId,
                    nativeGroupId: snapshot.nativeGroupId,
                    lastKnownUrl: input.lastKnownUrl ?? input.url ?? node.url ?? '',
                    lastKnownTitle: input.lastKnownTitle ?? input.title ?? node.title ?? '',
                    lastKnownIndex: snapshot.lastKnownIndex,
                    lastPersistedUrl: input.lastPersistedUrl ?? node.url ?? '',
                    lastPersistedTitle: input.lastPersistedTitle ?? node.title ?? '',
                    updatedAt: input.updatedAt ?? this.#clock()
                };
                desired.set(link.nativeTabId, link);
            }
            const liveEventNodes = new Map(nodesById);
            const recordLiveEventMeta = async (logicalId, fallback) => {
                let node = liveEventNodes.get(logicalId);
                if (node === undefined) {
                    node = await this.#getPlanNode(plan, logicalId);
                    liveEventNodes.set(logicalId, node);
                }
                this.#recordLiveEvent(plan, logicalId, {
                    sessionId: node?.sessionId ?? fallback?.sessionId ?? null,
                    revision: Number.isSafeInteger(node?.revision) ? node.revision : (fallback?.revision ?? 0)
                });
            };
            for (const [nativeTabId, oldLink] of this.#liveRecordsByNative) {
                if (desired.has(nativeTabId)) continue;
                plan.liveChanges.set(nativeTabId, null);
                await recordLiveEventMeta(oldLink.logicalId, { sessionId: oldLink.sessionId ?? null });
            }
            for (const [nativeTabId, link] of desired) {
                const oldLink = this.#liveRecordsByNative.get(nativeTabId);
                plan.liveChanges.set(nativeTabId, link);
                await recordLiveEventMeta(link.logicalId, { sessionId: link.sessionId ?? null });
                if (oldLink && oldLink.logicalId !== link.logicalId) {
                    await recordLiveEventMeta(oldLink.logicalId, { sessionId: oldLink.sessionId ?? null });
                }
            }
            return this.#commitPlan(plan);
        });
    }

    async setLastActiveLogical(sessionId, logicalId) {
        assertNonEmptyString(sessionId, 'sessionId');
        assertNonEmptyString(logicalId, 'logicalId');
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const session = await this.#getPlanSession(plan, sessionId);
            if (!session) throw new Error(`Session not found: ${sessionId}`);
            const node = await this.#getPlanNode(plan, logicalId);
            if (!node || node.sessionId !== sessionId) {
                throw new Error(`Active logical node ${logicalId} does not belong to session ${sessionId}`);
            }
            if (session.lastActiveLogicalId === logicalId) return makeNoopReceipt(undefined);
            const updated = clone(session);
            updated.lastActiveLogicalId = logicalId;
            updated.updatedAt = this.#clock();
            updated.revision = session.revision + 1;
            plan.sessionChanges.set(sessionId, updated);
            plan.directEvents.push({
                type: 'active-changed',
                sessionId,
                activeLogicalId: logicalId,
                lastActiveLogicalId: logicalId,
                revision: updated.revision,
                session: clone(updated)
            });
            return this.#commitPlan(plan);
        });
    }

    async deleteNodes(logicalIds, { childrenBehavior = 'preserve-in-parent' } = {}) {
        if (!Array.isArray(logicalIds) || logicalIds.length === 0) {
            throw new TypeError('logicalIds must be a non-empty array');
        }
        for (const id of logicalIds) assertNonEmptyString(id, 'logicalIds[]');
        if (new Set(logicalIds).size !== logicalIds.length) throw new TypeError('logicalIds must be unique');
        if (childrenBehavior !== 'preserve-in-parent') {
            throw new TypeError('deleteNodes only supports childrenBehavior "preserve-in-parent"; use deleteGroupIncludingChildren for confirmed descendant deletion');
        }
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const selectedNodes = [];
            for (const logicalId of logicalIds) {
                const node = await this.#getPlanNode(plan, logicalId);
                if (node) selectedNodes.push(node);
            }
            const depthByLogicalId = new Map();
            const getDepth = async (node, seen = new Set()) => {
                if (depthByLogicalId.has(node.logicalId)) return depthByLogicalId.get(node.logicalId);
                if (seen.has(node.logicalId)) return 0;
                seen.add(node.logicalId);
                let depth = 0;
                let parent = null;
                if (node.containerId !== node.sessionId) parent = await this.#getPlanNode(plan, node.containerId);
                if (parent && parent.kind === 'group') depth = await getDepth(parent, seen) + 1;
                depthByLogicalId.set(node.logicalId, depth);
                return depth;
            };
            for (const node of selectedNodes) await getDepth(node);
            selectedNodes.sort((left, right) => depthByLogicalId.get(right.logicalId) - depthByLogicalId.get(left.logicalId));
            const deleted = [];
            for (const selected of selectedNodes) {
                const current = await this.#getPlanNode(plan, selected.logicalId);
                if (!current) continue;
                if (current.kind === 'group') {
                    const children = await this.#getContainerItemsForPlanning(plan, current.logicalId);
                    if (children.length > 0) {
                        const parentContainerId = current.containerId;
                        const parentSessionId = current.sessionId;
                        const exclude = new Set([current.logicalId, ...children.map(child => child.logicalId)]);
                        const leftNode = await this.#queryAdjacent(parentContainerId, current.label, 'prev', exclude);
                        const rightNode = await this.#queryAdjacent(parentContainerId, current.label, 'next', exclude);
                        const childIds = children.map(child => child.logicalId);
                        const placement = await this.#planBlockPlacement(plan, {
                            containerId: parentContainerId,
                            leftNode,
                            rightNode,
                            movingIdsOrdered: childIds,
                            excludeIds: exclude,
                            endOfContainer: false
                        });
                        await this.#applyRelabelAssignments(plan, placement.assignments, new Set(childIds));
                        plan.summaryInvalidations.add(parentContainerId);
                        plan.summaryInvalidations.add(current.logicalId);
                        for (let index = 0; index < children.length; index += 1) {
                            const child = children[index];
                            const newLabel = placement.assignments.get(child.logicalId);
                            let anchorIntent;
                            if (index === 0) {
                                if (leftNode) anchorIntent = { anchorLogicalId: leftNode.logicalId, positionRelation: 'after' };
                                else if (rightNode) anchorIntent = { anchorLogicalId: rightNode.logicalId, positionRelation: 'before' };
                                else anchorIntent = { anchorLogicalId: null, positionRelation: null };
                            } else {
                                anchorIntent = { anchorLogicalId: childIds[index - 1], positionRelation: 'after' };
                            }
                            await this.#relocateNode(plan, child, {
                                targetContainerId: parentContainerId,
                                targetSessionId: parentSessionId,
                                label: newLabel,
                                incrementRevision: true,
                                outboxMode: 'normal',
                                dirtyPosition: true,
                                anchorIntent,
                                eventType: 'node-move',
                                eventExtra: { label: newLabel, preservedFromGroupId: current.logicalId },
                                updateDescendantSessions: false
                            });
                        }
                        // Reload the group node after child counter maintenance before removing it.
                        const refreshedGroup = await this.#getPlanNode(plan, current.logicalId);
                        const mapping = await this.#deleteSingleNode(plan, refreshedGroup);
                        if (mapping) deleted.push(mapping);
                    } else {
                        const mapping = await this.#deleteSingleNode(plan, current);
                        if (mapping) deleted.push(mapping);
                    }
                } else {
                    const mapping = await this.#deleteSingleNode(plan, current);
                    if (mapping) deleted.push(mapping);
                }
            }
            return this.#commitPlan(plan, { value: deleted });
        });
    }

    async deleteGroupIncludingChildren(logicalGroupId) {
        assertNonEmptyString(logicalGroupId, 'logicalGroupId');
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const group = await this.#getPlanNode(plan, logicalGroupId);
            if (!group) throw new Error(`Group not found: ${logicalGroupId}`);
            if (group.kind !== 'group') throw new Error(`Logical node is not a group: ${logicalGroupId}`);
            const descendants = await this.#collectSubtreeNodes(plan, logicalGroupId);
            // Delete deepest groups and tabs first so each counter adjustment observes current child counts.
            const depthByLogicalId = new Map();
            const getDepth = async (node, seen = new Set()) => {
                if (depthByLogicalId.has(node.logicalId)) return depthByLogicalId.get(node.logicalId);
                if (seen.has(node.logicalId)) return 0;
                seen.add(node.logicalId);
                let depth = 0;
                if (node.containerId !== node.sessionId) {
                    const parent = await this.#getPlanNode(plan, node.containerId);
                    if (parent?.kind === 'group') depth = await getDepth(parent, seen) + 1;
                }
                depthByLogicalId.set(node.logicalId, depth);
                return depth;
            };
            for (const node of descendants) await getDepth(node);
            descendants.sort((left, right) => depthByLogicalId.get(right.logicalId) - depthByLogicalId.get(left.logicalId));
            for (const descendant of descendants) {
                const current = await this.#getPlanNode(plan, descendant.logicalId);
                if (current) await this.#deleteSingleNode(plan, current);
            }
            const currentGroup = await this.#getPlanNode(plan, logicalGroupId);
            if (currentGroup) await this.#deleteSingleNode(plan, currentGroup);
            return this.#commitPlan(plan);
        });
    }

    /**
     * Deletes one entire session atomically: its nodes, liveLinks, session record, and exportOutbox delete tombstones for mapped bookmark IDs share one transaction.
     */
    async deleteSession(sessionId) {
        assertNonEmptyString(sessionId, 'sessionId');
        const receipt = await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const session = await this.#getPlanSession(plan, sessionId);
            const nodes = await this.#store.getAllByIndex('nodes', 'bySessionId', sessionId);
            const liveLinks = await this.#store.getAllByIndex('liveLinks', 'bySessionId', sessionId);
            if (!session && nodes.length === 0 && liveLinks.length === 0) return null;
            const nodeById = new Map(nodes.map(node => [node.logicalId, node]));
            const liveLogicalIds = new Set(liveLinks.map(link => link.logicalId));
            // Build the first-link lookup once (O(L)) instead of scanning liveLinks inside the loop over live logical IDs (O(L^2)).
            const liveLinkByLogicalId = new Map();
            for (const link of liveLinks) {
                plan.liveChanges.set(link.nativeTabId, null);
                if (!liveLinkByLogicalId.has(link.logicalId)) liveLinkByLogicalId.set(link.logicalId, link);
            }
            for (const logicalId of liveLogicalIds) {
                const node = nodeById.get(logicalId) ?? await this.#getPlanNode(plan, logicalId);
                const link = liveLinkByLogicalId.get(logicalId);
                this.#recordLiveEvent(plan, logicalId, {
                    sessionId: node?.sessionId ?? link?.sessionId ?? sessionId,
                    revision: node?.revision ?? 0
                });
            }
            for (const node of nodes) {
                const newRevision = node.revision + 1;
                // Mapped nodes produce delete tombstones; unmapped nodes clear any prior pending upsert row with an outbox delete write.
                await this.#mergeOutboxDelete(plan, node, newRevision);
                plan.nodeChanges.set(node.logicalId, null);
                plan.summaryInvalidations.add(node.containerId);
                this.#planNodeEvent(plan, 'node-delete', node.logicalId, {
                    sessionId,
                    revision: newRevision,
                    nodeKind: node.kind,
                    deletedNode: clone(node)
                });
            }
            if (session) {
                plan.sessionChanges.set(sessionId, null);
                plan.sessionDeleteRevisions.set(sessionId, session.revision + 1);
            }
            plan.summaryInvalidations.add(sessionId);
            return this.#commitPlan(plan);
        });
        if (receipt) await receipt.materialized;
    }

    /** Updates external tab metadata directly in one transaction; never creates or newly dirties outbox rows. */
    async applyExternalTabMetadata(logicalId, { title, url } = {}) {
        assertNonEmptyString(logicalId, 'logicalId');
        if (title !== undefined) assertString(title, 'title');
        if (url !== undefined) assertString(url, 'url');
        await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const current = await this.#getPlanNode(plan, logicalId);
            if (!current || current.kind !== 'tab') throw new Error(`Tab node not found: ${logicalId}`);
            const newTitle = title !== undefined ? title : current.title;
            const newUrl = url !== undefined ? url : current.url;
            if (newTitle === current.title && newUrl === current.url) return null;
            const updated = clone(current);
            updated.title = newTitle;
            updated.url = newUrl;
            updated.revision = current.revision + 1;
            updated.updatedAt = this.#clock();
            plan.nodeChanges.set(logicalId, updated);
            await this.#mergeExternalOutboxTouch(plan, updated);
            const nativeIds = this.#liveLogicalToNatives.get(logicalId);
            if (nativeIds) {
                for (const nativeTabId of nativeIds) {
                    const currentLink = await this.#getPlanLive(plan, nativeTabId);
                    if (!currentLink) continue;
                    const updatedLink = clone(currentLink);
                    updatedLink.lastKnownUrl = updated.url ?? '';
                    updatedLink.lastKnownTitle = updated.title ?? '';
                    updatedLink.lastPersistedUrl = updated.url ?? '';
                    updatedLink.lastPersistedTitle = updated.title ?? '';
                    updatedLink.updatedAt = this.#clock();
                    plan.liveChanges.set(nativeTabId, updatedLink);
                }
            }
            this.#planNodeEvent(plan, 'node-upsert', logicalId);
            return this.#commitPlan(plan);
        });
    }

    async applyExternalGroupMetadata(logicalId, { name, color } = {}) {
        assertNonEmptyString(logicalId, 'logicalId');
        if (name !== undefined) assertString(name, 'name');
        if (color !== undefined) assertString(color, 'color');
        await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const current = await this.#getPlanNode(plan, logicalId);
            if (!current || current.kind !== 'group') throw new Error(`Group node not found: ${logicalId}`);
            const newName = name !== undefined ? name : current.name;
            const newColor = color !== undefined ? color : current.color;
            if (newName === current.name && newColor === current.color) return null;
            const updated = clone(current);
            updated.name = newName;
            updated.color = newColor;
            updated.revision = current.revision + 1;
            plan.nodeChanges.set(logicalId, updated);
            await this.#mergeExternalOutboxTouch(plan, updated);
            this.#planNodeEvent(plan, 'node-upsert', logicalId);
            return this.#commitPlan(plan);
        });
    }

    async applyExternalMove(logicalId, targetContainerId, { anchorLogicalId = null, relation = 'after' } = {}) {
        assertNonEmptyString(logicalId, 'logicalId');
        assertNonEmptyString(targetContainerId, 'targetContainerId');
        const effectivePosition = anchorLogicalId === null || anchorLogicalId === undefined
            ? { endOfContainer: true }
            : { anchorLogicalId, relation: assertRelation(relation) };
        await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const current = await this.#getPlanNode(plan, logicalId);
            if (!current) throw new Error(`Node not found: ${logicalId}`);
            const targetContainer = await this.#resolveContainer(plan, targetContainerId);
            if (current.kind === 'group') {
                if (targetContainerId === logicalId) throw new Error('A group cannot be moved into itself');
                let ancestorId = targetContainer.isRoot ? null : targetContainer.group.logicalId;
                const visited = new Set();
                while (ancestorId && ancestorId !== targetContainer.sessionId) {
                    if (ancestorId === logicalId) throw new Error('A group cannot be moved into one of its descendants');
                    if (visited.has(ancestorId)) throw new Error('Group containment cycle detected');
                    visited.add(ancestorId);
                    const group = await this.#getPlanNode(plan, ancestorId);
                    if (!group || group.kind !== 'group') break;
                    ancestorId = group.containerId;
                }
                if (ancestorId === logicalId) throw new Error('A group cannot be moved into one of its descendants');
            }
            const movingSet = new Set([logicalId]);
            let label;
            let anchorIntent;
            if (effectivePosition.endOfContainer) {
                const leftNode = await this.#getLastInContainer(targetContainerId, movingSet);
                const placement = await this.#planBlockPlacement(plan, {
                    containerId: targetContainerId,
                    leftNode,
                    rightNode: null,
                    movingIdsOrdered: [logicalId],
                    excludeIds: movingSet,
                    endOfContainer: true
                });
                await this.#applyRelabelAssignments(plan, placement.assignments, movingSet);
                label = placement.assignments.get(logicalId);
                anchorIntent = { anchorLogicalId: null, positionRelation: null };
            } else {
                const anchor = await this.#resolveAnchorForPlacement(plan, targetContainerId, effectivePosition, movingSet);
                let leftNode;
                let rightNode;
                if (effectivePosition.relation === 'after') {
                    leftNode = anchor;
                    rightNode = await this.#queryAdjacent(targetContainerId, anchor.label, 'next', movingSet);
                } else {
                    rightNode = anchor;
                    leftNode = await this.#queryAdjacent(targetContainerId, anchor.label, 'prev', movingSet);
                }
                const placement = await this.#planBlockPlacement(plan, {
                    containerId: targetContainerId,
                    leftNode,
                    rightNode,
                    movingIdsOrdered: [logicalId],
                    excludeIds: movingSet,
                    endOfContainer: false
                });
                await this.#applyRelabelAssignments(plan, placement.assignments, movingSet);
                label = placement.assignments.get(logicalId);
                anchorIntent = { anchorLogicalId, positionRelation: effectivePosition.relation };
            }
            plan.summaryInvalidations.add(targetContainerId);
            plan.summaryInvalidations.add(current.containerId);
            await this.#relocateNode(plan, current, {
                targetContainerId,
                targetSessionId: targetContainer.sessionId,
                label,
                incrementRevision: true,
                outboxMode: 'external',
                anchorIntent,
                eventType: 'node-move',
                eventExtra: { label }
            });
            return this.#commitPlan(plan);
        });
    }

    async applyExternalContainerOrder(containerId, orderedLogicalIds) {
        assertNonEmptyString(containerId, 'containerId');
        if (!Array.isArray(orderedLogicalIds)) throw new TypeError('orderedLogicalIds must be an array');
        for (const id of orderedLogicalIds) assertNonEmptyString(id, 'orderedLogicalIds[]');
        if (new Set(orderedLogicalIds).size !== orderedLogicalIds.length) {
            throw new TypeError('orderedLogicalIds must be unique');
        }
        await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            await this.#resolveContainer(plan, containerId);
            const items = await this.#getContainerItemsForPlanning(plan, containerId);
            const byId = new Map(items.map(node => [node.logicalId, node]));
            for (const id of orderedLogicalIds) {
                if (!byId.has(id)) throw new Error(`Node ${id} is not currently in container ${containerId}`);
            }
            const orderedSet = new Set(orderedLogicalIds);
            const omitted = items.filter(node => !orderedSet.has(node.logicalId)).map(node => node.logicalId);
            const finalOrder = [...orderedLogicalIds, ...omitted];
            let labels = null;
            try {
                labels = finalOrder.map((_, index) => initialLabel(index));
            } catch {
                const step = Math.max(1, Math.floor(MAX_LABEL / (finalOrder.length + 1)));
                labels = finalOrder.map((_, index) => (index + 1) * step);
            }
            for (let index = 0; index < finalOrder.length; index += 1) {
                const logicalId = finalOrder[index];
                const node = await this.#getPlanNode(plan, logicalId);
                if (!node) continue;
                const label = labels[index];
                if (node.label === label) continue;
                const updated = clone(node);
                updated.label = label;
                plan.nodeChanges.set(logicalId, updated);
                plan.changesExistingLabels = true;
                plan.relabeledExistingIds.add(logicalId);
            }
            plan.summaryInvalidations.add(containerId);
            return this.#commitPlan(plan);
        });
    }

    async importExternalTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' } = {}) {
        assertNonEmptyString(sessionId, 'sessionId');
        assertNonEmptyString(containerId, 'containerId');
        assertString(url, 'url');
        assertString(title, 'title');
        if (anchorLogicalId !== null && anchorLogicalId !== undefined) assertNonEmptyString(anchorLogicalId, 'anchorLogicalId');
        const effectiveRelation = anchorLogicalId ? assertRelation(relation) : null;
        const receipt = await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const session = await this.#getPlanSession(plan, sessionId);
            if (!session) throw new Error(`Session not found: ${sessionId}`);
            const container = await this.#validateContainerForSession(plan, sessionId, containerId);
            const wasEmpty = container.isRoot
                ? (session.rootItemCount ?? 0) === 0
                : (container.group.childCount ?? 0) === 0;
            const logicalId = await this.#generateUniqueId('node', plan);
            const placement = await this.#planCreatePlacement(plan, {
                containerId,
                movingIdsOrdered: [logicalId],
                anchorLogicalId: anchorLogicalId ?? null,
                relation: effectiveRelation,
                wasEmpty
            });
            const label = placement.assignments.get(logicalId);
            const now = this.#clock();
            const node = {
                logicalId,
                sessionId,
                kind: 'tab',
                containerId,
                label,
                revision: 1,
                url,
                title,
                createdAt: now,
                updatedAt: now
            };
            plan.nodeChanges.set(logicalId, node);
            await this.#adjustCounters(plan, { containerId, sessionId, directDelta: 1, tabDelta: 1 });
            if (anchorLogicalId) plan.summaryInvalidations.add(containerId);
            this.#planNodeEvent(plan, 'node-upsert', logicalId);
            return this.#commitPlan(plan, { value: node });
        });
        if (receipt.value) return clone(receipt.value);
        // A no-op should not occur for a fresh UUID, but keep the contract total if a custom factory fails to allocate.
        return null;
    }

    /** Deletes a list of keys from one store in bounded readwrite transactions of at most ADMIN_IMPORT_BATCH_SIZE records. */
    async #deleteKeysInBatches(storeName, keys) {
        for (let offset = 0; offset < keys.length; offset += ADMIN_IMPORT_BATCH_SIZE) {
            const chunk = keys.slice(offset, offset + ADMIN_IMPORT_BATCH_SIZE);
            await this.#store.runTransaction([storeName], 'readwrite', tx => {
                for (const key of chunk) tx.delete(storeName, key);
            });
        }
    }

    /** Emits committed domain deltas after direct administrative import replaced a target session's records. */
    #emitImportDeltas({ previousNodes, previousLiveLinks, importedNodes, sessionRecord }) {
        const importedById = new Map(importedNodes.map(node => [node.logicalId, node]));
        const prepared = [];
        const emit = event => prepared.push({ event, durabilityState: 'committed' });
        const previousIds = new Set();
        for (const node of previousNodes) {
            previousIds.add(node.logicalId);
            if (importedById.has(node.logicalId)) continue;
            emit({
                type: 'node-delete',
                logicalId: node.logicalId,
                sessionId: node.sessionId,
                revision: node.revision + 1,
                nodeKind: node.kind,
                node: clone(node)
            });
        }
        for (const node of importedNodes) {
            emit({
                type: 'node-upsert',
                logicalId: node.logicalId,
                sessionId: node.sessionId,
                revision: node.revision,
                node: clone(node)
            });
        }
        emit({
            type: 'session-meta',
            sessionId: sessionRecord.sessionId,
            session: clone(sessionRecord),
            revision: sessionRecord.revision
        });
        for (const logicalId of new Set(previousLiveLinks.map(link => link.logicalId))) {
            const node = importedById.get(logicalId) ?? null;
            emit({
                type: 'live-change',
                logicalId,
                sessionId: node?.sessionId ?? sessionRecord.sessionId,
                liveTabIds: this.#liveTabIdsFor(logicalId),
                revision: node?.revision ?? 0
            });
        }
        // Admin import/restore is an explicit O(N) operation for durable writes, but its sidebar publication
        // is still one commit-boundary batch (collapsed to O(1) invalidation above the bridge threshold).
        const actionSeq = this.#nextActionSeq;
        this.#nextActionSeq += 1;
        this.#publishEventBatch(prepared, { outboxChanged: false, actionSeq });
    }

    /**
     * Deletes only the explicit pending-import session id (and its nodes, live links, shadow mappings and outbox rows).
     * Background migration uses this after a failed/interrupted folder import so concurrent live window sessions created
     * since the migration started are never touched. The session row is deleted first and derived caches reload afterward.
     */
    async cleanupPendingImportSession(sessionId, { bookmarkFolderId = null } = {}) {
        assertNonEmptyString(sessionId, 'sessionId');
        if (bookmarkFolderId !== null && bookmarkFolderId !== undefined) assertNonEmptyString(bookmarkFolderId, 'bookmarkFolderId');
        return this.runExclusive(async () => {
            const [nodes, liveLinks, sessionRow, allContainers, allOutbox] = await Promise.all([
                this.#store.getAllByIndex('nodes', 'bySessionId', sessionId),
                this.#store.getAllByIndex('liveLinks', 'bySessionId', sessionId),
                this.#store.read('sessions', sessionId),
                this.#store.readAll('shadowContainers'),
                this.#store.readAll('exportOutbox')
            ]);
            const logicalIds = new Set([sessionId, ...(Array.isArray(nodes) ? nodes.map(node => node.logicalId) : [])]);
            const containerKeys = [...new Set((Array.isArray(allContainers) ? allContainers : [])
                .filter(container => container && logicalIds.has(String(container.containerId)))
                .map(container => container.containerId))];
            const linkKeys = new Set();
            if (typeof this.#store.getByIndex === 'function') {
                for (const logicalId of logicalIds) {
                    let link = null;
                    try { link = await this.#store.getByIndex('shadowLinks', 'byLogicalId', logicalId); } catch { link = null; }
                    if (Array.isArray(link)) link = link[0] ?? null;
                    if (link && link.bookmarkId !== undefined && link.bookmarkId !== null) linkKeys.add(link.bookmarkId);
                }
            } else {
                const allLinks = await this.#store.readAll('shadowLinks');
                for (const link of Array.isArray(allLinks) ? allLinks : []) {
                    if (link && logicalIds.has(link.logicalId) && link.bookmarkId !== undefined && link.bookmarkId !== null) linkKeys.add(link.bookmarkId);
                }
            }
            const outboxKeys = (Array.isArray(allOutbox) ? allOutbox : [])
                .filter(row => row && logicalIds.has(row.logicalId))
                .map(row => row.logicalId);
            const hasAny = Boolean(sessionRow) || nodes.length > 0 || liveLinks.length > 0 || containerKeys.length > 0 || linkKeys.size > 0 || outboxKeys.length > 0;
            if (!hasAny) return { deleted: false, sessionId, removedNodes: 0, removedLiveLinks: 0 };
            try {
                // Hide the session first, then remove all rows attributable only to this explicit pending session id.
                await this.#store.runTransaction(['sessions'], 'readwrite', tx => {
                    tx.delete('sessions', sessionId);
                });
                await this.#deleteKeysInBatches('nodes', nodes.map(node => node.logicalId));
                await this.#deleteKeysInBatches('liveLinks', liveLinks.map(link => link.nativeTabId));
                const linkList = [...linkKeys];
                const maxMappings = Math.max(containerKeys.length, linkList.length);
                for (let offset = 0; offset < maxMappings; offset += ADMIN_IMPORT_BATCH_SIZE) {
                    const containerSlice = containerKeys.slice(offset, offset + ADMIN_IMPORT_BATCH_SIZE);
                    const linkSlice = linkList.slice(offset, offset + ADMIN_IMPORT_BATCH_SIZE);
                    await this.#store.runTransaction(['shadowLinks', 'shadowContainers'], 'readwrite', tx => {
                        for (const bookmarkId of linkSlice) tx.delete('shadowLinks', bookmarkId);
                        for (const containerId of containerSlice) tx.delete('shadowContainers', containerId);
                    });
                }
                await this.#deleteKeysInBatches('exportOutbox', outboxKeys);
            } finally {
                await this.#loadStateFromStore();
            }
            return { deleted: true, sessionId, removedNodes: nodes.length, removedLiveLinks: liveLinks.length };
        });
    }

    /**
     * Public administrative import. Validates and rejects overlapping imports, then runs the entire admin operation under the repository exclusive mutation lock so no action commit can interleave with its direct store transactions.
     * Trusted internal callers that just built and validated a plan (BookmarkImporter) may pass { validated: true } to avoid duplicate validation; direct callers remain validated by default.
     */
    async importBookmarkPlan(plan, { validated = false } = {}) {
        if (!validated) validateBookmarkImportPlan(plan);
        if (this.#adminImportActive) throw new Error('Another importBookmarkPlan operation is already in progress');
        this.#adminImportActive = true;
        try {
            return await this.runExclusive(() => this.#importBookmarkPlanInExclusive(plan));
        } finally {
            this.#adminImportActive = false;
        }
    }

    /**
     * Runs under the exclusive mutation lock: computes exact plan records, deletes the old target session/nodes/liveLinks/outbox rows in bounded batches, writes replacement records in bounded batches, and never leaves hot caches or live maps stale on success or failure.
     */
    async #importBookmarkPlanInExclusive(plan) {
        const { sessionPlan, groupNodes, tabNodes } = plan;
        const sessionId = sessionPlan.sessionId;
        const nodeById = new Map();
        for (const node of [...groupNodes, ...tabNodes]) nodeById.set(node.logicalId, node);
        const childrenByContainer = new Map();
        for (const node of [...groupNodes, ...tabNodes]) {
            let list = childrenByContainer.get(node.containerId);
            if (!list) {
                list = [];
                childrenByContainer.set(node.containerId, list);
            }
            list.push(node.logicalId);
        }
        const tabCountMemo = new Map();
        const countTabsInGroup = (groupId, visiting = new Set()) => {
            if (tabCountMemo.has(groupId)) return tabCountMemo.get(groupId);
            if (visiting.has(groupId)) throw new Error(`Group cycle detected during import: ${groupId}`);
            visiting.add(groupId);
            let count = 0;
            for (const childId of childrenByContainer.get(groupId) ?? []) {
                const child = nodeById.get(childId);
                if (!child) continue;
                if (child.kind === 'tab') count += 1;
                else count += countTabsInGroup(childId, visiting);
            }
            visiting.delete(groupId);
            tabCountMemo.set(groupId, count);
            return count;
        };
        const importedGroups = groupNodes.map(node => {
            const cloned = clone(node);
            cloned.sessionId = sessionId;
            cloned.childCount = (childrenByContainer.get(node.logicalId) ?? []).length;
            cloned.logicalTabCount = countTabsInGroup(node.logicalId);
            return cloned;
        });
        const importedTabs = tabNodes.map(node => {
            const cloned = clone(node);
            cloned.sessionId = sessionId;
            return cloned;
        });
        const now = this.#clock();
        const sessionRecord = {
            sessionId,
            name: sessionPlan.name ?? sessionPlan.title ?? '',
            createdAt: Number.isFinite(sessionPlan.createdAt) ? sessionPlan.createdAt : now,
            updatedAt: Number.isFinite(sessionPlan.updatedAt) ? sessionPlan.updatedAt : now,
            lastActiveLogicalId: sessionPlan.lastActiveLogicalId ?? null,
            lastBoundWindowId: sessionPlan.lastBoundWindowId ?? null,
            logicalTabCount: importedTabs.length,
            rootItemCount: (childrenByContainer.get(sessionId) ?? []).length,
            revision: Number.isSafeInteger(sessionPlan.revision) ? sessionPlan.revision : 0
        };
        let previousNodes = [];
        let previousLiveLinks = [];
        let replacedLogicalIds = [];
        try {
            // The exclusive gate has already completed earlier action commits; direct committed reads below now reflect every accepted write.
            previousNodes = await this.#store.getAllByIndex('nodes', 'bySessionId', sessionId);
            previousLiveLinks = await this.#store.getAllByIndex('liveLinks', 'bySessionId', sessionId);
            replacedLogicalIds = previousNodes.map(node => node.logicalId);
            const replacedLogicalIdSet = new Set(replacedLogicalIds);
            const importedBookmarkIds = new Set(
                [plan.sessionPlan?.bookmarkContainerId, ...plan.links.map(link => link?.bookmarkId)].filter(Boolean)
            );
            // One bounded readAll of the (small) outbox replaces an unbounded per-node Promise.all read fan-out:
            // remove every row belonging to replaced session nodes plus any stale operation:'delete' tombstone whose
            // bookmarkId is reused by this import (C-INT defense so fresh bookmarks are never deleted later).
            const allOutboxRows = await this.#store.readAll('exportOutbox');
            const staleOutboxKeys = [];
            const seenOutboxKeys = new Set();
            for (const row of allOutboxRows) {
                if (!row || seenOutboxKeys.has(row.logicalId)) continue;
                const belongsToReplacedSession = replacedLogicalIdSet.has(row.logicalId);
                const isStaleReusedBookmarkTombstone = row.operation === 'delete'
                    && row.bookmarkId != null && importedBookmarkIds.has(row.bookmarkId);
                if (!belongsToReplacedSession && !isStaleReusedBookmarkTombstone) continue;
                seenOutboxKeys.add(row.logicalId);
                staleOutboxKeys.push(row.logicalId);
            }
            // Remove old/stale outbox rows first: if a later cleanup batch fails after some nodes were deleted, a retry cannot rediscover those nodes' outbox keys from bySessionId and stale rows would resurrect.
            await this.#deleteKeysInBatches('exportOutbox', staleOutboxKeys);
            await this.#store.runTransaction(['sessions'], 'readwrite', tx => {
                tx.delete('sessions', sessionId);
            });
            await this.#deleteKeysInBatches('nodes', replacedLogicalIds);
            await this.#deleteKeysInBatches('liveLinks', previousLiveLinks.map(link => link.nativeTabId));
            // Hidden partial import invariant: nodes are written in bounded batches first; the session row is committed
            // in a final transaction so listSessions/getSession can never observe a half-imported session.
            const nodeRecords = [...importedGroups, ...importedTabs];
            for (let offset = 0; offset < nodeRecords.length; offset += ADMIN_IMPORT_BATCH_SIZE) {
                const chunk = nodeRecords.slice(offset, offset + ADMIN_IMPORT_BATCH_SIZE);
                await this.#store.runTransaction(['nodes'], 'readwrite', tx => {
                    for (const record of chunk) tx.put('nodes', record);
                });
            }
            await this.#store.runTransaction(['sessions'], 'readwrite', tx => {
                tx.put('sessions', sessionRecord);
            });
        } catch (error) {
            // Direct batches may already have committed partial cleanup; reload caches/live maps from committed store before rejecting so no deleted optimistic records remain cached.
            await this.#loadStateFromStore();
            throw error;
        }
        // Direct administrative writes are committed; refresh hot caches/live maps from store and publish committed deltas.
        await this.#loadStateFromStore();
        const importedNodes = [...importedGroups, ...importedTabs];
        this.#emitImportDeltas({ previousNodes, previousLiveLinks, importedNodes, sessionRecord });
        return { sessionId, nodeCount: importedNodes.length, replacedLogicalIds };
    }
}

export default LogicalRepository;

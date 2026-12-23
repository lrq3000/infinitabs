// LogicalRepository is the domain reducer and query facade over the persistent MutationPipeline.
// It keeps only bounded hot caches (nodes, container max-label summaries) and the small live-link maps in memory; all durable domain writes are precomputed write sets submitted through the pipeline so the opJournal is the single source of crash-recovery truth.

import { MutationPipeline } from './mutation-pipeline.js';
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
const RELATION_VALUES = new Set(['before', 'after']);

const clone = value => (value === undefined ? undefined : structuredClone(value));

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
    // seq is assigned only by #finalizeWriteSet in the same synchronous continuation as enqueueWrites.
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
    #pipeline;
    #createUuid;
    #clock;
    #listeners = new Set();
    #nodeCache = new Map();
    #sessions = new Map();
    #containerSummaries = new Map();
    #liveRecordsByNative = new Map();
    #liveNativeToLogical = new Map();
    #liveLogicalToNatives = new Map();
    #nextOutboxSeq = 1;
    #initPromise = null;
    #initialized = false;
    #mutationTail = Promise.resolve();
    #recoveryPromise = null;
    #adminImportActive = false;

    constructor({
        store,
        pipeline = null,
        cacheSize = DEFAULT_CACHE_SIZE,
        createUuid = () => crypto.randomUUID(),
        clock = () => Date.now()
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
        this.#pipeline = pipeline ?? new MutationPipeline({ store, maxBatchSize: 64 });
        if (typeof this.#pipeline.init !== 'function' || typeof this.#pipeline.enqueueWrites !== 'function'
            || typeof this.#pipeline.materializePending !== 'function') {
            throw new TypeError('pipeline must be a MutationPipeline-compatible instance');
        }
        this.#createUuid = createUuid;
        this.#clock = clock;
    }

    /** Public read-only store handle required by bookmark shadow/importer integration. */
    get store() {
        return this.#store;
    }

    /** Shared MutationPipeline used for all repository write sets. */
    get pipeline() {
        return this.#pipeline;
    }

    /** Small nativeTabId -> logicalId map used by live placement; size scales with M live tabs. */
    get liveByNativeTabId() {
        return this.#liveNativeToLogical;
    }

    /** Small logicalId -> Set<nativeTabId> map; size scales with M live tabs, never N logical items. */
    get liveByLogicalId() {
        return this.#liveLogicalToNatives;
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
     * Opens the store, awaits pipeline initialization (including opJournal replay), then loads only the small live-link/session maps and the monotonic outbox sequence watermark.
     */
    async init() {
        if (this.#initPromise) return this.#initPromise;
        this.#initPromise = (async () => {
            if (typeof this.#store.open === 'function') await this.#store.open();
            await this.#pipeline.init();
            await this.#loadStateFromStore();
            this.#initialized = true;
        })();
        this.#initPromise.catch(() => { /* Keep the rejection observable to callers while avoiding unhandled noise. */ });
        return this.#initPromise;
    }

    /** Subscribes to immediate optimistic domain events; returns an idempotent unsubscribe function. */
    onDomainEvent(listener) {
        if (typeof listener !== 'function') throw new TypeError('listener must be a function');
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    /** Clears hot caches and reloads committed sessions/liveLinks/outbox watermarks from IndexedDB. */
    async reloadCacheFromStore() {
        await this.#loadStateFromStore();
    }

    /** Materializes pending journal rows and then reloads hot memory from the committed store. */
    async reconcileFromMaterialized() {
        await this.#pipeline.materializePending();
        await this.#loadStateFromStore();
    }

    /** Serializes repository planning so concurrent async callers read/merge optimistic state deterministically. */
    #withMutationLock(task) {
        const run = this.#mutationTail.then(task, task);
        this.#mutationTail = run.then(() => undefined, () => undefined);
        return run;
    }

    async #ensureStoreConsistent() {
        if (this.#pipeline.getPendingCount() > 0) {
            await this.#pipeline.materializePending();
        }
    }

    async #loadStateFromStore() {
        const [sessions, liveLinks, metaOutbox, outboxRows, journalRows] = await Promise.all([
            this.#store.readAll('sessions'),
            this.#store.readAll('liveLinks'),
            this.#store.read('meta', 'lastOutboxSeq'),
            this.#store.readAll('exportOutbox'),
            this.#store.readAll('opJournal')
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
        const recordOutboxSeq = record => {
            if (Number.isSafeInteger(record?.seq) && record.seq > highestOutboxSeq) highestOutboxSeq = record.seq;
        };
        for (const row of Array.isArray(outboxRows) ? outboxRows : []) recordOutboxSeq(row);
        for (const journalRow of Array.isArray(journalRows) ? journalRows : []) {
            for (const write of Array.isArray(journalRow?.writes) ? journalRow.writes : []) {
                if (write?.store === 'exportOutbox' && write.op === 'put') recordOutboxSeq(write.value);
            }
        }
        this.#nextOutboxSeq = highestOutboxSeq + 1;
    }

    #newPlan() {
        return {
            nodeChanges: new Map(),
            sessionChanges: new Map(),
            liveChanges: new Map(),
            outboxChanges: new Map(),
            summaryUpdates: new Map(),
            summaryInvalidations: new Set(),
            relabeledExistingIds: new Set(),
            nodeEventSpecs: [],
            directEvents: [],
            liveEventLogicalIds: new Set()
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

    #emit(event) {
        const delivered = { ...event, durabilityState: 'pending-journal' };
        for (const listener of [...this.#listeners]) {
            try {
                listener(delivered);
            } catch (error) {
                // Listener failures must not abort a domain mutation after the write set has been accepted.
                console.error('[LogicalRepository] domain event listener failed', error);
            }
        }
    }

    #planNodeEvent(plan, type, logicalId, extra = {}) {
        plan.nodeEventSpecs.push({ type, logicalId, extra });
    }

    async #getPlanNode(plan, logicalId) {
        if (plan.nodeChanges.has(logicalId)) return plan.nodeChanges.get(logicalId);
        const cached = this.#getCachedNode(logicalId);
        if (cached) return cached;
        await this.#ensureStoreConsistent();
        const record = await this.#store.read('nodes', logicalId);
        if (record) this.#cacheNode(record);
        return record ?? null;
    }

    async #getPlanSession(plan, sessionId) {
        if (plan.sessionChanges.has(sessionId)) return plan.sessionChanges.get(sessionId);
        if (this.#sessions.has(sessionId)) return this.#sessions.get(sessionId);
        await this.#ensureStoreConsistent();
        const session = await this.#store.read('sessions', sessionId);
        if (session) this.#sessions.set(sessionId, clone(session));
        return session ?? null;
    }

    async #getPlanLive(plan, nativeTabId) {
        if (plan.liveChanges.has(nativeTabId)) return plan.liveChanges.get(nativeTabId);
        if (this.#liveRecordsByNative.has(nativeTabId)) return this.#liveRecordsByNative.get(nativeTabId);
        await this.#ensureStoreConsistent();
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
            await this.#ensureStoreConsistent();
            old = await this.#store.read('exportOutbox', logicalId);
        }
        if (!old || old.operation === 'delete') old = null;
        let bookmarkId = old?.bookmarkId ?? null;
        if (bookmarkId === null) {
            const shadowLink = await this.#store.getByIndex('shadowLinks', 'byLogicalId', logicalId);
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
            await this.#ensureStoreConsistent();
            old = await this.#store.read('exportOutbox', logicalId);
        }
        if (old && old.operation === 'delete') old = old; // Keep an already coalesced delete record stable if ever re-planned.
        let bookmarkId = old?.bookmarkId ?? null;
        let shadowLink = null;
        if (bookmarkId === null) {
            shadowLink = await this.#store.getByIndex('shadowLinks', 'byLogicalId', logicalId);
            if (shadowLink?.bookmarkId) bookmarkId = shadowLink.bookmarkId;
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
        await this.#ensureStoreConsistent();
        const old = await this.#store.read('exportOutbox', logicalId);
        if (!old) return null;
        const record = clone(old);
        record.seq = undefined;
        record.revision = node.revision;
        if (anchorIntent) {
            record.anchorLogicalId = anchorIntent.anchorLogicalId ?? null;
            record.positionRelation = anchorIntent.positionRelation ?? null;
        }
        plan.outboxChanges.set(logicalId, record);
        return record;
    }

    #finalizeWriteSet(plan) {
        const writes = [];
        for (const [logicalId, value] of plan.nodeChanges) {
            if (value === null) writes.push({ store: 'nodes', key: logicalId, op: 'delete' });
            else writes.push({ store: 'nodes', key: logicalId, op: 'put', value: clone(value) });
        }
        for (const [sessionId, value] of plan.sessionChanges) {
            if (value !== null) writes.push({ store: 'sessions', key: sessionId, op: 'put', value: clone(value) });
        }
        for (const [nativeTabId, value] of plan.liveChanges) {
            if (value === null) writes.push({ store: 'liveLinks', key: nativeTabId, op: 'delete' });
            else writes.push({ store: 'liveLinks', key: nativeTabId, op: 'put', value: clone(value) });
        }
        let highestOutboxSeq = null;
        for (const [logicalId, value] of plan.outboxChanges) {
            if (value === null) {
                writes.push({ store: 'exportOutbox', key: logicalId, op: 'delete' });
                continue;
            }
            const seq = this.#nextOutboxSeq;
            this.#nextOutboxSeq += 1;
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
        return writes;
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

    #emitPlanEvents(plan) {
        const emittedNodeIds = new Set();
        for (const spec of plan.nodeEventSpecs) {
            const finalNode = plan.nodeChanges.has(spec.logicalId) ? plan.nodeChanges.get(spec.logicalId) : null;
            if (spec.type === 'node-delete') {
                const { deletedNode, ...deleteExtra } = spec.extra;
                const oldNode = deletedNode ?? null;
                this.#emit({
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
            if (!finalNode) continue;
            const { deletedNode: _deletedNode, ...extra } = spec.extra;
            this.#emit({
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
            if (emittedNodeIds.has(logicalId)) continue;
            const finalNode = plan.nodeChanges.get(logicalId);
            if (!finalNode) continue;
            this.#emit({
                type: 'node-upsert',
                logicalId,
                sessionId: finalNode.sessionId,
                revision: finalNode.revision,
                node: clone(finalNode),
                relabelOnly: true
            });
        }
        for (const [sessionId, session] of plan.sessionChanges) {
            if (!session) continue;
            this.#emit({
                type: 'session-meta',
                sessionId,
                session: clone(session),
                revision: session.revision
            });
        }
        for (const logicalId of plan.liveEventLogicalIds) {
            const node = plan.nodeChanges.get(logicalId) ?? this.#getCachedNode(logicalId);
            this.#emit({
                type: 'live-change',
                logicalId,
                sessionId: node?.sessionId ?? null,
                liveTabIds: this.#liveTabIdsFor(logicalId),
                revision: node?.revision ?? 0
            });
        }
        for (const event of plan.directEvents) this.#emit(event);
    }

    #wrapReceipt(raw, value) {
        const durable = raw.durable.catch(async error => {
            // A failed journal commit leaves optimistic cache changes uncommitted; reload committed state before rethrowing.
            if (!this.#recoveryPromise) {
                this.#recoveryPromise = this.#loadStateFromStore().finally(() => { this.#recoveryPromise = null; });
            }
            try { await this.#recoveryPromise; } catch (recoveryError) {
                console.error('[LogicalRepository] cache recovery after journal failure failed', recoveryError);
            }
            throw error;
        });
        return {
            seq: raw.seq,
            value: value === undefined ? undefined : clone(value),
            durable,
            materialized: raw.materialized
        };
    }

    #commitPlan(plan, { value = undefined, strict = false } = {}) {
        const writes = this.#finalizeWriteSet(plan);
        if (writes.length === 0) return makeNoopReceipt(value);
        // Forward strict only when requested so a shared pipeline's strictByDefault option remains effective for repository writes.
        const raw = strict
            ? this.#pipeline.enqueueWrites(writes, { strict: true })
            : this.#pipeline.enqueueWrites(writes);
        this.#applyPlanToCaches(plan);
        this.#emitPlanEvents(plan);
        return this.#wrapReceipt(raw, value);
    }

    #cacheStoreNode(record) {
        if (record) this.#cacheNode(record);
        return record ? clone(record) : null;
    }

    async getNode(logicalId) {
        assertNonEmptyString(logicalId, 'logicalId');
        const cached = this.#getCachedNode(logicalId);
        if (cached) return clone(cached);
        await this.#ensureStoreConsistent();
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
            await this.#ensureStoreConsistent();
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
        await this.#ensureStoreConsistent();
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

    async getContainerPage(containerId, { afterLabel = null, beforeLabel = null, limit = 100 } = {}) {
        assertNonEmptyString(containerId, 'containerId');
        await this.#ensureStoreConsistent();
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
        await this.#ensureStoreConsistent();
        const found = await this.#queryAdjacent(containerId, label, direction, excludeLogicalIds);
        if (found) this.#cacheNode(found);
        return found ? clone(found) : null;
    }

    async getFirstContainerItem(containerId) {
        assertNonEmptyString(containerId, 'containerId');
        await this.#ensureStoreConsistent();
        const page = await this.#store.queryContainerPage(containerId, { limit: 1 });
        const first = page.items[0];
        if (!first) return null;
        this.#cacheNode(first);
        return clone(first);
    }

    async #getLastInContainer(containerId, excludeLogicalIds = new Set()) {
        await this.#ensureStoreConsistent();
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
        await this.#ensureStoreConsistent();
        const movingCount = movingIdsOrdered.length;
        if (movingCount === 0) return { assignments: new Map(), relabeledIds: new Set() };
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
            await this.#ensureStoreConsistent();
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
        await this.#ensureStoreConsistent();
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
        await this.#ensureStoreConsistent();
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
        while (queue.length > 0) {
            const containerId = queue.shift();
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
        for (const nativeTabId of nativeIds) {
            const current = plan.liveChanges.has(nativeTabId)
                ? plan.liveChanges.get(nativeTabId)
                : this.#liveRecordsByNative.get(nativeTabId);
            if (!current || current.sessionId === newSessionId) continue;
            const updated = clone(current);
            updated.sessionId = newSessionId;
            updated.updatedAt = this.#clock();
            plan.liveChanges.set(nativeTabId, updated);
            plan.liveEventLogicalIds.add(logicalId);
        }
    }

    #removeLiveLinksForLogical(plan, logicalId) {
        const nativeIds = new Set(this.#liveLogicalToNatives.get(logicalId) ?? []);
        for (const [nativeTabId, link] of plan.liveChanges) {
            if (link?.logicalId === logicalId) nativeIds.add(nativeTabId);
        }
        for (const [nativeTabId, link] of this.#liveRecordsByNative) {
            if (link.logicalId === logicalId) nativeIds.add(nativeTabId);
        }
        if (nativeIds.size === 0) return;
        for (const nativeTabId of nativeIds) {
            const current = plan.liveChanges.has(nativeTabId)
                ? plan.liveChanges.get(nativeTabId)
                : this.#liveRecordsByNative.get(nativeTabId);
            if (!current || current.logicalId !== logicalId) continue;
            plan.liveChanges.set(nativeTabId, null);
            plan.liveEventLogicalIds.add(logicalId);
        }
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
        this.#removeLiveLinksForLogical(plan, current.logicalId);
        plan.nodeChanges.set(current.logicalId, null);
        plan.summaryInvalidations.add(current.containerId);
        this.#planNodeEvent(plan, 'node-delete', current.logicalId, {
            sessionId: current.sessionId,
            revision: newRevision,
            nodeKind: current.kind,
            deletedNode: clone(current)
        });
        return mapping;
    }

    async createSession({ name } = {}) {
        assertString(name, 'name');
        return this.#withMutationLock(async () => {
            const sessionId = assertNonEmptyString(this.#createUuid(), 'createUuid()');
            if (this.#sessions.has(sessionId)) throw new Error(`Session already exists: ${sessionId}`);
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
            await this.#ensureStoreConsistent();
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

    async #createNode(kind, { sessionId, containerId, url, title, name, color, anchorLogicalId = null, relation = 'after' }) {
        assertNonEmptyString(sessionId, 'sessionId');
        assertNonEmptyString(containerId, 'containerId');
        if (anchorLogicalId !== null && anchorLogicalId !== undefined) assertNonEmptyString(anchorLogicalId, 'anchorLogicalId');
        const effectiveRelation = anchorLogicalId ? assertRelation(relation) : null;
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const session = await this.#getPlanSession(plan, sessionId);
            if (!session) throw new Error(`Session not found: ${sessionId}`);
            const container = await this.#validateContainerForSession(plan, sessionId, containerId);
            const wasEmpty = container.isRoot
                ? (session.rootItemCount ?? 0) === 0
                : (container.group.childCount ?? 0) === 0;
            const logicalId = assertNonEmptyString(this.#createUuid(), 'createUuid()');
            if (this.#sessions.has(logicalId) || plan.nodeChanges.has(logicalId)) {
                throw new Error(`Generated logicalId collides with an existing entity: ${logicalId}`);
            }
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
            this.#planNodeEvent(plan, 'node-upsert', logicalId);
            return this.#commitPlan(plan, { value: node });
        });
    }

    async createTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' } = {}) {
        assertString(url, 'url');
        assertString(title, 'title');
        return this.#createNode('tab', { sessionId, containerId, url, title, anchorLogicalId, relation });
    }

    async createGroup({ sessionId, containerId, name, color = 'grey', anchorLogicalId = null, relation = 'after' } = {}) {
        assertString(name, 'name');
        assertString(color, 'color');
        return this.#createNode('group', { sessionId, containerId, name, color, anchorLogicalId, relation });
    }

    async #isSingleMoveNoop(plan, node, targetContainerId, targetSessionId, position, movingSet) {
        if (node.containerId !== targetContainerId || node.sessionId !== targetSessionId) return false;
        await this.#ensureStoreConsistent();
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
            await this.#ensureStoreConsistent();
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
            await this.#ensureStoreConsistent();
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
            const nativeIds = this.#liveLogicalToNatives.get(logicalId);
            if (nativeIds) {
                for (const nativeTabId of nativeIds) {
                    const currentLink = await this.#getPlanLive(plan, nativeTabId);
                    if (!currentLink) continue;
                    const updatedLink = clone(currentLink);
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
            await this.#ensureStoreConsistent();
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

    async attachLive(nativeTabSnapshot, logicalId) {
        assertNonEmptyString(logicalId, 'logicalId');
        const snapshot = this.#normalizeNativeSnapshot(nativeTabSnapshot);
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            const node = await this.#getPlanNode(plan, logicalId);
            if (!node) throw new Error(`Logical node not found: ${logicalId}`);
            const existing = await this.#getPlanLive(plan, snapshot.nativeTabId);
            const link = {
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
                unmountPending: false,
                updatedAt: this.#clock()
            };
            plan.liveChanges.set(link.nativeTabId, link);
            plan.liveEventLogicalIds.add(logicalId);
            if (existing && existing.logicalId !== logicalId) plan.liveEventLogicalIds.add(existing.logicalId);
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
            plan.liveChanges.set(nativeTabId, null);
            plan.liveEventLogicalIds.add(existing.logicalId);
            return this.#commitPlan(plan, { value: existing.logicalId });
        });
    }

    async replaceLiveLinks(links) {
        if (!Array.isArray(links)) throw new TypeError('links must be an array');
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            await this.#ensureStoreConsistent();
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
                    unmountPending: Boolean(input.unmountPending),
                    updatedAt: input.updatedAt ?? this.#clock()
                };
                desired.set(link.nativeTabId, link);
            }
            for (const [nativeTabId, oldLink] of this.#liveRecordsByNative) {
                if (desired.has(nativeTabId)) continue;
                plan.liveChanges.set(nativeTabId, null);
                plan.liveEventLogicalIds.add(oldLink.logicalId);
            }
            for (const [nativeTabId, link] of desired) {
                const oldLink = this.#liveRecordsByNative.get(nativeTabId);
                plan.liveChanges.set(nativeTabId, link);
                plan.liveEventLogicalIds.add(link.logicalId);
                if (oldLink && oldLink.logicalId !== link.logicalId) plan.liveEventLogicalIds.add(oldLink.logicalId);
            }
            return this.#commitPlan(plan);
        });
    }

    async setLastActiveLogical(sessionId, logicalId) {
        assertNonEmptyString(sessionId, 'sessionId');
        assertNonEmptyString(logicalId, 'logicalId');
        return this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            await this.#ensureStoreConsistent();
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
            await this.#ensureStoreConsistent();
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
            await this.#ensureStoreConsistent();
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

    async materializePending() {
        await this.#pipeline.materializePending();
    }

    /** Resolves only after the journal write set materialized; never creates or newly dirties outbox rows. */
    async applyExternalTabMetadata(logicalId, { title, url } = {}) {
        assertNonEmptyString(logicalId, 'logicalId');
        if (title !== undefined) assertString(title, 'title');
        if (url !== undefined) assertString(url, 'url');
        const receipt = await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            await this.#ensureStoreConsistent();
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
                    updatedLink.lastPersistedUrl = updated.url ?? '';
                    updatedLink.lastPersistedTitle = updated.title ?? '';
                    updatedLink.updatedAt = this.#clock();
                    plan.liveChanges.set(nativeTabId, updatedLink);
                }
            }
            this.#planNodeEvent(plan, 'node-upsert', logicalId);
            return this.#commitPlan(plan);
        });
        if (receipt) await receipt.materialized;
        else await this.#pipeline.materializePending();
    }

    async applyExternalGroupMetadata(logicalId, { name, color } = {}) {
        assertNonEmptyString(logicalId, 'logicalId');
        if (name !== undefined) assertString(name, 'name');
        if (color !== undefined) assertString(color, 'color');
        const receipt = await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            await this.#ensureStoreConsistent();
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
        if (receipt) await receipt.materialized;
        else await this.#pipeline.materializePending();
    }

    async applyExternalMove(logicalId, targetContainerId, { anchorLogicalId = null, relation = 'after' } = {}) {
        assertNonEmptyString(logicalId, 'logicalId');
        assertNonEmptyString(targetContainerId, 'targetContainerId');
        const effectivePosition = anchorLogicalId === null || anchorLogicalId === undefined
            ? { endOfContainer: true }
            : { anchorLogicalId, relation: assertRelation(relation) };
        const receipt = await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            await this.#ensureStoreConsistent();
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
        await receipt.materialized;
    }

    async applyExternalContainerOrder(containerId, orderedLogicalIds) {
        assertNonEmptyString(containerId, 'containerId');
        if (!Array.isArray(orderedLogicalIds)) throw new TypeError('orderedLogicalIds must be an array');
        for (const id of orderedLogicalIds) assertNonEmptyString(id, 'orderedLogicalIds[]');
        if (new Set(orderedLogicalIds).size !== orderedLogicalIds.length) {
            throw new TypeError('orderedLogicalIds must be unique');
        }
        const receipt = await this.#withMutationLock(async () => {
            const plan = this.#newPlan();
            await this.#ensureStoreConsistent();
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
                plan.relabeledExistingIds.add(logicalId);
            }
            plan.summaryInvalidations.add(containerId);
            return this.#commitPlan(plan);
        });
        await receipt.materialized;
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
            const logicalId = assertNonEmptyString(this.#createUuid(), 'createUuid()');
            if (this.#sessions.has(logicalId) || plan.nodeChanges.has(logicalId)) {
                throw new Error(`Generated logicalId collides with an existing entity: ${logicalId}`);
            }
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
        await receipt.materialized;
        if (receipt.value) return clone(receipt.value);
        // A no-op should not occur for a fresh UUID, but keep the contract total if a custom factory fails to allocate.
        return null;
    }

    async importBookmarkPlan(plan) {
        validateBookmarkImportPlan(plan);
        if (this.#adminImportActive) throw new Error('Another importBookmarkPlan operation is already in progress');
        this.#adminImportActive = true;
        try {
            return await this.#withMutationLock(async () => {
                // Drain earlier journal work before direct administrative writes so old materialization cannot overwrite the imported session.
                await this.#pipeline.materializePending();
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
                // Remove any partial prior import for this sessionId first: nodes/liveLinks via bySessionId, then the session key.
                const existingNodes = await this.#store.getAllByIndex('nodes', 'bySessionId', sessionId);
                const existingLiveLinks = await this.#store.getAllByIndex('liveLinks', 'bySessionId', sessionId);
                await this.#store.runTransaction(['sessions'], 'readwrite', tx => {
                    tx.delete('sessions', sessionId);
                });
                for (let offset = 0; offset < existingNodes.length; offset += ADMIN_IMPORT_BATCH_SIZE) {
                    const chunk = existingNodes.slice(offset, offset + ADMIN_IMPORT_BATCH_SIZE);
                    await this.#store.runTransaction(['nodes'], 'readwrite', tx => {
                        for (const record of chunk) tx.delete('nodes', record.logicalId);
                    });
                }
                for (let offset = 0; offset < existingLiveLinks.length; offset += ADMIN_IMPORT_BATCH_SIZE) {
                    const chunk = existingLiveLinks.slice(offset, offset + ADMIN_IMPORT_BATCH_SIZE);
                    await this.#store.runTransaction(['liveLinks'], 'readwrite', tx => {
                        for (const link of chunk) tx.delete('liveLinks', link.nativeTabId);
                    });
                    for (const link of chunk) this.#removeLiveRecordInMemory(link.nativeTabId);
                }
                const records = [
                    { store: 'sessions', value: sessionRecord },
                    ...importedGroups.map(value => ({ store: 'nodes', value })),
                    ...importedTabs.map(value => ({ store: 'nodes', value }))
                ];
                try {
                    for (let offset = 0; offset < records.length; offset += ADMIN_IMPORT_BATCH_SIZE) {
                        const chunk = records.slice(offset, offset + ADMIN_IMPORT_BATCH_SIZE);
                        await this.#store.runTransaction(['sessions', 'nodes'], 'readwrite', tx => {
                            for (const record of chunk) tx.put(record.store, record.value);
                        });
                    }
                } catch (error) {
                    // Leave memory consistent with the incomplete direct write; a retry cleans the partial store rows first.
                    this.#nodeCache.clear();
                    this.#containerSummaries.clear();
                    this.#sessions.delete(sessionId);
                    throw error;
                }
                this.#nodeCache.clear();
                this.#containerSummaries.clear();
                this.#sessions.set(sessionId, clone(sessionRecord));
                return { sessionId, nodeCount: importedGroups.length + importedTabs.length };
            });
        } finally {
            this.#adminImportActive = false;
        }
    }
}

export default LogicalRepository;

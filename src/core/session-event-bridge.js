// SessionEventBridge translates LogicalRepository domain events into bounded, per-window LOGICAL_NODES_CHANGED deltas and answers the paged runtime queries from handoff Section 12.
// It never sends full N-item sessions: repository events already carry only the changed node/link records, and query handlers cap page sizes and batch primary-key reads.

import { MAX_LABEL } from './order-labels.js';

const MAX_LOGICAL_ITEMS_BATCH = 500;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGE_SIZE = 200;
const MESSAGE_TYPES = Object.freeze({
    LOGICAL_NODES_CHANGED: 'LOGICAL_NODES_CHANGED',
    SESSION_META: 'SESSION_META',
    SESSIONS_LIST_CHANGED: 'SESSIONS_LIST_CHANGED',
    HISTORY_UPDATED: 'HISTORY_UPDATED'
});
// Above this many changed row records in one committed action, publish one O(1) invalidation message
// (with the new sync token) instead of serializing the whole row batch to each bound sidebar.
const DEFAULT_BULK_DELTA_THRESHOLD = 64;

const clone = value => (value === undefined ? undefined : structuredClone(value));

const validatePositiveInteger = (value, label) => {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${label} must be a positive safe integer`);
    return value;
};

const summarizeSessionMeta = session => {
    if (!session) return null;
    return {
        name: session.name ?? '',
        lastActiveLogicalId: session.lastActiveLogicalId ?? null,
        logicalTabCount: Number.isSafeInteger(session.logicalTabCount) ? session.logicalTabCount : 0
    };
};

const summarizeSessionRecord = session => ({
    sessionId: session.sessionId,
    name: session.name,
    lastActiveLogicalId: session.lastActiveLogicalId ?? null,
    logicalTabCount: Number.isSafeInteger(session.logicalTabCount) ? session.logicalTabCount : 0,
    rootItemCount: Number.isSafeInteger(session.rootItemCount) ? session.rootItemCount : 0
});

const summarizeSessionListEntry = session => ({
    sessionId: session.sessionId,
    name: session.name,
    lastActiveLogicalId: session.lastActiveLogicalId ?? null,
    logicalTabCount: Number.isSafeInteger(session.logicalTabCount) ? session.logicalTabCount : 0
});

const normalizeMaxPageSize = value => {
    // Section 12 pages must stay bounded regardless of a caller-supplied cap: clamp to [1, 200] while preserving smaller custom caps.
    // The explicit finite check separates non-numeric fallback (200) from zero/fractional inputs, which clamp to 1 rather than falling back to 200.
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_MAX_PAGE_SIZE;
    return Math.min(DEFAULT_MAX_PAGE_SIZE, Math.max(1, Math.floor(n)));
};

export class SessionEventBridge {
    constructor({
        repository = null,
        // Recommended for live updates: getWindowToSession: () => sessionService.windowToSession.
        // For convenience a plain object or Map is also accepted and wrapped in a snapshot-returning function.
        getWindowToSession = () => ({}),
        sendMessage = async () => undefined,
        maxPageSize = DEFAULT_MAX_PAGE_SIZE,
        maxItemsPerCall = MAX_LOGICAL_ITEMS_BATCH,
        bulkDeltaThreshold = DEFAULT_BULK_DELTA_THRESHOLD,
        chrome = null
    } = {}) {
        if (!repository || typeof repository.onDomainEvent !== 'function') {
            throw new TypeError('SessionEventBridge requires a LogicalRepository-compatible repository');
        }
        if (typeof getWindowToSession === 'function') {
            this.getWindowToSession = getWindowToSession;
        } else if (getWindowToSession instanceof Map || (getWindowToSession && typeof getWindowToSession === 'object')) {
            this.getWindowToSession = () => getWindowToSession;
        } else {
            throw new TypeError('getWindowToSession must be a function, Map, or plain object');
        }
        if (typeof sendMessage !== 'function') throw new TypeError('sendMessage must be a function');
        this.repository = repository;
        this.sendMessage = sendMessage;
        this.chrome = chrome && typeof chrome === 'object' ? chrome : null;
        this.maxPageSize = normalizeMaxPageSize(maxPageSize);
        this.maxItemsPerCall = Math.min(MAX_LOGICAL_ITEMS_BATCH, validatePositiveInteger(maxItemsPerCall, 'maxItemsPerCall'));
        this.bulkDeltaThreshold = Math.max(1, validatePositiveInteger(bulkDeltaThreshold, 'bulkDeltaThreshold'));
        this.unsubscribe = null;
        // Repository events from one committed action share actionSeq; buffer them until the final
        // actionComplete event so the sidebar receives one complete delta batch instead of a message storm.
        this.pendingActionEvents = new Map();
    }

    /** Subscribes to repository domain events until stop() is called; repeated start() calls are idempotent. */
    start() {
        if (typeof this.unsubscribe === 'function') return this;
        this.unsubscribe = this.repository.onDomainEvent(event => {
            try {
                this.handleDomainEvent(event);
            } catch (error) {
                console.error('[SessionEventBridge] Domain event dispatch failed', error);
            }
        });
        return this;
    }

    /** Removes the repository domain event subscription cleanly. */
    stop() {
        if (typeof this.unsubscribe === 'function') {
            try {
                this.unsubscribe();
            } catch (error) {
                console.warn('[SessionEventBridge] Unsubscribe failed', error);
            }
        }
        this.unsubscribe = null;
    }

    get isStarted() {
        return typeof this.unsubscribe === 'function';
    }

    /**
     * Buffers repository events carrying actionSeq until the final actionComplete event, then dispatches
     * one complete LOGICAL_NODES_CHANGED batch per bound window. Direct callers without actionSeq receive
     * synchronous legacy dispatch from the same accumulator path.
     */
    handleDomainEvent(event) {
        if (!event || typeof event !== 'object') return;
        if (!Number.isSafeInteger(event.actionSeq)) {
            this.#dispatchEventGroup([event]);
            return;
        }
        let pending = this.pendingActionEvents.get(event.actionSeq);
        if (!pending) {
            pending = { events: [], flushScheduled: false };
            this.pendingActionEvents.set(event.actionSeq, pending);
        }
        pending.events.push(event);
        if (event.actionComplete === true) {
            this.pendingActionEvents.delete(event.actionSeq);
            this.#dispatchEventGroup(pending.events);
            return;
        }
        if (!pending.flushScheduled) {
            pending.flushScheduled = true;
            const schedule = typeof queueMicrotask === 'function'
                ? queueMicrotask
                : callback => Promise.resolve().then(callback);
            schedule(() => {
                const current = this.pendingActionEvents.get(event.actionSeq);
                if (!current || current !== pending) return;
                this.pendingActionEvents.delete(event.actionSeq);
                this.#dispatchEventGroup(pending.events);
            });
        }
    }

    #createDeltaAccumulator(sessionId, explicitWindowId = null) {
        return {
            sessionId: sessionId ?? null,
            explicitWindowId: explicitWindowId ?? null,
            previousSessionId: null,
            crossSessionMoveOut: false,
            durabilityState: 'committed',
            corrective: false,
            sessionDeleted: false,
            syncToken: null,
            upserts: new Map(),
            moved: new Map(),
            deleted: new Map(),
            liveChanges: new Map(),
            activeLogicalId: null,
            sessionMeta: null
        };
    }

    #accumulateDelta(accumulator, delta) {
        accumulator.durabilityState = delta.durabilityState ?? 'committed';
        accumulator.corrective = accumulator.corrective || Boolean(delta.corrective);
        if (delta.sessionDeleted === true) accumulator.sessionDeleted = true;
        if (typeof delta.workerEpoch === 'string' && Number.isSafeInteger(delta.sessionSeq)) {
            accumulator.syncToken = { workerEpoch: delta.workerEpoch, sessionSeq: delta.sessionSeq };
        }
        for (const node of delta.upserts ?? []) {
            if (!node || typeof node.logicalId !== 'string' || accumulator.deleted.has(node.logicalId)) continue;
            accumulator.upserts.set(node.logicalId, clone(node));
        }
        for (const move of delta.moved ?? []) {
            if (!move || typeof move.logicalId !== 'string' || accumulator.deleted.has(move.logicalId)) continue;
            accumulator.moved.set(move.logicalId, clone(move));
        }
        for (const deleted of delta.deleted ?? []) {
            if (!deleted || typeof deleted.logicalId !== 'string') continue;
            accumulator.deleted.set(deleted.logicalId, clone(deleted));
            // A node deleted in this committed batch must not also resurrect as an upsert or move in the same message.
            accumulator.upserts.delete(deleted.logicalId);
            accumulator.moved.delete(deleted.logicalId);
        }
        for (const entry of delta.liveChanges ?? []) {
            if (!entry || typeof entry.logicalId !== 'string') continue;
            accumulator.liveChanges.set(entry.logicalId, clone(entry));
        }
        if (delta.sessionMeta && typeof delta.sessionMeta === 'object') {
            accumulator.sessionMeta = { ...(accumulator.sessionMeta ?? {}), ...clone(delta.sessionMeta) };
        }
        if (typeof delta.activeLogicalId === 'string' && delta.activeLogicalId.length > 0) {
            accumulator.activeLogicalId = delta.activeLogicalId;
        }
    }

    /**
     * Groups all deltas of one committed action per session (and explicit window) so a single sidebar
     * applyDelta call observes the complete batch: child delete plus ancestor group counter upsert plus
     * session meta, or destination move plus source removal for cross-session moves.
     */
    #dispatchEventGroup(events) {
        const accumulators = new Map();
        let batchActionSeq = null;
        const getAccumulator = (sessionId, explicitWindowId = null, previousSessionId = null) => {
            const key = `${sessionId ?? ''}|${explicitWindowId ?? ''}`;
            let accumulator = accumulators.get(key);
            if (!accumulator) {
                accumulator = this.#createDeltaAccumulator(sessionId, explicitWindowId);
                accumulators.set(key, accumulator);
            }
            if (previousSessionId && !accumulator.previousSessionId) accumulator.previousSessionId = previousSessionId;
            return accumulator;
        };
        for (const event of events) {
            if (batchActionSeq === null && Number.isSafeInteger(event.actionSeq)) batchActionSeq = event.actionSeq;
            const delta = this.#buildDelta(event);
            if (!delta) continue;
            const destination = getAccumulator(delta.sessionId, delta.explicitWindowId);
            this.#accumulateDelta(destination, delta);
            // Cross-session node-move: source-session windows need an explicit removal alongside any
            // source-session counter/meta events from the same committed plan.
            if (delta.crossSessionMoveOut) {
                const source = getAccumulator(delta.previousSessionId, null, delta.previousSessionId);
                source.deleted.set(delta.crossSessionMoveOut.logicalId, clone(delta.crossSessionMoveOut));
                source.upserts.delete(delta.crossSessionMoveOut.logicalId);
                source.moved.delete(delta.crossSessionMoveOut.logicalId);
                source.crossSessionMoveOut = true;
                source.durabilityState = delta.durabilityState ?? 'committed';
                source.corrective = source.corrective || Boolean(delta.corrective);
                if (typeof delta.previousWorkerEpoch === 'string' && Number.isSafeInteger(delta.previousSessionSeq)) {
                    source.syncToken = { workerEpoch: delta.previousWorkerEpoch, sessionSeq: delta.previousSessionSeq };
                }
            }
        }
        for (const accumulator of accumulators.values()) {
            const targets = this.#targetWindowsFor(accumulator.sessionId, accumulator.explicitWindowId);
            if (targets.length === 0) continue;
            const changeCount = accumulator.upserts.size + accumulator.moved.size
                + accumulator.deleted.size + accumulator.liveChanges.size;
            const bulkInvalidation = changeCount >= this.bulkDeltaThreshold;
            for (const windowId of targets) {
                const message = {
                    type: MESSAGE_TYPES.LOGICAL_NODES_CHANGED,
                    windowId,
                    sessionId: accumulator.sessionId,
                    upserts: bulkInvalidation ? [] : [...accumulator.upserts.values()].map(clone),
                    moved: bulkInvalidation ? [] : [...accumulator.moved.values()].map(clone),
                    deleted: bulkInvalidation ? [] : [...accumulator.deleted.values()].map(clone),
                    liveChanges: bulkInvalidation ? [] : [...accumulator.liveChanges.values()].map(entry => ({ ...clone(entry), windowId })),
                    activeLogicalId: accumulator.activeLogicalId ?? null,
                    sessionMeta: clone(accumulator.sessionMeta) ?? null,
                    durabilityState: accumulator.durabilityState,
                    // Repository rollback corrections are authoritative committed deltas; B3 uses this flag alongside durabilityState.
                    corrective: accumulator.corrective,
                    ...(bulkInvalidation ? { invalidation: true } : {}),
                    ...(accumulator.sessionDeleted ? { sessionDeleted: true } : {}),
                    ...(accumulator.syncToken
                        ? { workerEpoch: accumulator.syncToken.workerEpoch, sessionSeq: accumulator.syncToken.sessionSeq }
                        : {}),
                    ...(batchActionSeq !== null ? { actionSeq: batchActionSeq } : {}),
                    ...(accumulator.crossSessionMoveOut ? { crossSessionMoveOut: true } : {})
                };
                this.#dispatch(message);
            }
        }
    }

    /** Sends a bounded SESSION_META summary to the newly bound window. */
    async sessionBound(windowId, sessionId) {
        const numeric = Number(windowId);
        const targetWindowId = Number.isSafeInteger(numeric) ? numeric : windowId;
        let sessionMeta = null;
        try {
            const session = await this.repository.getSession(sessionId);
            if (session) sessionMeta = summarizeSessionRecord(session);
        } catch (error) {
            console.warn('[SessionEventBridge] Failed to read bound session metadata', error);
        }
        await this.#dispatchAsync({
            type: MESSAGE_TYPES.SESSION_META,
            windowId: targetWindowId,
            sessionId,
            sessionMeta
        });
    }

    /** Sends the bounded session summary list (ids, names, counts, lastActiveLogicalId) without any logical tab arrays. */
    async notifySessionListChanged() {
        let sessions;
        try {
            const listed = await this.repository.listSessions();
            if (!Array.isArray(listed)) {
                console.warn('[SessionEventBridge] Session list is unavailable; keeping the prior sidebar list');
                return;
            }
            sessions = listed.map(summarizeSessionListEntry);
        } catch (error) {
            // Never broadcast an empty list on a transient repository failure: that would erase the user's prior sidebar list.
            console.warn('[SessionEventBridge] Failed to list sessions', error);
            return;
        }
        await this.#dispatchAsync({
            type: MESSAGE_TYPES.SESSIONS_LIST_CHANGED,
            sessions
        });
    }

    /** Broadcasts that workspace history/favorites selectors should reload their bounded persisted lists. */
    async notifyHistoryUpdated() {
        await this.#dispatchAsync({ type: MESSAGE_TYPES.HISTORY_UPDATED });
    }

    /** Handles the exact runtime queries from handoff Section 12 and returns null for unrecognized message types so callers can delegate. */
    async handleMessage(message) {
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') return null;
        switch (message.type) {
            case 'GET_SESSION_META':
                return this.#handleGetSessionMeta(message);
            case 'GET_SESSION_SYNC':
                return this.#handleGetSessionSync(message);
            case 'GET_CONTAINER_PAGE':
                return this.#handleGetContainerPage(message);
            case 'GET_LOGICAL_ITEMS':
                return this.#handleGetLogicalItems(message);
            case 'GET_SESSIONS_LIST':
                return this.#handleGetSessionsList();
            default:
                return null;
        }
    }

    #readWindowToSession() {
        let raw;
        try {
            raw = this.getWindowToSession();
        } catch (error) {
            console.warn('[SessionEventBridge] getWindowToSession failed', error);
            return {};
        }
        if (!raw) return {};
        if (raw instanceof Map) {
            const result = {};
            for (const [key, value] of raw.entries()) result[String(key)] = value;
            return result;
        }
        return typeof raw === 'object' ? raw : {};
    }

    #targetWindowsFor(sessionId, explicitWindowId = null) {
        const map = this.#readWindowToSession();
        if (explicitWindowId !== undefined && explicitWindowId !== null) {
            const key = String(explicitWindowId);
            if (!sessionId || map[key] === sessionId) {
                const numeric = Number(explicitWindowId);
                return [Number.isSafeInteger(numeric) ? numeric : explicitWindowId];
            }
            return [];
        }
        if (!sessionId) return [];
        const targets = [];
        for (const [key, boundSessionId] of Object.entries(map)) {
            if (boundSessionId !== sessionId) continue;
            const numeric = Number(key);
            targets.push(Number.isSafeInteger(numeric) ? numeric : key);
        }
        return targets;
    }

    #buildDelta(event) {
        const type = event.type;
        const sessionId = event.sessionId ?? event.session?.sessionId ?? event.node?.sessionId ?? null;
        const durabilityState = event.durabilityState ?? 'committed';
        // All repository events are emitted only after their primary transaction committed; corrective support remains forward-compatible for explicit trusted producers.
        // normalize absent or non-boolean markers to false so every LOGICAL_NODES_CHANGED delta keeps the same explicit corrective field.
        const corrective = Boolean(event.corrective);
        const base = {
            sessionId,
            explicitWindowId: event.windowId ?? null,
            previousSessionId: null,
            crossSessionMoveOut: null,
            durabilityState,
            corrective,
            sessionDeleted: false,
            workerEpoch: typeof event.workerEpoch === 'string' ? event.workerEpoch : null,
            sessionSeq: Number.isSafeInteger(event.sessionSeq) ? event.sessionSeq : null,
            previousWorkerEpoch: typeof event.previousWorkerEpoch === 'string' ? event.previousWorkerEpoch : null,
            previousSessionSeq: Number.isSafeInteger(event.previousSessionSeq) ? event.previousSessionSeq : null,
            upserts: [],
            moved: [],
            deleted: [],
            liveChanges: [],
            activeLogicalId: null,
            sessionMeta: null
        };
        switch (type) {
            case 'node-upsert': {
                if (!event.node) return null;
                base.upserts = [event.node];
                return base;
            }
            case 'node-move': {
                const revision = event.revision ?? event.node?.revision ?? 0;
                base.moved = [{
                    logicalId: event.logicalId,
                    containerId: event.node?.containerId ?? event.containerId ?? event.targetContainerId ?? null,
                    anchorLogicalId: event.anchorLogicalId ?? null,
                    relation: event.relation ?? null,
                    revision
                }];
                const previousSessionId = event.previousSessionId ?? null;
                if (previousSessionId && previousSessionId !== sessionId) {
                    base.previousSessionId = previousSessionId;
                    base.crossSessionMoveOut = { logicalId: event.logicalId, revision };
                    // The destination sidebar may not have loaded this row before the move, so include the updated node as an upsert.
                    if (event.node) base.upserts = [event.node];
                }
                return base;
            }
            case 'node-delete': {
                base.deleted = [{
                    logicalId: event.logicalId,
                    revision: event.revision ?? 0
                }];
                return base;
            }
            case 'live-change': {
                base.liveChanges = [{
                    logicalId: event.logicalId,
                    liveTabIds: Array.isArray(event.liveTabIds) ? [...event.liveTabIds] : [],
                    revision: event.revision ?? 0
                }];
                return base;
            }
            case 'active-changed': {
                base.activeLogicalId = event.activeLogicalId ?? event.lastActiveLogicalId ?? event.session?.lastActiveLogicalId ?? null;
                base.sessionMeta = summarizeSessionMeta(event.session);
                return base;
            }
            case 'session-meta': {
                base.sessionMeta = summarizeSessionMeta(event.session);
                return base;
            }
            case 'session-delete': {
                base.sessionDeleted = true;
                return base;
            }
            default:
                return null;
        }
    }

    #dispatch(message) {
        try {
            const result = this.sendMessage(message);
            if (result && typeof result.catch === 'function') {
                // Runtime sendMessage rejects when no extension listener is open; that is an expected non-fatal condition.
                result.catch(() => {});
            }
        } catch (error) {
            console.warn('[SessionEventBridge] Message send failed', error);
        }
    }

    async #dispatchAsync(message) {
        try {
            await this.sendMessage(message);
        } catch {
            // No runtime listener is an expected condition and must not break session operations.
        }
    }

    async #handleGetSessionMeta(message) {
        if (message.windowId === undefined || message.windowId === null) return null;
        const map = this.#readWindowToSession();
        const sessionId = map[String(message.windowId)];
        if (!sessionId) return null;
        // Capture the baseline token before the first await so metadata can never be returned with a newer token;
        // an older baseline is safe because a following delta replays, while a newer token would suppress that delta.
        const syncToken = typeof this.repository.getSessionSyncToken === 'function'
            ? this.repository.getSessionSyncToken(sessionId)
            : null;
        const session = await this.repository.getSession(sessionId);
        if (!session) return null;
        const activeNativeTabId = await this.#queryActiveNativeTabId(message.windowId);
        return {
            sessionId: session.sessionId,
            name: session.name,
            lastActiveLogicalId: session.lastActiveLogicalId ?? null,
            logicalTabCount: Number.isSafeInteger(session.logicalTabCount) ? session.logicalTabCount : 0,
            rootItemCount: Number.isSafeInteger(session.rootItemCount) ? session.rootItemCount : 0,
            // Section 12 always includes this field; null means the window has no observable active native tab.
            activeNativeTabId,
            ...(syncToken ? { workerEpoch: syncToken.workerEpoch, sessionSeq: syncToken.sessionSeq } : {})
        };
    }

    /** O(1) in-memory sync token query; accepts a bound windowId or an explicit sessionId and never reads IndexedDB. */
    async #handleGetSessionSync(message) {
        let sessionId = null;
        if (message.windowId !== undefined && message.windowId !== null) {
            const map = this.#readWindowToSession();
            sessionId = map[String(message.windowId)] ?? null;
            if (!sessionId) return null;
        } else if (typeof message.sessionId === 'string' && message.sessionId.length > 0) {
            sessionId = message.sessionId;
        } else {
            return null;
        }
        const token = typeof this.repository.getSessionSyncToken === 'function'
            ? this.repository.getSessionSyncToken(sessionId)
            : { workerEpoch: null, sessionSeq: 0 };
        return { sessionId, workerEpoch: token.workerEpoch, sessionSeq: token.sessionSeq };
    }

    async #queryActiveNativeTabId(windowId) {
        const query = this.chrome?.tabs?.query;
        if (typeof query !== 'function') return null;
        const numericWindowId = Number(windowId);
        const queryWindowId = Number.isSafeInteger(numericWindowId) ? numericWindowId : windowId;
        try {
            const tabs = await query.call(this.chrome.tabs, { windowId: queryWindowId, active: true });
            if (!Array.isArray(tabs)) return null;
            for (const tab of tabs) {
                if (!tab || typeof tab !== 'object') continue;
                if (tab.active === false) continue;
                const candidate = Number.isSafeInteger(tab.id) ? tab.id : tab.tabId;
                if (Number.isSafeInteger(candidate)) return candidate;
            }
            return null;
        } catch (error) {
            console.warn('[SessionEventBridge] Failed to query active native tab', error);
            return null;
        }
    }

    async #handleGetContainerPage(message) {
        const {
            sessionId,
            containerId,
            anchorLogicalId = null,
            afterLabel = null,
            beforeLabel = null,
            direction = 'next',
            limit = DEFAULT_PAGE_SIZE
        } = message;
        if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string');
        if (typeof containerId !== 'string' || containerId.length === 0) throw new TypeError('containerId must be a non-empty string');
        const requestedLimit = limit === null || limit === undefined ? DEFAULT_PAGE_SIZE : limit;
        if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) throw new RangeError('limit must be a positive safe integer');
        const effectiveLimit = Math.min(requestedLimit, this.maxPageSize);
        if (anchorLogicalId !== null && anchorLogicalId !== undefined) {
            const anchor = await this.repository.getNode(anchorLogicalId);
            if (anchor && anchor.containerId === containerId && Number.isSafeInteger(anchor.label)) {
                return this.#fetchPageAroundAnchor(containerId, anchor, effectiveLimit);
            }
            // A missing or out-of-container anchor falls back to one bounded directional page instead of scanning the container.
        }
        const normalizedDirection = direction === 'prev' ? 'prev' : 'next';
        return this.#fetchDirectionalPage(containerId, { afterLabel, beforeLabel, direction: normalizedDirection, limit: effectiveLimit });
    }

    async #fetchDirectionalPage(containerId, { afterLabel = null, beforeLabel = null, direction = 'next', limit }) {
        const effectiveAfter = afterLabel ?? null;
        const effectiveBefore = beforeLabel ?? null;
        if (direction === 'prev' && effectiveBefore === null && effectiveAfter === null) {
            // Reverse paging without bounds starts at the container's end. A node may legally carry label === Number.MAX_SAFE_INTEGER (MAX_LABEL),
            // so an exclusive MAX_LABEL upper bound would silently drop it. LogicalRepository exposes bounded adjacent probing because its
            // LogicalStore validates beforeLabel <= MAX_LABEL; adapters without that probe receive the larger finite exclusive bound Number.MAX_VALUE.
            if (typeof this.repository.getAdjacentInContainer !== 'function') {
                const page = await this.repository.getContainerPage(containerId, {
                    afterLabel: null,
                    beforeLabel: Number.MAX_VALUE,
                    limit
                });
                return this.#normalizeContainerPage(containerId, page);
            }
            const [belowPage, maxLabelNode] = await Promise.all([
                this.repository.getContainerPage(containerId, { afterLabel: null, beforeLabel: MAX_LABEL, limit }),
                this.repository.getAdjacentInContainer(containerId, MAX_LABEL - 1, 'next', new Set())
            ]);
            const normalizedBelow = this.#normalizeContainerPage(containerId, belowPage);
            if (!maxLabelNode || typeof maxLabelNode !== 'object' || !maxLabelNode.logicalId) return normalizedBelow;
            const belowItems = normalizedBelow.items.filter(item => item.logicalId !== maxLabelNode.logicalId);
            const combined = [...belowItems, maxLabelNode].sort((left, right) => {
                if (left.label !== right.label) return left.label - right.label;
                return String(left.logicalId).localeCompare(String(right.logicalId));
            });
            const items = combined.slice(-limit);
            return {
                containerId: normalizedBelow.containerId,
                items,
                hasMoreBefore: normalizedBelow.hasMoreBefore || combined.length > items.length,
                hasMoreAfter: false,
                childCount: normalizedBelow.childCount
            };
        }
        const page = await this.repository.getContainerPage(containerId, {
            afterLabel: effectiveAfter,
            beforeLabel: effectiveBefore,
            limit
        });
        return this.#normalizeContainerPage(containerId, page);
    }

    #normalizeContainerPage(containerId, page) {
        const items = Array.isArray(page?.items) ? page.items : [];
        return {
            containerId: page?.containerId ?? containerId,
            items,
            hasMoreBefore: Boolean(page?.hasMoreBefore),
            hasMoreAfter: Boolean(page?.hasMoreAfter),
            childCount: Number.isSafeInteger(page?.childCount) ? page.childCount : 0
        };
    }

    /**
     * Fetches a bounded window around the anchor's label: one page immediately before and one page immediately after, combined with the anchor node itself.
     * Total returned items never exceed limit and every repository page request uses a bound no larger than limit (already capped by maxPageSize).
     */
    async #fetchPageAroundAnchor(containerId, anchor, limit) {
        const beforeTarget = Math.floor(limit / 2);
        const afterTarget = limit - 1 - beforeTarget;
        const [beforePage, afterPage] = await Promise.all([
            this.repository.getContainerPage(containerId, { beforeLabel: anchor.label, limit: Math.max(1, beforeTarget) }),
            this.repository.getContainerPage(containerId, { afterLabel: anchor.label, limit: Math.max(1, afterTarget) })
        ]);
        const beforeItemsAll = Array.isArray(beforePage?.items) ? beforePage.items : [];
        const afterItemsAll = Array.isArray(afterPage?.items) ? afterPage.items : [];
        const beforeItems = beforeTarget > 0 ? beforeItemsAll.slice(-beforeTarget) : [];
        const afterItems = afterTarget > 0 ? afterItemsAll.slice(0, afterTarget) : [];
        const hasMoreBefore = beforeTarget > 0 ? Boolean(beforePage?.hasMoreBefore) : beforeItemsAll.length > 0;
        const hasMoreAfter = afterTarget > 0 ? Boolean(afterPage?.hasMoreAfter) : afterItemsAll.length > 0;
        const childCount = Number.isSafeInteger(beforePage?.childCount)
            ? beforePage.childCount
            : (Number.isSafeInteger(afterPage?.childCount) ? afterPage.childCount : 0);
        return {
            containerId,
            items: [...beforeItems, anchor, ...afterItems],
            hasMoreBefore,
            hasMoreAfter,
            childCount
        };
    }

    async #handleGetLogicalItems(message) {
        const { logicalIds } = message;
        if (!Array.isArray(logicalIds)) throw new TypeError('logicalIds must be an array');
        const items = [];
        for (let offset = 0; offset < logicalIds.length; offset += this.maxItemsPerCall) {
            const chunk = logicalIds.slice(offset, offset + this.maxItemsPerCall);
            const records = await this.repository.getNodesByIds(chunk);
            if (Array.isArray(records)) items.push(...records);
        }
        return { items };
    }

    async #handleGetSessionsList() {
        const listed = await this.repository.listSessions();
        const sessions = Array.isArray(listed) ? listed.map(summarizeSessionListEntry) : [];
        return { sessions };
    }
}

export default SessionEventBridge;

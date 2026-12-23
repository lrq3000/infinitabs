// SessionEventBridge translates LogicalRepository domain events into bounded, per-window LOGICAL_NODES_CHANGED deltas and answers the paged runtime queries from handoff Section 12.
// It never sends full N-item sessions: repository events already carry only the changed node/link records, and query handlers cap page sizes and batch primary-key reads.

import { MAX_LABEL } from './order-labels.js';

const MAX_LOGICAL_ITEMS_BATCH = 500;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGE_SIZE = 200;
const MESSAGE_TYPES = Object.freeze({
    LOGICAL_NODES_CHANGED: 'LOGICAL_NODES_CHANGED',
    SESSION_META: 'SESSION_META',
    SESSIONS_LIST_CHANGED: 'SESSIONS_LIST_CHANGED'
});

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

export class SessionEventBridge {
    constructor({
        repository = null,
        getWindowToSession = () => ({}),
        sendMessage = async () => undefined,
        maxPageSize = DEFAULT_MAX_PAGE_SIZE,
        maxItemsPerCall = MAX_LOGICAL_ITEMS_BATCH
    } = {}) {
        if (!repository || typeof repository.onDomainEvent !== 'function') {
            throw new TypeError('SessionEventBridge requires a LogicalRepository-compatible repository');
        }
        if (typeof getWindowToSession !== 'function') throw new TypeError('getWindowToSession must be a function');
        if (typeof sendMessage !== 'function') throw new TypeError('sendMessage must be a function');
        this.repository = repository;
        this.getWindowToSession = getWindowToSession;
        this.sendMessage = sendMessage;
        this.maxPageSize = validatePositiveInteger(maxPageSize, 'maxPageSize');
        this.maxItemsPerCall = Math.min(MAX_LOGICAL_ITEMS_BATCH, validatePositiveInteger(maxItemsPerCall, 'maxItemsPerCall'));
        this.unsubscribe = null;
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
     * Maps one repository domain event into at most one LOGICAL_NODES_CHANGED message per window currently bound to the event's session.
     * Unrelated windows never receive the event, and payload arrays contain only the changed node/link records carried by the repository event.
     */
    handleDomainEvent(event) {
        if (!event || typeof event !== 'object') return;
        const delta = this.#buildDelta(event);
        if (!delta) return;
        const targets = this.#targetWindowsFor(delta.sessionId, delta.explicitWindowId);
        if (targets.length === 0) return;
        for (const windowId of targets) {
            const message = {
                type: MESSAGE_TYPES.LOGICAL_NODES_CHANGED,
                windowId,
                sessionId: delta.sessionId,
                upserts: clone(delta.upserts),
                moved: clone(delta.moved),
                deleted: clone(delta.deleted),
                liveChanges: delta.liveChanges.map(entry => ({ ...clone(entry), windowId })),
                activeLogicalId: delta.activeLogicalId ?? null,
                sessionMeta: clone(delta.sessionMeta) ?? null,
                durabilityState: delta.durabilityState
            };
            this.#dispatch(message);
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
        let sessions = [];
        try {
            const listed = await this.repository.listSessions();
            sessions = Array.isArray(listed) ? listed.map(summarizeSessionListEntry) : [];
        } catch (error) {
            console.warn('[SessionEventBridge] Failed to list sessions', error);
        }
        await this.#dispatchAsync({
            type: MESSAGE_TYPES.SESSIONS_LIST_CHANGED,
            sessions
        });
    }

    /** Handles the exact runtime queries from handoff Section 12 and returns null for unrecognized message types so callers can delegate. */
    async handleMessage(message) {
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') return null;
        switch (message.type) {
            case 'GET_SESSION_META':
                return this.#handleGetSessionMeta(message);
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
        const durabilityState = event.durabilityState ?? 'pending-journal';
        const base = {
            sessionId,
            explicitWindowId: event.windowId ?? null,
            durabilityState,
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
                base.moved = [{
                    logicalId: event.logicalId,
                    containerId: event.node?.containerId ?? event.containerId ?? event.targetContainerId ?? null,
                    anchorLogicalId: event.anchorLogicalId ?? null,
                    relation: event.relation ?? null,
                    revision: event.revision ?? event.node?.revision ?? 0
                }];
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
        const session = await this.repository.getSession(sessionId);
        if (!session) return null;
        return {
            sessionId: session.sessionId,
            name: session.name,
            lastActiveLogicalId: session.lastActiveLogicalId ?? null,
            logicalTabCount: Number.isSafeInteger(session.logicalTabCount) ? session.logicalTabCount : 0,
            rootItemCount: Number.isSafeInteger(session.rootItemCount) ? session.rootItemCount : 0
        };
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
        let effectiveAfter = afterLabel ?? null;
        let effectiveBefore = beforeLabel ?? null;
        if (direction === 'prev' && effectiveBefore === null && effectiveAfter === null) {
            // Reverse paging without bounds starts at the container's end; the repository returns the page in ascending order.
            effectiveBefore = MAX_LABEL;
        }
        const page = await this.repository.getContainerPage(containerId, {
            afterLabel: effectiveAfter,
            beforeLabel: effectiveBefore,
            limit
        });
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

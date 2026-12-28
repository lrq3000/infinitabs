import test from 'node:test';
import assert from 'node:assert/strict';
import { ChromeBookmarkSimulator, SimulatedBookmarkEvent } from '../helpers/chrome-bookmark-simulator.js';
import { MemoryLogicalDriver } from '../helpers/memory-logical-driver.js';
import { BookmarkGateway } from '../../src/core/bookmark-gateway.js';
import {
    BookmarkShadowCoordinator,
    DEFAULT_BOOKMARK_SHADOW_SETTINGS,
    mergeBookmarkShadowSettings,
    computeBookmarkOrderHash
} from '../../src/core/bookmark-shadow.js';
import { BookmarkImporter } from '../../src/core/bookmark-importer.js';
import { LABEL_GAP, labelAfterLast, labelBetween } from '../../src/core/order-labels.js';

const TAB_STORES = ['nodes', 'sessions', 'liveLinks'];

function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
}

/** MemoryLogicalDriver subclass that records reads and transaction boundaries on a shared timeline. */
class LoggingMemoryStore extends MemoryLogicalDriver {
    constructor(timeline = []) {
        super();
        this.timeline = timeline;
        this.readLog = [];
    }

    async read(storeName, key) {
        this.readLog.push({ op: 'read', store: storeName, key });
        this.timeline.push({ source: 'store', op: 'read', store: storeName, key });
        return super.read(storeName, key);
    }

    async readAll(storeName) {
        this.readLog.push({ op: 'readAll', store: storeName });
        this.timeline.push({ source: 'store', op: 'readAll', store: storeName });
        return super.readAll(storeName);
    }

    async getByIndex(storeName, indexName, key) {
        this.readLog.push({ op: 'getByIndex', store: storeName, index: indexName });
        return super.getByIndex(storeName, indexName, key);
    }

    async getAllByIndex(storeName, indexName, key) {
        this.readLog.push({ op: 'getAllByIndex', store: storeName, index: indexName });
        return super.getAllByIndex(storeName, indexName, key);
    }

    async runTransaction(storeNames, mode, scopeFn, options = {}) {
        const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
        this.timeline.push({ source: 'store', op: 'tx', stores: names, mode });
        return super.runTransaction(storeNames, mode, scopeFn, options);
    }
}

/** Deterministic injected timers: positive delays are manual-advance, zero-delay yields run as microtasks. */
class FakeTimers {
    constructor() {
        this.now = 0;
        this.nextId = 1;
        this.timers = new Map();
    }

    setTimeout(fn, delay = 0) {
        if (delay <= 0) {
            queueMicrotask(fn);
            return -1;
        }
        const id = this.nextId++;
        this.timers.set(id, { fn, at: this.now + delay });
        return id;
    }

    clearTimeout(id) {
        if (id !== -1) this.timers.delete(id);
    }

    advance(ms) {
        const target = this.now + ms;
        for (;;) {
            let next = null;
            for (const [id, timer] of this.timers) {
                if (timer.at > target) continue;
                if (!next || timer.at < next.timer.at || (timer.at === next.timer.at && id < next.id)) {
                    next = { id, timer };
                }
            }
            if (!next) break;
            this.timers.delete(next.id);
            this.now = next.timer.at;
            next.timer.fn();
        }
        this.now = target;
    }
}

/** Wraps the ChromeBookmarkSimulator in a method-call counting Proxy for BookmarkGateway. */
function createCountingChrome(simulator) {
    const counts = {};
    const countedMethods = new Set(['get', 'getChildren', 'getSubTree', 'getTree', 'create', 'update', 'move', 'remove', 'removeTree']);
    const bookmarks = new Proxy(simulator, {
        get(target, property) {
            const value = Reflect.get(target, property, target);
            if (typeof value !== 'function') return value;
            if (!countedMethods.has(property)) return value.bind(target);
            return (...args) => {
                counts[property] = (counts[property] || 0) + 1;
                return value.apply(target, args);
            };
        }
    });
    const resetCounts = () => {
        for (const key of Object.keys(counts)) delete counts[key];
    };
    const totalCalls = () => Object.values(counts).reduce((sum, value) => sum + value, 0);
    return { chrome: { bookmarks }, counts, resetCounts, totalCalls };
}

/**
 * Deterministic ShadowDomainPort test double implementing every Part X method over MemoryLogicalDriver.
 * It records call counters, a shared event timeline, and supports materialization gates/hooks for concurrency tests.
 */
class InMemoryShadowDomainPort {
    constructor({ store = new MemoryLogicalDriver(), clock = () => Date.now(), timeline = [] } = {}) {
        this.store = store;
        this._clock = clock;
        this.timeline = timeline;
        this.events = [];
        this.calls = {
            getNode: 0,
            getNodesByIds: 0,
            getContainerPage: 0,
            getAdjacentInContainer: 0,
            getLiveLinksForLogical: 0,
            createTab: 0,
            createGroup: 0,
            moveNodes: 0,
            updateTabMetadata: 0,
            updateGroupMeta: 0,
            deleteNodes: 0,
            deleteSession: 0,
            applyExternalTabMetadata: 0,
            applyExternalGroupMetadata: 0,
            applyExternalMove: 0,
            applyExternalContainerOrder: 0,
            importExternalTab: 0,
            importBookmarkPlan: 0
        };
        this.hooks = {};
        this._outboxSeq = 0;
        this._uuidCounter = 0;
        this._uuidPrefix = 'logical';
        this.lastApplyExternalContainerOrder = null;
        this.simulatedNodes = new Map();
        this.simulatedContainers = new Map();
        // Faithful ShadowDomainPort.runExclusive model: one mutex shared with other exclusive domain work and an instrumented nested-mutation trap.
        this._domainMutex = Promise.resolve();
        this._exclusiveDepth = 0;
        this.exclusiveEvents = [];
        this.nestedMutationViolations = [];
        this.deleteSessionCalls = [];
    }

    _assertNotInExclusive(operation) {
        if (this._exclusiveDepth > 0) {
            const message = `Domain mutation ${operation} called inside runExclusive would deadlock the serial mutation lock`;
            this.nestedMutationViolations.push({ operation, message });
            throw new Error(message);
        }
    }

    async _acquireDomainMutex() {
        let release;
        const gate = new Promise(resolve => {
            release = resolve;
        });
        const previous = this._domainMutex;
        this._domainMutex = previous.then(() => gate);
        await previous;
        return release;
    }

    async runExclusive(fn) {
        if (typeof fn !== 'function') throw new TypeError('runExclusive requires a function');
        this._assertNotInExclusive('runExclusive');
        const release = await this._acquireDomainMutex();
        this._exclusiveDepth++;
        const entry = { type: 'runExclusive-enter' };
        this.exclusiveEvents.push(entry);
        this.timeline.push({ source: 'domain', op: 'exclusive-enter' });
        try {
            if (typeof this.hooks.onExclusiveStart === 'function') this.hooks.onExclusiveStart({ domain: this });
            return await fn();
        } finally {
            this._exclusiveDepth--;
            this.timeline.push({ source: 'domain', op: 'exclusive-exit' });
            this.exclusiveEvents.push({ type: 'runExclusive-exit' });
            release();
        }
    }

    /** Test-only model of another exclusive repository task sharing the domain mutex. */
    async simulateBackgroundExclusive({ gate = null } = {}) {
        const release = await this._acquireDomainMutex();
        this.timeline.push({ source: 'domain', op: 'background-exclusive-enter' });
        try {
            if (gate) await gate;
        } finally {
            this.timeline.push({ source: 'domain', op: 'background-exclusive-exit' });
            release();
        }
    }

    /** Seeds a large logical item set in memory without paying MemoryLogicalDriver's per-put unique-index scan cost. */
    seedSimulatedNodes(nodes) {
        const byContainer = new Map();
        for (const node of nodes) {
            this.simulatedNodes.set(node.logicalId, node);
            let list = byContainer.get(node.containerId);
            if (!list) {
                list = [];
                byContainer.set(node.containerId, list);
            }
            list.push(node);
        }
        for (const [containerId, list] of byContainer) list.sort((left, right) => left.label - right.label);
        for (const [containerId, list] of byContainer) this.simulatedContainers.set(containerId, list);
    }

    _record(type, detail = {}) {
        const entry = { type, ...detail };
        this.events.push(entry);
        return entry;
    }

    async _nextOutboxSeq() {
        const rows = await this.store.readAll('exportOutbox');
        const maxExisting = rows.reduce((max, row) => Math.max(max, Number.isFinite(row.seq) ? row.seq : 0), 0);
        this._outboxSeq = Math.max(this._outboxSeq, maxExisting) + 1;
        return this._outboxSeq;
    }

    _newLogicalId() {
        this._uuidCounter++;
        return `${this._uuidPrefix}-${this._uuidCounter}`;
    }

    async _containerOrder(containerId) {
        const nodes = await this.store.readAll('nodes');
        return nodes.filter(node => node.containerId === containerId).sort((left, right) => left.label - right.label);
    }

    _computeInsertLabel(containerNodes, anchorLogicalId, relation) {
        if (anchorLogicalId) {
            const anchorIndex = containerNodes.findIndex(node => node.logicalId === anchorLogicalId);
            if (anchorIndex !== -1) {
                const anchor = containerNodes[anchorIndex];
                if (relation === 'before') {
                    const left = anchorIndex > 0 ? containerNodes[anchorIndex - 1].label : null;
                    const label = labelBetween(left, anchor.label);
                    if (label !== null) return label;
                } else {
                    const right = anchorIndex + 1 < containerNodes.length ? containerNodes[anchorIndex + 1].label : null;
                    const label = labelBetween(anchor.label, right);
                    if (label !== null) return label;
                }
            }
        }
        const lastLabel = containerNodes.length > 0 ? containerNodes[containerNodes.length - 1].label : null;
        const appended = labelAfterLast(lastLabel);
        if (appended === null) throw new Error('Test domain label space exhausted');
        return appended;
    }

    _existingOutboxRecord(existing, { seq, nodeKind, bookmarkId, dirtyContent = false, dirtyPosition = false, dirtyGroupMeta = false, anchorLogicalId, positionRelation, revision, tombstone = null, operation = 'upsert' }) {
        if (existing) {
            const merged = {
                logicalId: existing.logicalId,
                seq,
                operation,
                nodeKind: nodeKind ?? existing.nodeKind,
                bookmarkId: bookmarkId ?? existing.bookmarkId ?? null,
                dirtyContent: Boolean(existing.dirtyContent) || Boolean(dirtyContent),
                dirtyPosition: Boolean(existing.dirtyPosition) || Boolean(dirtyPosition),
                dirtyGroupMeta: Boolean(existing.dirtyGroupMeta) || Boolean(dirtyGroupMeta),
                anchorLogicalId: anchorLogicalId !== undefined ? anchorLogicalId : existing.anchorLogicalId,
                positionRelation: positionRelation !== undefined ? positionRelation : existing.positionRelation,
                tombstone: operation === 'delete' ? (tombstone ?? existing.tombstone ?? null) : null,
                revision
            };
            return merged;
        }
        return {
            logicalId: undefined,
            seq,
            operation,
            nodeKind,
            bookmarkId: bookmarkId ?? null,
            dirtyContent,
            dirtyPosition,
            dirtyGroupMeta,
            anchorLogicalId: anchorLogicalId ?? null,
            positionRelation: positionRelation ?? null,
            tombstone: operation === 'delete' ? tombstone : null,
            revision
        };
    }

    async _linkedBookmarkId(logicalId) {
        const link = await this.store.getByIndex('shadowLinks', 'byLogicalId', logicalId);
        return link?.bookmarkId ?? null;
    }

    async getNode(logicalId) {
        this.calls.getNode++;
        const stored = await this.store.read('nodes', logicalId);
        if (stored) return stored;
        const simulated = this.simulatedNodes.get(logicalId);
        return simulated ? clone(simulated) : null;
    }

    async getNodesByIds(logicalIds) {
        this.calls.getNodesByIds++;
        if (!Array.isArray(logicalIds)) throw new TypeError('getNodesByIds requires an array');
        if (logicalIds.length > 500) throw new RangeError('getNodesByIds accepts at most 500 ids per call');
        const nodes = [];
        for (const logicalId of logicalIds) {
            const node = await this.store.read('nodes', logicalId);
            if (node) nodes.push(node);
        }
        return nodes;
    }

    async getContainerPage(containerId, { afterLabel = null, beforeLabel = null, limit = 100 } = {}) {
        this.calls.getContainerPage++;
        const simulated = this.simulatedContainers.get(containerId);
        if (simulated) {
            const filtered = simulated
                .filter(node => (afterLabel === null || node.label > afterLabel) && (beforeLabel === null || node.label < beforeLabel))
                .slice(0, limit)
                .map(clone);
            return {
                containerId,
                items: filtered,
                hasMoreBefore: false,
                hasMoreAfter: filtered.length > 0 && simulated.indexOf(filtered[filtered.length - 1]) < simulated.length - 1,
                childCount: simulated.length
            };
        }
        return this.store.queryContainerPage(containerId, { afterLabel, beforeLabel, limit });
    }

    async getAdjacentInContainer(containerId, label, direction, excludeLogicalIds = new Set()) {
        this.calls.getAdjacentInContainer++;
        const excluded = excludeLogicalIds instanceof Set ? excludeLogicalIds : new Set(excludeLogicalIds ?? []);
        const nodes = this.simulatedContainers.get(containerId) ?? await this._containerOrder(containerId);
        if (direction === 'prev') {
            for (let index = nodes.length - 1; index >= 0; index--) {
                const node = nodes[index];
                if (node.label < label && !excluded.has(node.logicalId)) return clone(node);
            }
            return null;
        }
        for (const node of nodes) {
            if (node.label > label && !excluded.has(node.logicalId)) return clone(node);
        }
        return null;
    }

    async getLiveLinksForLogical(logicalId) {
        this.calls.getLiveLinksForLogical++;
        return this.store.getAllByIndex('liveLinks', 'byLogicalId', logicalId);
    }

    _receipt(seq, value) {
        const done = Promise.resolve();
        return { seq, value, durable: done, materialized: done };
    }

    async createTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' } = {}) {
        this._assertNotInExclusive('createTab');
        this.calls.createTab++;
        const containerNodes = await this._containerOrder(containerId);
        const label = this._computeInsertLabel(containerNodes, anchorLogicalId, relation);
        const logicalId = this._newLogicalId();
        const seq = await this._nextOutboxSeq();
        const node = { logicalId, sessionId, kind: 'tab', containerId, label, revision: 1, url, title };
        const outbox = this._existingOutboxRecord(null, {
            seq,
            nodeKind: 'tab',
            bookmarkId: await this._linkedBookmarkId(logicalId),
            dirtyContent: true,
            dirtyPosition: true,
            anchorLogicalId,
            positionRelation: relation,
            revision: node.revision
        });
        outbox.logicalId = logicalId;
        await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
            tx.put('nodes', node);
            tx.put('exportOutbox', outbox);
        });
        this._record('createTab', { logicalId });
        return this._receipt(seq, node);
    }

    async createGroup({ sessionId, containerId, name, color, anchorLogicalId = null, relation = 'after' } = {}) {
        this._assertNotInExclusive('createGroup');
        this.calls.createGroup++;
        const containerNodes = await this._containerOrder(containerId);
        const label = this._computeInsertLabel(containerNodes, anchorLogicalId, relation);
        const logicalId = this._newLogicalId();
        const seq = await this._nextOutboxSeq();
        const node = { logicalId, sessionId, kind: 'group', containerId, label, revision: 1, name, color, childCount: 0, logicalTabCount: 0 };
        const outbox = this._existingOutboxRecord(null, {
            seq,
            nodeKind: 'group',
            bookmarkId: await this._linkedBookmarkId(logicalId),
            dirtyContent: true,
            dirtyPosition: true,
            dirtyGroupMeta: true,
            anchorLogicalId,
            positionRelation: relation,
            revision: node.revision
        });
        outbox.logicalId = logicalId;
        await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
            tx.put('nodes', node);
            tx.put('exportOutbox', outbox);
        });
        this._record('createGroup', { logicalId });
        return this._receipt(seq, node);
    }

    async moveNodes(logicalIds, targetContainerId, position = {}) {
        this._assertNotInExclusive('moveNodes');
        this.calls.moveNodes++;
        const ids = Array.isArray(logicalIds) ? [...logicalIds] : [logicalIds];
        let lastSeq = 0;
        for (const logicalId of ids) {
            const node = await this.store.read('nodes', logicalId);
            if (!node) continue;
            const targetNodes = await this._containerOrder(targetContainerId);
            const anchorLogicalId = position?.anchorLogicalId ?? null;
            const relation = position?.relation ?? 'after';
            const label = this._computeInsertLabel(targetNodes, anchorLogicalId, relation);
            let sessionId = node.sessionId;
            if (targetContainerId !== node.containerId) {
                const targetNode = await this.store.read('nodes', targetContainerId);
                if (targetNode && targetNode.kind === 'group') sessionId = targetNode.sessionId;
                else if (await this.store.read('sessions', targetContainerId)) sessionId = targetContainerId;
            }
            const updated = { ...node, containerId: targetContainerId, sessionId, label, revision: (node.revision ?? 0) + 1 };
            const existing = await this.store.read('exportOutbox', logicalId);
            const seq = await this._nextOutboxSeq();
            lastSeq = seq;
            const outbox = this._existingOutboxRecord(existing, {
                seq,
                nodeKind: updated.kind,
                bookmarkId: await this._linkedBookmarkId(logicalId),
                dirtyPosition: true,
                anchorLogicalId,
                positionRelation: relation,
                revision: updated.revision
            });
            outbox.logicalId = logicalId;
            await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
                tx.put('nodes', updated);
                tx.put('exportOutbox', outbox);
            });
        }
        this._record('moveNodes', { logicalIds: ids, targetContainerId });
        return this._receipt(lastSeq, undefined);
    }

    async updateTabMetadata(logicalId, { url, title, favIconUrl } = {}) {
        this._assertNotInExclusive('updateTabMetadata');
        this.calls.updateTabMetadata++;
        const node = await this.store.read('nodes', logicalId);
        if (!node) return this._receipt(0, null);
        const updated = {
            ...node,
            title: title !== undefined ? title : node.title,
            url: url !== undefined ? url : node.url,
            revision: (node.revision ?? 0) + 1
        };
        const existing = await this.store.read('exportOutbox', logicalId);
        const seq = await this._nextOutboxSeq();
        const outbox = this._existingOutboxRecord(existing, {
            seq,
            nodeKind: updated.kind,
            bookmarkId: await this._linkedBookmarkId(logicalId),
            dirtyContent: true,
            revision: updated.revision
        });
        outbox.logicalId = logicalId;
        await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
            tx.put('nodes', updated);
            tx.put('exportOutbox', outbox);
        });
        this._record('updateTabMetadata', { logicalId });
        return this._receipt(seq, updated);
    }

    async updateGroupMeta(logicalId, { name, color } = {}) {
        this._assertNotInExclusive('updateGroupMeta');
        this.calls.updateGroupMeta++;
        const node = await this.store.read('nodes', logicalId);
        if (!node) return this._receipt(0, null);
        const updated = {
            ...node,
            name: name !== undefined ? name : node.name,
            color: color !== undefined ? color : node.color,
            revision: (node.revision ?? 0) + 1
        };
        const existing = await this.store.read('exportOutbox', logicalId);
        const seq = await this._nextOutboxSeq();
        const outbox = this._existingOutboxRecord(existing, {
            seq,
            nodeKind: 'group',
            bookmarkId: await this._linkedBookmarkId(logicalId),
            dirtyGroupMeta: true,
            dirtyContent: true,
            revision: updated.revision
        });
        outbox.logicalId = logicalId;
        await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
            tx.put('nodes', updated);
            tx.put('exportOutbox', outbox);
        });
        this._record('updateGroupMeta', { logicalId });
        return this._receipt(seq, updated);
    }

    async deleteNodes(logicalIds, options = {}) {
        this._assertNotInExclusive('deleteNodes');
        this.calls.deleteNodes++;
        const ids = Array.isArray(logicalIds) ? [...logicalIds] : [logicalIds];
        const deleted = [];
        for (const logicalId of ids) {
            const node = await this.store.read('nodes', logicalId);
            if (!node) continue;
            const link = await this.store.getByIndex('shadowLinks', 'byLogicalId', logicalId);
            const bookmarkId = link?.bookmarkId ?? null;
            const existing = await this.store.read('exportOutbox', logicalId);
            let outboxUpdate = null;
            if (existing?.operation === 'upsert' && (existing.bookmarkId ?? bookmarkId ?? null) === null) {
                outboxUpdate = { delete: true };
            } else if (bookmarkId !== null || existing?.bookmarkId) {
                const seq = await this._nextOutboxSeq();
                const tombstone = {
                    title: node.kind === 'group' ? `${node.name ?? ''} [${node.color ?? 'grey'}]` : (node.title ?? ''),
                    url: node.kind === 'tab' ? (node.url ?? null) : null,
                    parentBookmarkId: link?.baseParentBookmarkId ?? null
                };
                const outbox = this._existingOutboxRecord(existing, {
                    seq,
                    nodeKind: node.kind,
                    bookmarkId: existing?.bookmarkId ?? bookmarkId,
                    operation: 'delete',
                    tombstone,
                    revision: (node.revision ?? 0) + 1
                });
                outbox.logicalId = logicalId;
                outboxUpdate = { record: outbox };
            }
            await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
                tx.delete('nodes', logicalId);
                if (outboxUpdate?.delete) tx.delete('exportOutbox', logicalId);
                if (outboxUpdate?.record) tx.put('exportOutbox', outboxUpdate.record);
            });
            deleted.push({ logicalId, bookmarkId });
        }
        this._record('deleteNodes', { logicalIds: ids, options });
        const seq = this._outboxSeq;
        return this._receipt(seq, deleted);
    }

    async applyExternalTabMetadata(logicalId, { title, url } = {}) {
        this._assertNotInExclusive('applyExternalTabMetadata');
        this.calls.applyExternalTabMetadata++;
        const node = await this.store.read('nodes', logicalId);
        if (!node) return;
        const updated = {
            ...node,
            title: title !== undefined ? title : node.title,
            url: url !== undefined ? url : node.url,
            revision: (node.revision ?? 0) + 1
        };
        await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', updated));
        this._record('applyExternalTabMetadata', { logicalId });
    }

    async applyExternalGroupMetadata(logicalId, { name, color } = {}) {
        this._assertNotInExclusive('applyExternalGroupMetadata');
        this.calls.applyExternalGroupMetadata++;
        const node = await this.store.read('nodes', logicalId);
        if (!node) return;
        const updated = {
            ...node,
            name: name !== undefined ? name : node.name,
            color: color !== undefined ? color : node.color,
            revision: (node.revision ?? 0) + 1
        };
        await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', updated));
        this._record('applyExternalGroupMetadata', { logicalId });
    }

    async applyExternalMove(logicalId, targetContainerId, { anchorLogicalId = null, relation = 'after' } = {}) {
        this._assertNotInExclusive('applyExternalMove');
        this.calls.applyExternalMove++;
        const node = await this.store.read('nodes', logicalId);
        if (!node) return;
        const targetNodes = (await this._containerOrder(targetContainerId)).filter(candidate => candidate.logicalId !== logicalId);
        const label = this._computeInsertLabel(targetNodes, anchorLogicalId, relation);
        const targetNode = await this.store.read('nodes', targetContainerId);
        const sessionId = targetNode && targetNode.kind === 'group' ? targetNode.sessionId : targetContainerId;
        const updated = { ...node, containerId: targetContainerId, sessionId, label, revision: (node.revision ?? 0) + 1 };
        await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', updated));
        this._record('applyExternalMove', { logicalId, targetContainerId });
    }

    async applyExternalContainerOrder(containerId, orderedLogicalIds) {
        this._assertNotInExclusive('applyExternalContainerOrder');
        this.calls.applyExternalContainerOrder++;
        const beforeOutbox = await this.store.readAll('exportOutbox');
        const snapshot = clone(beforeOutbox);
        this.lastApplyExternalContainerOrder = { containerId, orderedLogicalIds: [...orderedLogicalIds], outboxSnapshot: snapshot };
        const existing = await this._containerOrder(containerId);
        const byId = new Map(existing.map(node => [node.logicalId, node]));
        const ordered = [];
        const seen = new Set();
        for (const logicalId of orderedLogicalIds) {
            if (byId.has(logicalId) && !seen.has(logicalId)) {
                ordered.push(byId.get(logicalId));
                seen.add(logicalId);
            }
        }
        for (const node of existing) {
            if (!seen.has(node.logicalId)) ordered.push(node);
        }
        const finalLabels = ordered.map((node, index) => ({ node, label: (index + 1) * LABEL_GAP }));
        await this.store.runTransaction(['nodes'], 'readwrite', tx => {
            // Two-phase temporary negative labels avoid unique [containerId,label] collisions while permuting labels in one transaction.
            finalLabels.forEach(({ node }, index) => {
                tx.put('nodes', { ...node, label: -(index + 1) });
            });
            finalLabels.forEach(({ node, label }) => {
                tx.put('nodes', { ...node, label });
            });
        });
        this._record('applyExternalContainerOrder', { containerId, orderedLogicalIds: [...orderedLogicalIds] });
        if (typeof this.hooks.onApplyExternalContainerOrder === 'function') {
            await this.hooks.onApplyExternalContainerOrder({ containerId, orderedLogicalIds: [...orderedLogicalIds], outboxSnapshot: snapshot });
        }
    }

    async importExternalTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' } = {}) {
        this._assertNotInExclusive('importExternalTab');
        this.calls.importExternalTab++;
        const containerNodes = await this._containerOrder(containerId);
        const label = this._computeInsertLabel(containerNodes, anchorLogicalId, relation);
        const logicalId = this._newLogicalId();
        const node = { logicalId, sessionId, kind: 'tab', containerId, label, revision: 1, url, title };
        await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', node));
        this._record('importExternalTab', { logicalId, containerId });
        return clone(node);
    }

    async importBookmarkPlan(plan) {
        this._assertNotInExclusive('importBookmarkPlan');
        this.calls.importBookmarkPlan++;
        // Faithful admin-import fence: pipeline exclusive protects old outbox cleanup and node replacement atomically.
        return this.runExclusive(async () => {
            const oldNodes = await this.store.getAllByIndex('nodes', 'bySessionId', plan.sessionPlan.sessionId);
            const oldIds = oldNodes.map(node => node.logicalId);
            const oldOutboxRows = [];
            for (const logicalId of oldIds) {
                const row = await this.store.read('exportOutbox', logicalId);
                if (row) oldOutboxRows.push(logicalId);
            }
            const sessionId = plan.sessionPlan.sessionId;
            const now = this._clock();
            const sessionRecord = {
                sessionId,
                name: plan.sessionPlan.name ?? plan.sessionPlan.title ?? '',
                title: plan.sessionPlan.title ?? '',
                createdAt: now,
                updatedAt: now,
                lastActiveLogicalId: null,
                lastBoundWindowId: null,
                logicalTabCount: plan.sessionPlan.logicalTabCount,
                rootItemCount: plan.sessionPlan.rootItemCount,
                revision: plan.sessionPlan.revision ?? 0
            };
            const allRecords = [...plan.groupNodes, ...plan.tabNodes];
            const firstBatch = allRecords.slice(0, 200);
            await this.store.runTransaction(['sessions', 'nodes', 'exportOutbox'], 'readwrite', tx => {
                for (const logicalId of oldIds) tx.delete('nodes', logicalId);
                for (const logicalId of oldOutboxRows) tx.delete('exportOutbox', logicalId);
                tx.put('sessions', sessionRecord);
                for (const node of firstBatch) tx.put('nodes', clone(node));
            });
            for (let offset = 200; offset < allRecords.length; offset += 200) {
                const slice = allRecords.slice(offset, offset + 200);
                await this.store.runTransaction(['nodes'], 'readwrite', tx => {
                    for (const node of slice) tx.put('nodes', clone(node));
                });
            }
            this._record('importBookmarkPlan', { sessionId, nodeCount: allRecords.length });
            return { sessionId, nodeCount: allRecords.length };
        });
    }

    async deleteSession(sessionId) {
        this._assertNotInExclusive('deleteSession');
        this.calls.deleteSession++;
        this.deleteSessionCalls.push(sessionId);
        return this.runExclusive(async () => {
            const sessionNodes = await this.store.getAllByIndex('nodes', 'bySessionId', sessionId);
            const sessionNodeIds = new Set(sessionNodes.map(node => node.logicalId));
            const allLinks = await this.store.readAll('shadowLinks');
            const mappedLinks = allLinks.filter(link => sessionNodeIds.has(link.logicalId));
            const liveLinks = (await this.store.readAll('liveLinks')).filter(link => link.sessionId === sessionId || sessionNodeIds.has(link.logicalId));
            const now = this._clock();
            const allStores = ['sessions', 'nodes', 'liveLinks', 'exportOutbox'];
            await this.store.runTransaction(allStores, 'readwrite', tx => {
                for (const node of sessionNodes) tx.delete('nodes', node.logicalId);
                for (const link of liveLinks) tx.delete('liveLinks', link.nativeTabId);
                tx.delete('sessions', sessionId);
                // Write outbox delete tombstones for previously mapped bookmark IDs as appropriate.
                for (const link of mappedLinks) {
                    if (!link.bookmarkId) continue;
                    const node = sessionNodes.find(candidate => candidate.logicalId === link.logicalId);
                    tx.put('exportOutbox', {
                        logicalId: link.logicalId,
                        seq: this._outboxSeq + 1,
                        operation: 'delete',
                        nodeKind: link.kind,
                        bookmarkId: link.bookmarkId,
                        dirtyContent: false,
                        dirtyPosition: false,
                        dirtyGroupMeta: false,
                        tombstone: {
                            title: link.baseTitle ?? '',
                            url: link.baseUrl ?? null,
                            parentBookmarkId: link.baseParentBookmarkId ?? null
                        },
                        revision: (node?.revision ?? 0) + 1
                    });
                    this._outboxSeq++;
                }
            });
            this._record('deleteSession', { sessionId });
        });
    }

    async seedSession(session) {
        await this.store.runTransaction(['sessions'], 'readwrite', tx => tx.put('sessions', clone(session)));
    }

    async seedNodes(nodes) {
        for (let offset = 0; offset < nodes.length; offset += 500) {
            const slice = nodes.slice(offset, offset + 500);
            await this.store.runTransaction(['nodes'], 'readwrite', tx => {
                for (const node of slice) tx.put('nodes', clone(node));
            });
        }
    }

    async seedNode(node) {
        await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', clone(node)));
    }

    async seedShadowLink(link) {
        await this.store.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', clone(link)));
    }

    async seedShadowContainer(container) {
        await this.store.runTransaction(['shadowContainers'], 'readwrite', tx => tx.put('shadowContainers', clone(container)));
    }

    async seedOutbox(record) {
        await this.store.runTransaction(['exportOutbox'], 'readwrite', tx => tx.put('exportOutbox', clone(record)));
    }

    async seedLiveLink(logicalId, nativeTabId = 900, sessionId = 's1') {
        await this.store.runTransaction(['liveLinks'], 'readwrite', tx => {
            tx.put('liveLinks', {
                nativeTabId,
                logicalId,
                sessionId,
                windowId: 1,
                nativeGroupId: -1,
                lastKnownUrl: 'https://live.example/',
                lastKnownTitle: 'Live',
                lastKnownIndex: 0,
                lastPersistedUrl: 'https://live.example/',
                lastPersistedTitle: 'Live',
                updatedAt: 1
            });
        });
    }

    async outboxRows() {
        return this.store.readAll('exportOutbox');
    }

    async inboxRows() {
        return this.store.readAll('bookmarkInbox');
    }

    async conflictRows() {
        return this.store.readAll('shadowConflicts');
    }

    async shadowLinks() {
        return this.store.readAll('shadowLinks');
    }

    async shadowContainers() {
        return this.store.readAll('shadowContainers');
    }

    async nodesIn(containerId) {
        return this._containerOrder(containerId);
    }
}

async function createHarness({ settings = {}, clock = () => 1000, timeline = [], store = new LoggingMemoryStore(timeline), planners = {} } = {}) {
    const simulator = new ChromeBookmarkSimulator({ now: () => 500 });
    const counted = createCountingChrome(simulator);
    const gateway = new BookmarkGateway({ chrome: counted.chrome });
    const domain = new InMemoryShadowDomainPort({ store, clock, timeline });
    const timers = new FakeTimers();
    const coordinator = new BookmarkShadowCoordinator({
        gateway,
        domain,
        shadowStore: store,
        settings,
        timers,
        clock,
        planners
    });
    return { simulator, counted, gateway, domain, store, timers, coordinator, timeline, clock };
}

async function seedSessionWithFolder(harness, { sessionId = 's1', name = 'Work', windowId = null, folderTitle = null } = {}) {
    const session = { sessionId, name, title: name, windowId, revision: 1, rootItemCount: 0, logicalTabCount: 0 };
    await harness.domain.seedSession(session);
    const root = await harness.gateway.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const folder = await harness.gateway.create({ parentId: root.id, title: folderTitle ?? name });
    await harness.domain.seedShadowContainer({
        containerId: sessionId,
        bookmarkContainerId: folder.id,
        baseOrderHash: await computeBookmarkOrderHash([]),
        status: 'ok',
        updatedAt: 1000
    });
    return { session, root, folder };
}

test('settings merge preserves Section 10.1 defaults across partial updates', () => {
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.enabled, true);
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.quietDelayMs, 120000);
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.maxDelayMs, 600000);
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.batchSize, 100);
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.externalContentImport, 'unmounted-only');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.externalOrderImport, 'nonconflicting');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.externalDeletePolicy, 'confirm');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.externalLiveChangePolicy, 'never-auto-navigate');
    assert.equal(DEFAULT_BOOKMARK_SHADOW_SETTINGS.importManualBookmarksInManagedFolders, true);
    const merged = mergeBookmarkShadowSettings({ quietDelayMs: 5000, externalDeletePolicy: 'confirm', enabled: undefined });
    assert.equal(merged.quietDelayMs, 5000);
    assert.equal(merged.maxDelayMs, 600000);
    assert.equal(merged.batchSize, 100);
    assert.equal(merged.enabled, true);
    assert.equal(mergeBookmarkShadowSettings({ batchSize: 7 }, merged).maxDelayMs, 600000);
});

test('coordinator deep-merges settings and schedules debounce plus max-delay timers', async () => {
    const harness = await createHarness({ settings: { quietDelayMs: 50, maxDelayMs: 200, batchSize: 9 } });
    const { coordinator, timers } = harness;
    await coordinator.init();
    coordinator.setSettings({ quietDelayMs: 30, maxDelayMs: 120 });
    assert.equal(coordinator.getSettings().maxDelayMs, 120);
    assert.equal(coordinator.getSettings().batchSize, 9);
    assert.equal(coordinator.getSettings().enabled, true);
    coordinator.setSettings({ externalContentImport: 'unmounted-only' });
    assert.equal(coordinator.getSettings().quietDelayMs, 30);
    assert.equal(coordinator.getStatus().enabled, true);
    // Continuous edits every 20ms keep resetting the 30ms quiet timer, but the max-delay ceiling still fires at 120ms.
    let flushes = 0;
    const originalFlushNow = coordinator.flushNow.bind(coordinator);
    coordinator.flushNow = async () => {
        flushes++;
        return originalFlushNow();
    };
    coordinator.scheduleFlush();
    for (let index = 0; index < 5; index++) {
        timers.advance(20);
        coordinator.scheduleFlush();
    }
    assert.equal(flushes, 0, 'quiet debounce was restarted by continuous edits');
    timers.advance(20);
    assert.equal(flushes, 1, 'max-delay fallback fires even with continuous edits');
    // Quiet delay still fires after the last scheduled edit when no max timer is pending.
    coordinator.scheduleFlush();
    timers.advance(30);
    assert.equal(flushes, 2, 'quiet delay fires after edits stop');
    await coordinator.dispose();
});

test('global disable performs zero bookmark API calls across events, flush and reconcile while outbox still coalesces', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, counted, store, gateway } = harness;
    const session = { sessionId: 's1', name: 'Work', title: 'Work', revision: 1, rootItemCount: 0, logicalTabCount: 0 };
    await domain.seedSession(session);
    await coordinator.init();
    // First mirror one tab so we have an existing mapped bookmark to update/move/delete while disabled.
    const created = await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://initial.example/', title: 'Initial' });
    const logicalId = created.value.logicalId;
    await coordinator.flushNow();
    assert.equal(counted.counts.create, 3, 'root folder, session folder and tab are created');
    const mappedLink = (await domain.shadowLinks()).find(link => link.logicalId === logicalId);
    assert.ok(mappedLink?.bookmarkId);
    await coordinator.reconcileInboxNow();
    counted.resetCounts();
    const inboxBefore = await domain.inboxRows();
    await coordinator.setEnabled(false);
    assert.equal(coordinator.getSettings().enabled, false);
    // Domain work continues and coalesces in IDB outbox without touching bookmarks.
    for (let index = 0; index < 30; index++) {
        await domain.updateTabMetadata(logicalId, { title: `Disabled ${index % 3}`, url: `https://disabled-${index % 3}.example/` });
        if (index % 5 === 0) await domain.moveNodes([logicalId], 's1', { anchorLogicalId: null, relation: 'after' });
        await domain.createTab({ sessionId: 's1', containerId: 's1', url: `https://new-${index}.example/`, title: `New ${index}` });
    }
    const beforeOutbox = await domain.outboxRows();
    assert.ok(beforeOutbox.length <= 31, 'outbox has at most one coalesced row per distinct dirty logical node');
    assert.equal(beforeOutbox.filter(row => row.logicalId === logicalId).length, 1);
    // Simulate bookmark events while disabled (own simulator method calls are counted by the test, not coordinator calls).
    const mappedTabFolderId = (await gateway.get(mappedLink.bookmarkId)).parentId;
    const disabledBookmark = await simulator.create({ parentId: mappedTabFolderId, title: 'External during disable', url: 'https://external-disabled.example/' });
    await simulator.update(mappedLink.bookmarkId, { title: 'External disabled update' });
    await simulator.remove(disabledBookmark.id);
    counted.resetCounts();
    const status = await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    assert.equal(counted.totalCalls(), 0, 'coordinator makes zero chrome.bookmarks calls while disabled');
    assert.equal(status.enabled, false);
    assert.deepEqual(await domain.inboxRows(), inboxBefore, 'inbox rows are not changed while disabled');
    assert.ok((await store.readAll('exportOutbox')).length >= 1);
});

test('re-enable exports accumulated coalesced outbox over stale bookmarks instead of importing stale content', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, counted, gateway } = harness;
    await domain.seedSession({ sessionId: 's1', name: 'Work', title: 'Work', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    await coordinator.init();
    const created = await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://initial.example/', title: 'Initial' });
    const logicalId = created.value.logicalId;
    await coordinator.flushNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === logicalId);
    await coordinator.reconcileInboxNow();
    await coordinator.setEnabled(false);
    // External stale bookmark edit while disabled is ignored by event handlers.
    await simulator.update(link.bookmarkId, { title: 'Stale bookmark title', url: 'https://stale.example/' });
    // Newer IDB local changes accumulate in outbox.
    await domain.updateTabMetadata(logicalId, { title: 'Fresh IDB title', url: 'https://fresh.example/' });
    const beforeReenable = (await domain.outboxRows()).length;
    assert.equal(beforeReenable, 1);
    await coordinator.setEnabled(true);
    const tabBookmark = await gateway.get(link.bookmarkId);
    assert.equal(tabBookmark.id, link.bookmarkId, 'bookmark updated in place, same ID');
    assert.equal(tabBookmark.title, 'Fresh IDB title');
    assert.equal(tabBookmark.url, 'https://fresh.example/');
    const node = await domain.getNode(logicalId);
    assert.equal(node.title, 'Fresh IDB title');
    assert.equal((await domain.outboxRows()).length, 0);
    await coordinator.reconcileInboxNow();
    assert.equal((await domain.getNode(logicalId)).url, 'https://fresh.example/', 'stale bookmark content never overwrote newer IDB');
    // C2: while shadow was disabled the bookmark was edited externally, so re-enable export must record a content
    // conflict preserving that external value instead of blindly overwriting it without a conflict record.
    const contentConflicts = (await domain.conflictRows()).filter(conflict => conflict.type === 'content');
    assert.equal(contentConflicts.length, 1);
    assert.equal(contentConflicts[0].externalSnapshot.title, 'Stale bookmark title');
    assert.equal(contentConflicts[0].externalSnapshot.url, 'https://stale.example/');
    assert.equal(contentConflicts[0].localSnapshot.title, 'Fresh IDB title');
    assert.equal(contentConflicts[0].localSnapshot.url, 'https://fresh.example/');
});

test('flushNow reads action-time committed outbox rows directly and updates URL in place through the fast anchor path', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, counted, gateway, timeline, store } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Work' });
    // Seed a session tab + group, flush once to create baseline bookmarks.
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://a.example/', title: 'A' })).value;
    const group = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Group', color: 'blue' })).value;
    const groupTab = (await domain.createTab({ sessionId: 's1', containerId: group.logicalId, url: 'https://g.example/', title: 'G' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    const links = await domain.shadowLinks();
    const tabLink = links.find(link => link.logicalId === tab.logicalId);
    const groupLink = links.find(link => link.logicalId === group.logicalId);
    const groupTabLink = links.find(link => link.logicalId === groupTab.logicalId);
    assert.ok(tabLink && groupLink && groupTabLink);
    assert.equal((await gateway.get(groupLink.bookmarkId)).title, 'Group [blue]');
    assert.equal((await gateway.get(groupLink.bookmarkId)).parentId, folder.id);
    assert.equal((await gateway.get(groupTabLink.bookmarkId)).parentId, groupLink.bookmarkId);
    // The metadata action commits its outbox row immediately; flushNow consumes that committed row without any barrier.
    await domain.updateTabMetadata(tab.logicalId, { title: 'A updated', url: 'https://a-updated.example/' });
    const pendingBeforeFlush = await domain.store.read('exportOutbox', tab.logicalId);
    assert.ok(pendingBeforeFlush && pendingBeforeFlush.dirtyContent === true, 'metadata action must commit its outbox row immediately');
    timeline.length = 0;
    await coordinator.flushNow();
    assert.equal(timeline.some(entry => entry.source === 'domain' && entry.op === 'materializePending'), false, 'no deferred materialization barrier exists');
    const outboxReadIndex = timeline.findIndex(entry => entry.source === 'store' && entry.op === 'readAll' && entry.store === 'exportOutbox');
    assert.ok(outboxReadIndex !== -1, 'flush reads committed exportOutbox rows');
    const updatedBookmark = await gateway.get(tabLink.bookmarkId);
    assert.equal(updatedBookmark.id, tabLink.bookmarkId, 'URL/title update preserves bookmark ID');
    assert.equal(updatedBookmark.url, 'https://a-updated.example/');
    assert.equal(updatedBookmark.title, 'A updated');
    assert.equal(updatedBookmark.index, 0);
    assert.equal((await domain.outboxRows()).length, 0);
});

test('20,000-item container with 5 dirty items uses fast anchor export without container merge or LIS', async () => {
    const harness = await createHarness({ planners: {} });
    const { coordinator, domain, simulator, gateway, store } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Big' });
    // Seed 20,000 logical nodes; only 5 are dirty and mapped to bookmarks.
    const total = 20000;
    const nodes = [];
    for (let index = 0; index < total; index++) {
        nodes.push({
            logicalId: `n${index}`,
            sessionId: 's1',
            kind: 'tab',
            containerId: 's1',
            label: (index + 1) * LABEL_GAP,
            revision: 1,
            url: `https://bulk.example/${index}`,
            title: `Bulk ${index}`
        });
    }
    domain.seedSimulatedNodes(nodes);
    // Create baseline bookmarks for 5 mapped items through the coordinator export.
    const dirtyIds = ['n100', 'n2000', 'n7000', 'n12000', 'n19999'];
    for (const logicalId of dirtyIds) {
        const linkBookmark = await gateway.create({ parentId: folder.id, title: `Bulk ${logicalId.slice(1)}`, url: `https://bulk.example/${logicalId.slice(1)}` });
        await domain.seedShadowLink({
            bookmarkId: linkBookmark.id,
            logicalId,
            kind: 'tab',
            baseTitle: `Bulk ${logicalId.slice(1)}`,
            baseUrl: `https://bulk.example/${logicalId.slice(1)}`,
            baseParentBookmarkId: folder.id,
            lastExportedRevision: 1,
            updatedAt: 1000
        });
    }
    const linksBefore = await domain.shadowLinks();
    const bookmarkByLogical = new Map(linksBefore.map(link => [link.logicalId, link.bookmarkId]));
    await domain.seedNodes(nodes.filter(node => dirtyIds.includes(node.logicalId)));
    // Update 3 content-only items and move 2 items using explicit semantic anchors.
    const plannerCounters = { mergeCalls: 0, lisCalls: 0, applyDiffCalls: 0 };
    const originalMerge = harness.coordinator._planners.mergeOrderWithLocalIntents;
    const originalLis = harness.coordinator._planners.computeMinimalOrderDiff;
    harness.coordinator._planners.mergeOrderWithLocalIntents = (...args) => {
        plannerCounters.mergeCalls++;
        return originalMerge(...args);
    };
    harness.coordinator._planners.computeMinimalOrderDiff = (...args) => {
        plannerCounters.lisCalls++;
        return originalLis(...args);
    };
    await domain.updateTabMetadata('n100', { title: 'N100 changed', url: 'https://n100-new.example/' });
    await domain.updateTabMetadata('n2000', { title: 'N2000 changed', url: 'https://n2000-new.example/' });
    await domain.updateTabMetadata('n7000', { title: 'N7000 changed', url: 'https://n7000-new.example/' });
    // Local moves: n12000 after n100 (explicit anchor mapped), n19999 before n2000.
    const outboxBefore = await domain.outboxRows();
    const existing12000 = outboxBefore.find(row => row.logicalId === 'n12000');
    const existing19999 = outboxBefore.find(row => row.logicalId === 'n19999');
    await domain.seedOutbox({
        logicalId: 'n12000',
        seq: 501,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: bookmarkByLogical.get('n12000'),
        dirtyContent: false,
        dirtyPosition: true,
        dirtyGroupMeta: false,
        anchorLogicalId: 'n100',
        positionRelation: 'after',
        tombstone: null,
        revision: 2
    });
    await domain.seedOutbox({
        logicalId: 'n19999',
        seq: 502,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: bookmarkByLogical.get('n19999'),
        dirtyContent: false,
        dirtyPosition: true,
        dirtyGroupMeta: false,
        anchorLogicalId: 'n2000',
        positionRelation: 'before',
        tombstone: null,
        revision: 2
    });
    await domain.seedNodes([
        { ...nodes.find(node => node.logicalId === 'n12000'), containerId: 's1', label: (12001) * LABEL_GAP },
        { ...nodes.find(node => node.logicalId === 'n19999'), containerId: 's1', label: (20000) * LABEL_GAP }
    ]);
    await coordinator.init();
    simulator.clearEvents();
    const beforeGetContainerPage = domain.calls.getContainerPage;
    const beforeApplyOrder = domain.calls.applyExternalContainerOrder;
    const status = await coordinator.flushNow();
    assert.equal(domain.calls.getContainerPage, beforeGetContainerPage, 'fast path never scans the whole container');
    assert.equal(domain.calls.applyExternalContainerOrder, beforeApplyOrder, 'fast path never calls order merge persistence');
    assert.equal(plannerCounters.mergeCalls, 0, 'fast path never runs mergeOrderWithLocalIntents');
    assert.equal(plannerCounters.lisCalls, 0, 'fast path never runs LIS planner');
    assert.equal(status.pendingOutboxCount, 0);
    // Content updates are in place (same IDs) and moves target only the dirty items.
    const n100Bookmark = await gateway.get(bookmarkByLogical.get('n100'));
    assert.equal(n100Bookmark.id, bookmarkByLogical.get('n100'));
    assert.equal(n100Bookmark.url, 'https://n100-new.example/');
    assert.equal(n100Bookmark.title, 'N100 changed');
    assert.equal((await gateway.get(bookmarkByLogical.get('n2000'))).url, 'https://n2000-new.example/');
    assert.equal((await gateway.get(bookmarkByLogical.get('n7000'))).url, 'https://n7000-new.example/');
    // Bookmarks for anchors remain in the same folder and moved items now sit relative to their anchor.
    const childrenAfter = await gateway.getChildren(folder.id);
    const ids = childrenAfter.map(child => child.id);
    const movedAfter = ids.indexOf(bookmarkByLogical.get('n12000'));
    const anchor100 = ids.indexOf(bookmarkByLogical.get('n100'));
    assert.equal(movedAfter, anchor100 + 1, 'n12000 placed immediately after n100');
    const movedBefore = ids.indexOf(bookmarkByLogical.get('n19999'));
    const anchor2000 = ids.indexOf(bookmarkByLogical.get('n2000'));
    assert.equal(movedBefore, anchor2000 - 1, 'n19999 placed immediately before n2000');
    // Only the 5 dirty items were touched during export: no bookmark creates were issued.
    assert.equal(simulator.events.filter(event => event.type === 'created').length, 0, 'fast export created no new bookmarks');
});

test('conflict-only path runs order merge and LIS when external reorder overlaps local position dirty flags', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Conflict' });
    // Create four mapped tabs A,B,C,D in bookmark order.
    const nodes = ['a', 'b', 'c', 'd'].map((name, index) => ({
        logicalId: name,
        sessionId: 's1',
        kind: 'tab',
        containerId: 's1',
        label: (index + 1) * LABEL_GAP,
        revision: 1,
        url: `https://${name}.example/`,
        title: name.toUpperCase()
    }));
    await domain.seedNodes(nodes);
    const bookmarks = new Map();
    for (const node of nodes) {
        const bookmark = await gateway.create({ parentId: folder.id, title: node.title, url: node.url });
        bookmarks.set(node.logicalId, bookmark.id);
        await domain.seedShadowLink({
            bookmarkId: bookmark.id,
            logicalId: node.logicalId,
            kind: 'tab',
            baseTitle: node.title,
            baseUrl: node.url,
            baseParentBookmarkId: folder.id,
            lastExportedRevision: 1,
            updatedAt: 1000
        });
    }
    await domain.store.runTransaction(['shadowContainers'], 'readwrite', tx => tx.put('shadowContainers', {
        containerId: 's1',
        bookmarkContainerId: folder.id,
        baseOrderHash: 'stale-base-hash',
        status: 'ok',
        updatedAt: 1000
    }));
    await coordinator.init();
    await coordinator.reconcileInboxNow(); // clear any initial? not needed, set stale hash intentionally below
    // Restore stale base hash to detect external reorder, then trigger external reorder [b,a,c,d].
    await domain.store.runTransaction(['shadowContainers'], 'readwrite', tx => tx.put('shadowContainers', {
        containerId: 's1',
        bookmarkContainerId: folder.id,
        baseOrderHash: 'stale-base-hash',
        status: 'ok',
        updatedAt: 1000
    }));
    await simulator.reorderChildren(folder.id, [bookmarks.get('b'), bookmarks.get('a'), bookmarks.get('c'), bookmarks.get('d')]);
    // Local move: d after b => IDB order a,b,d,c with dirtyPosition on d.
    await domain.moveNodes(['d'], 's1', { anchorLogicalId: 'b', relation: 'after' });
    // Wait for asynchronous inbox persistence triggered by the simulator event.
    await coordinator._inboxQueue;
    await new Promise(resolve => setImmediate(resolve));
    const plannerCounters = { mergeCalls: 0, lisCalls: 0, applyDiffCalls: 0 };
    const originalMerge = coordinator._planners.mergeOrderWithLocalIntents;
    const originalLis = coordinator._planners.computeMinimalOrderDiff;
    const originalDiff = coordinator._planners.applyOrderDiff;
    coordinator._planners.mergeOrderWithLocalIntents = (...args) => {
        plannerCounters.mergeCalls++;
        return originalMerge(...args);
    };
    coordinator._planners.computeMinimalOrderDiff = (...args) => {
        plannerCounters.lisCalls++;
        return originalLis(...args);
    };
    coordinator._planners.applyOrderDiff = (...args) => {
        plannerCounters.applyDiffCalls++;
        return originalDiff(...args);
    };
    let outboxDuringApply = null;
    domain.hooks.onApplyExternalContainerOrder = async ({ outboxSnapshot }) => {
        outboxDuringApply = outboxSnapshot;
    };
    await coordinator.flushNow();
    assert.equal(plannerCounters.mergeCalls, 1, 'overlap triggers mergeOrderWithLocalIntents once');
    assert.ok(plannerCounters.lisCalls >= 1, 'overlap triggers computeMinimalOrderDiff');
    assert.ok(plannerCounters.applyDiffCalls >= 1, 'overlap triggers applyOrderDiff');
    assert.ok(domain.calls.applyExternalContainerOrder >= 1);
    assert.equal(domain.lastApplyExternalContainerOrder.containerId, 's1');
    assert.deepEqual(domain.lastApplyExternalContainerOrder.orderedLogicalIds, ['b', 'd', 'a', 'c']);
    assert.ok(outboxDuringApply?.some(row => row.logicalId === 'd' && row.dirtyPosition === true), 'applyExternalContainerOrder preserves pending outbox flags');
    const finalBookmarkOrder = (await gateway.getChildren(folder.id)).map(child => child.id);
    assert.deepEqual(finalBookmarkOrder, [bookmarks.get('b'), bookmarks.get('d'), bookmarks.get('a'), bookmarks.get('c')]);
    const idbOrder = (await domain.nodesIn('s1')).map(node => node.logicalId);
    assert.deepEqual(idbOrder, ['b', 'd', 'a', 'c']);
    assert.equal((await domain.outboxRows()).length, 0);
    await coordinator.reconcileInboxNow();
    assert.equal((await domain.inboxRows()).length, 0, 'inbox container flag cleared after export refresh');
});

test('conditional outbox delete keeps a newer domain edit enqueued during bookmark operations', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, counted, gateway } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Conditional' });
    const created = await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://v1.example/', title: 'V1' });
    const logicalId = created.value.logicalId;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === logicalId);
    // Update to V2; hook the gateway update so a newer V3 domain write lands during bookmark API execution.
    await domain.updateTabMetadata(logicalId, { title: 'V2', url: 'https://v2.example/' });
    const originalUpdate = gateway.update.bind(gateway);
    let injected = false;
    gateway.update = async (id, changes) => {
        const result = await originalUpdate(id, changes);
        if (!injected) {
            injected = true;
            await domain.updateTabMetadata(logicalId, { title: 'V3', url: 'https://v3.example/' });
        }
        return result;
    };
    const firstStatus = await coordinator.flushNow();
    assert.equal(injected, true);
    const remaining = await domain.outboxRows();
    assert.equal(remaining.length, 1, 'newer outbox row survives conditional delete');
    assert.ok(remaining[0].seq > 1, 'newer row carries a higher sequence');
    assert.equal(remaining[0].revision, 3);
    assert.equal(firstStatus.pendingOutboxCount, 1);
    // Bookmark was updated to V2 during first pass, then the second flush applies V3 and clears the newer row.
    gateway.update = originalUpdate;
    assert.equal((await gateway.get(link.bookmarkId)).title, 'V2');
    await coordinator.flushNow();
    assert.equal((await gateway.get(link.bookmarkId)).title, 'V3');
    assert.equal((await gateway.get(link.bookmarkId)).url, 'https://v3.example/');
    assert.equal((await domain.outboxRows()).length, 0);
});

test('creation persists shadowLinks before outbox deletion and claims a unique unmapped bookmark after a simulated crash', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, counted, gateway, store } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Crash' });
    await domain.seedNode({ logicalId: 'crashed', sessionId: 's1', kind: 'tab', containerId: 's1', label: LABEL_GAP, revision: 1, url: 'https://recovered.example/', title: 'Recovered' });
    // Simulate worker crash after chrome.bookmarks.create succeeded but before shadowLinks/outbox commit:
    // the bookmark exists unclaimed in the intended session folder and the outbox still has bookmarkId null.
    const orphan = await simulator.create({ parentId: folder.id, title: 'Recovered', url: 'https://recovered.example/' });
    await domain.seedOutbox({
        logicalId: 'crashed',
        seq: 77,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: null,
        dirtyContent: true,
        dirtyPosition: true,
        dirtyGroupMeta: false,
        anchorLogicalId: null,
        positionRelation: null,
        tombstone: null,
        revision: 1
    });
    await coordinator.init();
    counted.resetCounts();
    await coordinator.flushNow();
    assert.equal(counted.counts.create || 0, 0, 'unique matching bookmark is claimed, not duplicated');
    const recoveredLink = await store.getByIndex('shadowLinks', 'byLogicalId', 'crashed');
    assert.equal(recoveredLink.bookmarkId, orphan.id);
    assert.equal((await domain.outboxRows()).length, 0);
    // Normal creation transaction ordering: shadowLinks persistence precedes outbox deletion.
    const created = await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://ordered.example/', title: 'Ordered' });
    const logicalId = created.value.logicalId;
    const transactionsBefore = store.transactionLog.length;
    await coordinator.flushNow();
    const newTransactions = store.transactionLog.slice(transactionsBefore);
    const orderedLink = await store.getByIndex('shadowLinks', 'byLogicalId', logicalId);
    const linkPutIndex = newTransactions.findIndex(tx => tx.operations.some(op => op.store === 'shadowLinks' && op.op === 'put' && op.key === orderedLink.bookmarkId));
    const outboxDeleteIndex = newTransactions.findIndex(tx => tx.operations.some(op => op.store === 'exportOutbox' && op.op === 'delete' && op.key === logicalId));
    assert.ok(linkPutIndex !== -1, 'shadowLinks put transaction recorded');
    assert.ok(outboxDeleteIndex !== -1, 'outbox delete transaction recorded');
    assert.ok(linkPutIndex < outboxDeleteIndex, 'new bookmark mapping is persisted before conditional outbox deletion');
});

test('own bookmark events do not echo into IDB or create repeat outbox work', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Echo' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://echo.example/', title: 'Echo' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    // Navigation-like local metadata update: own update event fires; reconcile must not overwrite IDB or recreate outbox.
    await domain.updateTabMetadata(tab.logicalId, { title: 'Echo navigated', url: 'https://echo-navigated.example/' });
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const nodeAfter = await domain.getNode(tab.logicalId);
    assert.equal(nodeAfter.url, 'https://echo-navigated.example/');
    assert.equal(nodeAfter.title, 'Echo navigated');
    assert.equal((await domain.outboxRows()).length, 0);
    assert.equal((await domain.conflictRows()).filter(conflict => conflict.status === 'pending').length, 0);
    // A second reconcile converges with no bookmark mutations from the coordinator.
    const eventCount = simulator.events.length;
    await coordinator.reconcileInboxNow();
    await coordinator.reconcileInboxNow();
    assert.equal(simulator.events.length, eventCount, 'reconciliation does not mutate bookmarks');
    assert.equal((await domain.getNode(tab.logicalId)).url, 'https://echo-navigated.example/');
    assert.equal((await domain.inboxRows()).length, 0);
    assert.equal((await gateway.get(link.bookmarkId)).url, 'https://echo-navigated.example/');
});

test('external unmounted bookmark edit imports through applyExternalTabMetadata with empty outbox', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, counted } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'External' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://base.example/', title: 'Base' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    counted.resetCounts();
    await simulator.update(link.bookmarkId, { title: 'External title', url: 'https://external.example/' });
    counted.resetCounts(); // ignore the external test's own simulator.update call
    await coordinator.reconcileInboxNow();
    assert.equal(domain.calls.applyExternalTabMetadata, 1);
    const node = await domain.getNode(tab.logicalId);
    assert.equal(node.title, 'External title');
    assert.equal(node.url, 'https://external.example/');
    assert.equal(node.revision, 2);
    assert.equal((await domain.outboxRows()).length, 0, 'import-origin write creates no outbox row');
    assert.equal(['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counted.counts[key] || 0), 0), 0, 'coordinator performs no bookmark writes for an unmounted import');
    const updatedLink = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(updatedLink.baseTitle, 'External title');
    assert.equal(updatedLink.baseUrl, 'https://external.example/');
    assert.equal((await gateway.get(link.bookmarkId)).url, 'https://external.example/');
});

test('external live URL edit never auto-navigates and is recorded as a pending conflict', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Live' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://live-base.example/', title: 'Live Base' })).value;
    await domain.seedLiveLink(tab.logicalId, 42, 's1');
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    const beforeRevision = (await domain.getNode(tab.logicalId)).revision;
    await simulator.update(link.bookmarkId, { url: 'https://external-live.example/', title: 'External Live' });
    await coordinator.reconcileInboxNow();
    assert.equal(domain.calls.applyExternalTabMetadata, 0, 'live logical node is never externally overwritten');
    const node = await domain.getNode(tab.logicalId);
    assert.equal(node.url, 'https://live-base.example/');
    assert.equal(node.title, 'Live Base');
    assert.equal(node.revision, beforeRevision);
    const pending = (await domain.conflictRows()).filter(conflict => conflict.status === 'pending' && conflict.type === 'content');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].externalSnapshot.url, 'https://external-live.example/');
    assert.equal(pending[0].localSnapshot.live, true);
    assert.equal((await domain.outboxRows()).length, 0);
    assert.equal((await gateway.get(link.bookmarkId)).url, 'https://external-live.example/', 'bookmark external value is not overwritten automatically');
});

test('external unrelated reorder survives a local content-only export and is imported into IDB order', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, counted } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Reorder' });
    const nodes = ['a', 'b', 'c'].map((name, index) => ({
        logicalId: name,
        sessionId: 's1',
        kind: 'tab',
        containerId: 's1',
        label: (index + 1) * LABEL_GAP,
        revision: 1,
        url: `https://${name}.example/`,
        title: name.toUpperCase()
    }));
    await domain.seedNodes(nodes);
    const bookmarks = new Map();
    for (const node of nodes) {
        const bookmark = await gateway.create({ parentId: folder.id, title: node.title, url: node.url });
        bookmarks.set(node.logicalId, bookmark.id);
        await domain.seedShadowLink({
            bookmarkId: bookmark.id,
            logicalId: node.logicalId,
            kind: 'tab',
            baseTitle: node.title,
            baseUrl: node.url,
            baseParentBookmarkId: folder.id,
            lastExportedRevision: 1,
            updatedAt: 1000
        });
    }
    const initialOrderHash = await computeBookmarkOrderHash([bookmarks.get('a'), bookmarks.get('b'), bookmarks.get('c')]);
    await domain.store.runTransaction(['shadowContainers'], 'readwrite', tx => tx.put('shadowContainers', {
        containerId: 's1',
        bookmarkContainerId: folder.id,
        baseOrderHash: initialOrderHash,
        status: 'ok',
        updatedAt: 1000
    }));
    await coordinator.init();
    await simulator.reorderChildren(folder.id, [bookmarks.get('c'), bookmarks.get('a'), bookmarks.get('b')]);
    await domain.updateTabMetadata('a', { title: 'A changed', url: 'https://a-changed.example/' });
    await new Promise(resolve => setImmediate(resolve));
    await coordinator.flushNow();
    const bookmarkOrder = (await gateway.getChildren(folder.id)).map(child => child.id);
    assert.deepEqual(bookmarkOrder, [bookmarks.get('c'), bookmarks.get('a'), bookmarks.get('b')], 'external bookmark order survives content-only export with no moves');
    assert.equal(simulator.events.filter(event => event.type === 'moved').length, 0, 'no bookmark moves were issued');
    const updatedA = await gateway.get(bookmarks.get('a'));
    assert.equal(updatedA.title, 'A changed');
    assert.equal(updatedA.id, bookmarks.get('a'));
    const idbOrder = (await domain.nodesIn('s1')).map(node => node.logicalId);
    assert.deepEqual(idbOrder, ['c', 'a', 'b'], 'inbox reconciliation imported the external order into IDB labels');
    assert.equal((await domain.outboxRows()).length, 0);
    assert.equal((await domain.inboxRows()).length, 0);
});

test('manual bookmark added in managed folder imports once and links; outside root is ignored', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, counted } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Manual' });
    const existing = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://existing.example/', title: 'Existing' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const manual = await simulator.create({ parentId: folder.id, title: 'Manual tab', url: 'https://manual.example/' });
    const outside = await simulator.create({ parentId: '1', title: 'Outside', url: 'https://outside.example/' });
    counted.resetCounts();
    await coordinator.reconcileInboxNow();
    assert.equal(domain.calls.importExternalTab, 1, 'manual bookmark imported once');
    const importedLink = (await domain.shadowLinks()).find(link => link.bookmarkId === manual.id);
    assert.ok(importedLink);
    assert.equal(importedLink.kind, 'tab');
    assert.equal(importedLink.baseTitle, 'Manual tab');
    assert.equal(importedLink.baseUrl, 'https://manual.example/');
    assert.equal(importedLink.baseParentBookmarkId, folder.id);
    const importedNode = await domain.getNode(importedLink.logicalId);
    assert.equal(importedNode.url, 'https://manual.example/');
    assert.equal(importedNode.containerId, 's1');
    assert.equal(importedNode.title, 'Manual tab');
    assert.equal((await domain.outboxRows()).length, 0, 'manual import creates no outbox row');
    assert.equal((await domain.shadowLinks()).some(link => link.bookmarkId === outside.id), false, 'bookmark outside managed root is ignored');
    assert.equal((await domain.getNode(importedLink.logicalId)).sessionId, 's1');
    // Reconcile again must not duplicate import or rewrite bookmark.
    await coordinator.reconcileInboxNow();
    assert.equal(domain.calls.importExternalTab, 1);
    assert.equal((await domain.shadowLinks()).filter(link => link.logicalId === importedLink.logicalId).length, 1);
    assert.equal((await gateway.get(manual.id)).url, 'https://manual.example/');
    assert.equal((await domain.inboxRows()).length, 0);
    assert.equal(['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counted.counts[key] || 0), 0), 0, 'reconcile issues no bookmark mutations');
});

test('external deletion confirm keeps logical node, restore-bookmark recreates mapping, delete-logical needs confirmation', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, counted } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Delete' });
    const tabA = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://a.example/', title: 'A' })).value;
    const tabB = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://b.example/', title: 'B' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const links = await domain.shadowLinks();
    const linkA = links.find(link => link.logicalId === tabA.logicalId);
    const linkB = links.find(link => link.logicalId === tabB.logicalId);
    // External deletion of A.
    await simulator.remove(linkA.bookmarkId);
    counted.resetCounts();
    await coordinator.reconcileInboxNow();
    assert.equal(['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counted.counts[key] || 0), 0), 0, 'confirm policy neither deletes IDB nor recreates bookmark immediately');
    const conflicts = (await domain.conflictRows()).filter(conflict => conflict.status === 'pending' && conflict.type === 'delete');
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].logicalId, tabA.logicalId);
    assert.equal(conflicts[0].bookmarkId, linkA.bookmarkId);
    assert.ok(await domain.getNode(tabA.logicalId), 'logical record remains');
    assert.equal(await simulator.get(linkA.bookmarkId).then(() => true, () => false), false, 'bookmark not immediately recreated');
    assert.equal((await domain.outboxRows()).length, 0);
    // restore-bookmark recreates a new bookmark with a new ID and new shadow link.
    const restored = await coordinator.resolveConflict(conflicts[0].conflictId, 'restore-bookmark');
    assert.equal(restored.status, 'resolved');
    assert.notEqual(restored.bookmarkId, linkA.bookmarkId, 'restore creates a new bookmark ID');
    const recreated = await gateway.get(restored.bookmarkId);
    assert.equal(recreated.title, 'A');
    assert.equal(recreated.url, 'https://a.example/');
    assert.equal(recreated.parentId, folder.id);
    const newLinkA = (await domain.shadowLinks()).find(link => link.logicalId === tabA.logicalId);
    assert.equal(newLinkA.bookmarkId, restored.bookmarkId);
    assert.equal(newLinkA.baseTitle, 'A');
    assert.equal(newLinkA.baseUrl, 'https://a.example/');
    assert.equal((await domain.conflictRows()).find(conflict => conflict.conflictId === conflicts[0].conflictId).status, 'resolved');
    // External deletion of B, then delete-logical requires explicit confirmation.
    await simulator.remove(linkB.bookmarkId);
    await coordinator.reconcileInboxNow();
    const conflictB = (await domain.conflictRows()).find(conflict => conflict.status === 'pending' && conflict.type === 'delete' && conflict.logicalId === tabB.logicalId);
    assert.ok(conflictB);
    let confirmationError = null;
    try {
        await coordinator.resolveConflict(conflictB.conflictId, 'delete-logical', { confirmed: false });
    } catch (error) {
        confirmationError = error;
    }
    assert.equal(confirmationError?.code, 'CONFIRMATION_REQUIRED');
    assert.ok(await domain.getNode(tabB.logicalId), 'unconfirmed delete-logical leaves logical record intact');
    assert.equal(domain.calls.deleteNodes, 0);
    const deleted = await coordinator.resolveConflict(conflictB.conflictId, 'delete-logical', { confirmed: true });
    assert.equal(deleted.status, 'resolved');
    assert.equal(domain.calls.deleteNodes, 1);
    assert.equal(await domain.getNode(tabB.logicalId), null);
    assert.equal((await domain.conflictRows()).find(conflict => conflict.conflictId === conflictB.conflictId).status, 'resolved');
    // dismiss-keep-detached on another deletion keeps logical node without a shadow link.
    const tabC = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://c.example/', title: 'C' })).value;
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const linkC = (await domain.shadowLinks()).find(link => link.logicalId === tabC.logicalId);
    await simulator.remove(linkC.bookmarkId);
    await coordinator.reconcileInboxNow();
    const conflictC = (await domain.conflictRows()).find(conflict => conflict.status === 'pending' && conflict.logicalId === tabC.logicalId);
    const dismissed = await coordinator.resolveConflict(conflictC.conflictId, 'dismiss-keep-detached');
    assert.equal(dismissed.status, 'resolved');
    assert.ok(await domain.getNode(tabC.logicalId));
    assert.equal((await domain.shadowLinks()).some(link => link.logicalId === tabC.logicalId), false);
    assert.equal(await simulator.get(linkC.bookmarkId).then(() => true, () => false), false);
});

test('group folder deletion moves surviving children out before removal and never removes a non-empty folder', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, counted, store } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Groups' });
    const group = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Doomed', color: 'red' })).value;
    const childA = (await domain.createTab({ sessionId: 's1', containerId: group.logicalId, url: 'https://child-a.example/', title: 'Child A' })).value;
    const childB = (await domain.createTab({ sessionId: 's1', containerId: group.logicalId, url: 'https://child-b.example/', title: 'Child B' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const links = await domain.shadowLinks();
    const groupLink = links.find(link => link.logicalId === group.logicalId);
    const childALink = links.find(link => link.logicalId === childA.logicalId);
    const childBLink = links.find(link => link.logicalId === childB.logicalId);
    assert.equal((await gateway.getChildren(groupLink.bookmarkId)).length, 2);
    // Local deletion of the group node while children survive logically and in bookmarks.
    await domain.deleteNodes([group.logicalId]);
    // Wrap gateway.remove to assert it is never called on a non-empty folder.
    const originalRemove = gateway.remove.bind(gateway);
    const removeCalls = [];
    gateway.remove = async id => {
        removeCalls.push(id);
        const children = await simulator.getChildren(id).catch(() => []);
        assert.equal(children.length, 0, `refusing to remove non-empty folder ${id}`);
        return originalRemove(id);
    };
    await coordinator.flushNow();
    assert.deepEqual(removeCalls, [groupLink.bookmarkId]);
    assert.equal(await simulator.get(groupLink.bookmarkId).then(() => true, () => false), false, 'empty group folder removed');
    const parentChildren = (await gateway.getChildren(folder.id)).map(child => child.id);
    assert.ok(parentChildren.includes(childALink.bookmarkId), 'child A bookmark survived in parent folder');
    assert.ok(parentChildren.includes(childBLink.bookmarkId), 'child B bookmark survived in parent folder');
    assert.equal((await gateway.get(childALink.bookmarkId)).url, 'https://child-a.example/');
    assert.equal((await domain.outboxRows()).length, 0);
    // Non-empty guard: simulate a child move that fails; folder must stay and a folder conflict must be recorded.
    const group2 = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Guarded', color: 'green' })).value;
    const guardedChild = (await domain.createTab({ sessionId: 's1', containerId: group2.logicalId, url: 'https://guarded.example/', title: 'Guarded child' })).value;
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const group2Link = (await domain.shadowLinks()).find(link => link.logicalId === group2.logicalId);
    await domain.deleteNodes([group2.logicalId]);
    const originalMove = gateway.move.bind(gateway);
    gateway.move = async (id, destination) => {
        if (id === (await domain.shadowLinks()).find(link => link.logicalId === guardedChild.logicalId).bookmarkId) {
            throw new Error('simulated move failure');
        }
        return originalMove(id, destination);
    };
    await coordinator.flushNow();
    gateway.move = originalMove;
    gateway.remove = originalRemove;
    const remainingChildren = await simulator.getChildren(group2Link.bookmarkId);
    assert.equal(remainingChildren.length, 1, 'non-empty folder is preserved when child move fails');
    const folderConflicts = (await domain.conflictRows()).filter(conflict => conflict.status === 'pending' && conflict.type === 'folder');
    assert.equal(folderConflicts.length, 1);
    assert.equal(folderConflicts[0].bookmarkId, group2Link.bookmarkId);
    assert.ok((await domain.outboxRows()).some(row => row.logicalId === group2.logicalId && row.operation === 'delete'), 'uncompleted delete outbox retained');
});

test('whole session folder removal externally sets missing-folder and one session-folder conflict without wiping IDB', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, counted } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Missing' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://keep.example/', title: 'Keep' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    counted.resetCounts();
    await simulator.removeTree(folder.id);
    await new Promise(resolve => setImmediate(resolve));
    await coordinator.reconcileInboxNow();
    const containers = await domain.shadowContainers();
    const sessionContainer = containers.find(container => container.containerId === 's1');
    assert.equal(sessionContainer.status, 'missing-folder');
    const conflicts = await domain.conflictRows();
    assert.equal(conflicts.filter(conflict => conflict.status === 'pending' && conflict.type === 'session-folder').length, 1);
    assert.equal(conflicts.filter(conflict => conflict.status === 'pending' && conflict.type === 'delete').length, 0, 'child removals are covered by the single session-folder conflict');
    assert.ok(await domain.getNode(tab.logicalId), 'logical node retained');
    assert.equal((await domain.nodesIn('s1')).length, 1);
    assert.equal(['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counted.counts[key] || 0), 0), 0, 'no silent folder recreation');
    assert.equal(coordinator.getStatus().missingFolderCount, 1);
    assert.equal(typeof coordinator.getStatus().then, 'undefined', 'getStatus returns a plain non-thenable snapshot');
    const freshStatus = await coordinator.refreshStatus();
    assert.equal(freshStatus.missingFolderCount, 1);
    assert.equal(freshStatus.unresolvedConflictCount, 1);
    // A local dirty edit in the missing-folder session must not recreate bookmarks or clear outbox.
    await domain.updateTabMetadata(tab.logicalId, { title: 'Keep edited', url: 'https://keep-edited.example/' });
    counted.resetCounts();
    await coordinator.flushNow();
    assert.equal(['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counted.counts[key] || 0), 0), 0);
    assert.ok((await domain.outboxRows()).some(row => row.logicalId === tab.logicalId));
    assert.equal(await gateway.getChildren('1').then(children => children.some(child => child.id === folder.id), () => false), false);
});

test('batchSize yields and commits conditional slices while chained new items anchor to persisted created bookmarks', async () => {
    const harness = await createHarness({ settings: { batchSize: 2 } });
    const { coordinator, domain, gateway, store, simulator } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Slices' });
    const first = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://slice-1.example/', title: 'Slice 1' })).value;
    const chained = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://slice-2.example/', title: 'Slice 2', anchorLogicalId: first.logicalId, relation: 'after' })).value;
    for (let index = 3; index <= 5; index++) {
        await domain.createTab({ sessionId: 's1', containerId: 's1', url: `https://slice-${index}.example/`, title: `Slice ${index}` });
    }
    await coordinator.init();
    const beforeLog = store.transactionLog.length;
    const status = await coordinator.flushNow();
    assert.equal(status.pendingOutboxCount, 0);
    const txSince = store.transactionLog.slice(beforeLog);
    const sliceDeletes = txSince.filter(tx => tx.operations.some(op => op.store === 'exportOutbox' && op.op === 'delete'));
    assert.ok(sliceDeletes.length >= 2, `bounded batchSize=2 committed multiple outbox slices (${sliceDeletes.length})`);
    const children = await gateway.getChildren(folder.id);
    assert.deepEqual(children.map(child => child.title), ['Slice 1', 'Slice 2', 'Slice 3', 'Slice 4', 'Slice 5']);
    const links = await domain.shadowLinks();
    assert.equal(links.length, 5);
    assert.ok(links.some(link => link.logicalId === chained.logicalId));
    assert.equal((await domain.outboxRows()).length, 0);
    // No container scan or merge happened on the fast path.
    assert.equal(domain.calls.getContainerPage, 0);
    assert.equal(domain.calls.applyExternalContainerOrder, 0);
    assert.equal(simulator.events.filter(event => event.type === 'removed').length, 0);
});

test('partial bookmark failure retains uncompleted outbox, records lastError and schedules retry backoff', async () => {
    const harness = await createHarness();
    const { coordinator, domain, gateway, timers } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Failure' });
    const first = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://ok.example/', title: 'OK' })).value;
    const second = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://fail.example/', title: 'Fail' })).value;
    await coordinator.init();
    const originalCreate = gateway.create.bind(gateway);
    let createCalls = 0;
    let failedTarget = null;
    gateway.create = async details => {
        createCalls++;
        if (details.parentId === folder.id && details.url === 'https://fail.example/' && failedTarget === null) {
            failedTarget = details.url;
            throw new Error('simulated bookmark create failure');
        }
        return originalCreate(details);
    };
    const firstStatus = await coordinator.flushNow();
    assert.ok(String(firstStatus.lastError).includes('simulated bookmark create failure'));
    assert.equal(firstStatus.pendingOutboxCount, 1, 'uncompleted outbox entry retained after partial failure');
    const remaining = await domain.outboxRows();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].logicalId, second.logicalId);
    const firstLink = (await domain.shadowLinks()).find(link => link.logicalId === first.logicalId);
    assert.ok(firstLink, 'completed first item mapping persisted');
    assert.equal((await domain.shadowLinks()).some(link => link.logicalId === second.logicalId), false);
    const retryDelays = [...timers.timers.values()].map(timer => timer.at - timers.now);
    assert.ok(retryDelays.includes(30000), `exponential retry scheduled at 30s (${retryDelays.join(',')})`);
    gateway.create = originalCreate;
    const secondStatus = await coordinator.flushNow();
    assert.equal(secondStatus.lastError, null);
    assert.equal(secondStatus.pendingOutboxCount, 0);
    const failLink = (await domain.shadowLinks()).find(link => link.logicalId === second.logicalId);
    assert.equal((await gateway.get(failLink.bookmarkId)).url, 'https://fail.example/');
});

test('external cross-container moves import when clean, local dirty position wins, and moves outside root detach safely', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Moves' });
    const group1 = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'One', color: 'blue' })).value;
    const group2 = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Two', color: 'red' })).value;
    const group3 = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Three', color: 'green' })).value;
    const tabT = (await domain.createTab({ sessionId: 's1', containerId: group1.logicalId, url: 'https://move-t.example/', title: 'T' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const linkFor = async logicalId => (await domain.shadowLinks()).find(link => link.logicalId === logicalId);
    const tabLink = await linkFor(tabT.logicalId);
    const group2Link = await linkFor(group2.logicalId);
    const group3Link = await linkFor(group3.logicalId);
    // Clean cross-container move within managed folders imports via applyExternalMove.
    await simulator.move(tabLink.bookmarkId, { parentId: group2Link.bookmarkId, index: 0 });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    assert.equal(domain.calls.applyExternalMove, 1);
    const movedNode = await domain.getNode(tabT.logicalId);
    assert.equal(movedNode.containerId, group2.logicalId);
    assert.equal((await linkFor(tabT.logicalId)).baseParentBookmarkId, group2Link.bookmarkId);
    assert.equal((await gateway.get(tabLink.bookmarkId)).parentId, group2Link.bookmarkId);
    assert.equal((await domain.outboxRows()).length, 0);
    // Local dirty position pending wins over a conflicting external move and records conflict metadata.
    await domain.moveNodes([tabT.logicalId], group1.logicalId, { anchorLogicalId: null, relation: 'after' });
    await simulator.move(tabLink.bookmarkId, { parentId: group3Link.bookmarkId, index: 0 });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    assert.equal(domain.calls.applyExternalMove, 1, 'local dirty position prevents external move application');
    assert.equal((await domain.getNode(tabT.logicalId)).containerId, group1.logicalId);
    assert.equal((await gateway.get(tabLink.bookmarkId)).parentId, group3Link.bookmarkId, 'external bookmark stays where the user moved it until local export');
    assert.ok((await domain.conflictRows()).some(conflict => conflict.status === 'pending' && conflict.type === 'move' && conflict.logicalId === tabT.logicalId));
    assert.ok((await domain.outboxRows()).some(row => row.logicalId === tabT.logicalId && row.dirtyPosition === true));
    // Move outside every managed container detaches the shadow link but keeps logical node and bookmark.
    const tabU = (await domain.createTab({ sessionId: 's1', containerId: group1.logicalId, url: 'https://detach.example/', title: 'Detach' })).value;
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const linkU = await linkFor(tabU.logicalId);
    await simulator.move(linkU.bookmarkId, { parentId: '1', index: 0 });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    assert.ok(await domain.getNode(tabU.logicalId), 'logical record retained after external detachment');
    assert.equal((await domain.shadowLinks()).some(link => link.logicalId === tabU.logicalId), false, 'shadow link detached');
    assert.equal((await gateway.get(linkU.bookmarkId)).parentId, '1', 'external bookmark not followed or deleted');
});

test('local deletion of an externally modified bookmark keeps it and records a pending delete conflict', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'GuardedDelete' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://guarded-delete.example/', title: 'Guarded' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    await simulator.update(link.bookmarkId, { title: 'Externally Renamed', url: 'https://externally-renamed.example/' });
    await domain.deleteNodes([tab.logicalId]);
    await coordinator.flushNow();
    assert.equal(await gateway.get(link.bookmarkId).then(node => node.id), link.bookmarkId, 'externally modified bookmark is not silently removed');
    assert.ok((await domain.conflictRows()).some(conflict => conflict.status === 'pending' && conflict.type === 'delete' && conflict.logicalId === tab.logicalId));
    assert.ok((await domain.outboxRows()).some(row => row.logicalId === tab.logicalId && row.operation === 'delete'), 'pending delete outbox retained');
});

test('onImportBegan defers inbox processing until onImportEnded plus quiet delay', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, timers } = harness;
    simulator.onImportBegan = new SimulatedBookmarkEvent('onImportBegan');
    simulator.onImportEnded = new SimulatedBookmarkEvent('onImportEnded');
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'ImportEvents' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://before-import.example/', title: 'Before Import' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    simulator.onImportBegan.emit();
    await simulator.update(link.bookmarkId, { title: 'Imported', url: 'https://during-import.example/' });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    assert.equal((await domain.getNode(tab.logicalId)).url, 'https://before-import.example/', 'inbox deferred while import session is open');
    assert.ok((await domain.inboxRows()).length > 0, 'deferred inbox row retained');
    simulator.onImportEnded.emit();
    timers.advance(2000);
    await coordinator._operationTail;
    assert.equal((await domain.getNode(tab.logicalId)).url, 'https://during-import.example/', 'inbox processed after import end plus quiet delay');
    assert.equal((await domain.inboxRows()).length, 0);
});

test('BookmarkImporter initial import populates links/containers with empty outbox and zero flush writes; confirmed restore isolates target session', async () => {
    const harness = await createHarness();
    const { simulator, domain, gateway, store, coordinator, counted } = harness;
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const sessionFolder1 = await simulator.create({ parentId: root.id, title: 'Work' });
    const groupFolder = await simulator.create({ parentId: sessionFolder1.id, title: 'Dev [blue]' });
    await simulator.create({ parentId: sessionFolder1.id, title: 'Root tab', url: 'https://root.example/' });
    await simulator.create({ parentId: groupFolder.id, title: 'Inner tab', url: 'https://inner.example/' });
    const sessionFolder2 = await simulator.create({ parentId: root.id, title: 'Personal' });
    await simulator.create({ parentId: sessionFolder2.id, title: 'Home', url: 'https://home.example/' });
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 2222 });
    const discovered = await importer.discoverRoot();
    assert.equal(discovered.rootId, root.id);
    assert.ok(discovered.candidates.some(candidate => candidate.id === root.id));
    counted.resetCounts();
    simulator.clearEvents();
    const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
    assert.equal(imported.length, 2);
    assert.ok((counted.counts.getSubTree || 0) >= 1, 'importer reads the root subtree through the gateway');
    assert.equal((counted.counts.create || 0) + (counted.counts.update || 0) + (counted.counts.move || 0) + (counted.counts.remove || 0) + (counted.counts.removeTree || 0), 0, 'initial import never mutates bookmarks');
    assert.equal(simulator.events.filter(event => ['created', 'changed', 'moved', 'removed'].includes(event.type)).length, 0);
    assert.ok(imported.every(entry => entry.nodeCount >= 1 && entry.sessionId && entry.bookmarkFolderId));
    const links = await domain.shadowLinks();
    const containers = await domain.shadowContainers();
    assert.equal(links.length, 4);
    assert.equal(containers.length, 3);
    const workMapping = imported.find(entry => entry.bookmarkFolderId === sessionFolder1.id);
    const workContainer = containers.find(container => container.containerId === workMapping.sessionId);
    assert.equal(workContainer.bookmarkContainerId, sessionFolder1.id);
    assert.equal(workContainer.status, 'ok');
    assert.ok(/^[0-9a-f]{64}$/.test(workContainer.baseOrderHash), 'SHA-256 base order hash initialized');
    const groupLink = links.find(link => link.bookmarkId === groupFolder.id);
    assert.equal(groupLink.kind, 'group');
    assert.equal(groupLink.baseParentBookmarkId, sessionFolder1.id);
    const groupContainer = containers.find(container => container.containerId === groupLink.logicalId);
    assert.equal(groupContainer.bookmarkContainerId, groupFolder.id);
    assert.equal((await domain.outboxRows()).length, 0, 'initial import leaves outbox empty');
    // Immediate flush after import issues zero bookmark creates/moves/updates.
    await coordinator.init();
    counted.resetCounts();
    await coordinator.flushNow();
    assert.equal(
        ['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counted.counts[key] || 0), 0),
        0,
        'flush after initial import performs zero bookmark writes (only per-session gateway.get mirror checks are allowed)'
    );
    // Explicit restore rejects without confirmed:true.
    let restoreError = null;
    try {
        await importer.restoreSession({ sessionId: workMapping.sessionId, bookmarkFolderId: sessionFolder1.id });
    } catch (error) {
        restoreError = error;
    }
    assert.equal(restoreError?.code, 'CONFIRMATION_REQUIRED');
    // Seed outbox rows for both sessions to verify restore clears only target-session outbox rows.
    const otherMapping = imported.find(entry => entry.bookmarkFolderId === sessionFolder2.id);
    const workNode = (await domain.nodesIn(workMapping.sessionId))[0];
    const otherNode = (await domain.nodesIn(otherMapping.sessionId))[0];
    await domain.seedOutbox({
        logicalId: workNode.logicalId,
        seq: 1,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: (await domain.shadowLinks()).find(link => link.logicalId === workNode.logicalId)?.bookmarkId ?? null,
        dirtyContent: true,
        dirtyPosition: false,
        dirtyGroupMeta: false,
        anchorLogicalId: null,
        positionRelation: null,
        tombstone: null,
        revision: 9
    });
    await domain.seedOutbox({
        logicalId: otherNode.logicalId,
        seq: 2,
        operation: 'upsert',
        nodeKind: 'tab',
        bookmarkId: (await domain.shadowLinks()).find(link => link.logicalId === otherNode.logicalId)?.bookmarkId ?? null,
        dirtyContent: true,
        dirtyPosition: false,
        dirtyGroupMeta: false,
        anchorLogicalId: null,
        positionRelation: null,
        tombstone: null,
        revision: 9
    });
    const oldWorkNodeIds = new Set((await domain.nodesIn(workMapping.sessionId)).map(node => node.logicalId));
    // Change the bookmark folder content before restore so restored nodes differ from old ones.
    await simulator.create({ parentId: sessionFolder1.id, title: 'Added before restore', url: 'https://added.example/' });
    const restored = await importer.restoreSession({ sessionId: workMapping.sessionId, bookmarkFolderId: sessionFolder1.id, confirmed: true });
    assert.equal(restored.sessionId, workMapping.sessionId);
    assert.equal(restored.bookmarkFolderId, sessionFolder1.id);
    assert.ok(restored.nodeCount >= 3);
    const newWorkNodes = await store.getAllByIndex('nodes', 'bySessionId', workMapping.sessionId);
    assert.equal(newWorkNodes.length, restored.nodeCount);
    assert.ok(newWorkNodes.some(node => node.title === 'Added before restore'));
    assert.equal(newWorkNodes.some(node => oldWorkNodeIds.has(node.logicalId)), false, 'old target session nodes replaced');
    const outboxAfterRestore = await domain.outboxRows();
    assert.equal(outboxAfterRestore.some(row => oldWorkNodeIds.has(row.logicalId) || row.logicalId === workNode.logicalId), false, 'target-session outbox rows cleared after import');
    assert.ok(outboxAfterRestore.some(row => row.logicalId === otherNode.logicalId), 'other session outbox row preserved');
    const otherNodesStill = await domain.nodesIn(otherMapping.sessionId);
    assert.equal(otherNodesStill.length, 1);
    assert.equal(otherNodesStill[0].url, 'https://home.example/');
    const newLinks = await domain.shadowLinks();
    assert.ok(newLinks.some(link => link.baseTitle === 'Added before restore' && link.baseUrl === 'https://added.example/'));
    assert.ok(newLinks.some(link => link.logicalId === otherNode.logicalId), 'other session shadow link preserved');
    const workLinkForRestored = newLinks.find(link => link.logicalId === newWorkNodes.find(node => node.title === 'Root tab').logicalId);
    assert.equal(workLinkForRestored.bookmarkId, (await simulator.getChildren(sessionFolder1.id)).find(child => child.title === 'Root tab').id);
});

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

test('C1 outbox ack runs inside domain.runExclusive and waits for a concurrent exclusive lock without nested mutations', async () => {
    const harness = await createHarness();
    const { coordinator, domain, gateway, store, timeline } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Ack' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://v1.example/', title: 'V1' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    await domain.updateTabMetadata(tab.logicalId, { title: 'V2', url: 'https://v2.example/' });
    assert.equal((await store.readAll('exportOutbox')).length, 1);
    // Instrument the test double: nested domain mutations inside runExclusive must throw (and never occur in coordinator code).
    await assert.rejects(domain.runExclusive(async () => {
        await domain.moveNodes([tab.logicalId], 's1', { anchorLogicalId: null, relation: 'after' });
    }), /runExclusive/);
    domain.nestedMutationViolations.length = 0;
    timeline.length = 0;
    domain.exclusiveEvents.length = 0;

    const bgGate = deferred();
    let bgStarted = false;
    let laterMatPromise = null;
    // During the awaited gateway.update, start another exclusive task that holds the shared mutex.
    const originalUpdate = gateway.update.bind(gateway);
    gateway.update = async (id, changes) => {
        const updated = await originalUpdate(id, changes);
        if (id === link.bookmarkId) {
            bgStarted = true;
            domain.simulateBackgroundExclusive({ gate: bgGate.promise }).catch(() => {});
        }
        return updated;
    };
    domain.hooks.onExclusiveStart = () => {
        // A later exclusive task raised exactly when ack receives the exclusive gate must wait for ack to exit.
        laterMatPromise = domain.simulateBackgroundExclusive();
    };
    const flushPromise = coordinator.flushNow();
    // Wait until the concurrent exclusive task has acquired the mutex and gateway update has run.
    for (let guard = 0; guard < 200 && !(bgStarted && timeline.some(entry => entry.op === 'background-exclusive-enter')); guard++) {
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(bgStarted, true);
    assert.ok(timeline.some(entry => entry.op === 'background-exclusive-enter'));
    assert.equal(timeline.some(entry => entry.op === 'exclusive-enter'), false, 'ack cannot enter exclusive while another exclusive task holds the mutex');
    assert.equal((await store.readAll('exportOutbox')).length, 1, 'outbox row not acknowledged while the other exclusive task holds the mutex');
    bgGate.resolve();
    await flushPromise;
    assert.ok(laterMatPromise, 'exclusive hook scheduled a later exclusive task');
    await laterMatPromise;
    const exclusiveEnter = timeline.findIndex(entry => entry.op === 'exclusive-enter');
    const exclusiveExit = timeline.findIndex(entry => entry.op === 'exclusive-exit');
    assert.ok(exclusiveEnter !== -1 && exclusiveExit > exclusiveEnter);
    const lastBgEnter = timeline.map(entry => entry.op).lastIndexOf('background-exclusive-enter');
    assert.ok(lastBgEnter > exclusiveExit, `later exclusive task (${lastBgEnter}) cannot interleave before exclusive exit (${exclusiveExit})`);
    assert.equal(domain.nestedMutationViolations.length, 0, 'coordinator never calls a domain mutation inside domain.runExclusive');
    assert.equal((await store.readAll('exportOutbox')).length, 0);
    assert.equal((await gateway.get(link.bookmarkId)).title, 'V2');
});

test('C1 a higher-seq outbox row materialized before exclusive ack is preserved', async () => {
    const harness = await createHarness();
    const { coordinator, domain, gateway, store } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'HigherSeq' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://seq1.example/', title: 'Seq1' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    await domain.updateTabMetadata(tab.logicalId, { title: 'Seq2', url: 'https://seq2.example/' });
    const exportedSeq = (await domain.outboxRows())[0].seq;
    const originalUpdate = gateway.update.bind(gateway);
    gateway.update = async (id, changes) => {
        const updated = await originalUpdate(id, changes);
        if (id === link.bookmarkId) {
            await domain.updateTabMetadata(tab.logicalId, { title: 'Seq3', url: 'https://seq3.example/' });
        }
        return updated;
    };
    const status = await coordinator.flushNow();
    const remaining = await domain.outboxRows();
    assert.equal(remaining.length, 1);
    assert.ok(remaining[0].seq > exportedSeq, 'newer outbox row carries a higher seq');
    assert.equal(remaining[0].revision, 3);
    assert.ok(domain.exclusiveEvents.some(event => event.type === 'runExclusive-enter'));
    assert.equal(status.pendingOutboxCount, 1);
    gateway.update = originalUpdate;
    await coordinator.flushNow();
    assert.equal((await gateway.get(link.bookmarkId)).title, 'Seq3');
    assert.equal((await domain.outboxRows()).length, 0);
});

test('I1 inbox writes and deletes share one serial task queue so an event during reconciliation survives', async () => {
    const harness = await createHarness();
    const { coordinator, domain, gateway, simulator } = harness;
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'InboxSerial' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://base.example/', title: 'Base' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    await simulator.update(link.bookmarkId, { title: 'First external', url: 'https://first.example/' });
    await coordinator._inboxQueue;
    const paused = deferred();
    const release = deferred();
    let pausedOnce = false;
    const originalGet = gateway.get.bind(gateway);
    let reconciliationReading = false;
    gateway.get = async id => {
        const result = await originalGet(id);
        if (id === link.bookmarkId && reconciliationReading && !pausedOnce) {
            pausedOnce = true;
            paused.resolve();
            await release.promise;
        }
        return result;
    };
    const originalReconcileNodeRow = coordinator._reconcileNodeRow.bind(coordinator);
    coordinator._reconcileNodeRow = async (row, ctx) => {
        reconciliationReading = true;
        try {
            return await originalReconcileNodeRow(row, ctx);
        } finally {
            reconciliationReading = false;
        }
    };
    const reconcilePromise = coordinator.reconcileInboxNow();
    await paused.promise;
    // Reconciliation is paused mid-row; emit a newer event for the same bookmark while it is still running.
    await simulator.update(link.bookmarkId, { title: 'Second external', url: 'https://second.example/' });
    release.resolve();
    await reconcilePromise;
    await coordinator._inboxQueue;
    const survivingRows = await domain.inboxRows();
    assert.equal(survivingRows.length, 1, 'newer event remains queued in bookmarkInbox after reconciliation drains');
    assert.equal(survivingRows[0].latestEventType, 'changed');
    assert.equal(survivingRows[0].latestPayload.changeInfo.title, 'Second external');
    await coordinator.reconcileInboxNow();
    const node = await domain.getNode(tab.logicalId);
    assert.equal(node.title, 'Second external');
    assert.equal(node.url, 'https://second.example/');
    assert.equal((await domain.inboxRows()).length, 0);
    await coordinator.dispose();
});

test('C2 external B is preserved in shadowConflicts when local C dirtyContent overwrites via IDB-wins export', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'C2' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://a.example/', title: 'A' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(link.baseTitle, 'A');
    // External bookmark becomes B and its inbox event is queued (persisted) but not reconciled yet.
    await simulator.update(link.bookmarkId, { title: 'B', url: 'https://b.example/' });
    await coordinator._inboxQueue;
    // Local logical node becomes C (dirtyContent).
    await domain.updateTabMetadata(tab.logicalId, { title: 'C', url: 'https://c.example/' });
    await coordinator.flushNow();
    const updatedBookmark = await gateway.get(link.bookmarkId);
    assert.equal(updatedBookmark.title, 'C', 'IDB-wins local export updates the bookmark');
    assert.equal(updatedBookmark.url, 'https://c.example/');
    const updatedLink = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(updatedLink.baseTitle, 'C');
    assert.equal(updatedLink.baseUrl, 'https://c.example/');
    const conflicts = (await domain.conflictRows()).filter(conflict => conflict.type === 'content');
    assert.equal(conflicts.length, 1);
    const conflict = conflicts[0];
    assert.equal(conflict.externalSnapshot.title, 'B');
    assert.equal(conflict.externalSnapshot.url, 'https://b.example/');
    assert.equal(conflict.externalValue.title, 'B');
    assert.equal(conflict.localValue.title, 'C');
    assert.equal(conflict.base.title, 'A');
    assert.ok(store.readAll);
});

test('C3 position-only export keeps previous base A and does not promote external B; next inbox reconciliation imports B for unmounted node', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    simulator.onImportBegan = new SimulatedBookmarkEvent('onImportBegan');
    simulator.onImportEnded = new SimulatedBookmarkEvent('onImportEnded');
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'C3' });
    const tabA = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://a.example/', title: 'A' })).value;
    const tabOther = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://other.example/', title: 'Other' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const links = await domain.shadowLinks();
    const linkA = links.find(link => link.logicalId === tabA.logicalId);
    const linkOther = links.find(link => link.logicalId === tabOther.logicalId);
    // External bookmark title/url changes to B and its inbox event is queued.
    await simulator.update(linkA.bookmarkId, { title: 'B', url: 'https://b.example/' });
    await coordinator._inboxQueue;
    // Local position-only dirty intent (no dirtyContent) moving A after Other.
    await domain.moveNodes([tabA.logicalId], 's1', { anchorLogicalId: tabOther.logicalId, relation: 'after' });
    const outboxRow = (await domain.outboxRows()).find(row => row.logicalId === tabA.logicalId);
    assert.equal(outboxRow.dirtyContent, false);
    assert.equal(outboxRow.dirtyPosition, true);
    simulator.onImportBegan.emit();
    await coordinator.flushNow();
    const baseAfterExport = (await domain.shadowLinks()).find(link => link.logicalId === tabA.logicalId);
    assert.equal(baseAfterExport.baseTitle, 'A', 'position-only completion preserves previous baseTitle');
    assert.equal(baseAfterExport.baseUrl, 'https://a.example/', 'position-only completion preserves previous baseUrl');
    const nodeAfterExport = await domain.getNode(tabA.logicalId);
    assert.equal(nodeAfterExport.title, 'A', 'unmounted node not overwritten during export');
    assert.equal((await gateway.get(linkA.bookmarkId)).title, 'B', 'bookmark was moved without overwriting external B');
    const orderAfterExport = (await gateway.getChildren(folder.id)).map(child => child.id);
    assert.ok(orderAfterExport.indexOf(linkA.bookmarkId) > orderAfterExport.indexOf(linkOther.bookmarkId), 'position-only move applied');
    simulator.onImportEnded.emit();
    await coordinator.reconcileInboxNow();
    const nodeAfterReconcile = await domain.getNode(tabA.logicalId);
    assert.equal(nodeAfterReconcile.title, 'B');
    assert.equal(nodeAfterReconcile.url, 'https://b.example/');
    const baseAfterReconcile = (await domain.shadowLinks()).find(link => link.logicalId === tabA.logicalId);
    assert.equal(baseAfterReconcile.baseTitle, 'B');
    assert.equal(baseAfterReconcile.baseUrl, 'https://b.example/');
});

test('C4 external reorder during export before inbox persistence is not hidden by baseOrderHash and is applied next reconcile', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store } = harness;
    simulator.onImportBegan = new SimulatedBookmarkEvent('onImportBegan');
    simulator.onImportEnded = new SimulatedBookmarkEvent('onImportEnded');
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'C4' });
    const nodes = ['a', 'b', 'c'].map((name, index) => ({
        logicalId: name,
        sessionId: 's1',
        kind: 'tab',
        containerId: 's1',
        label: (index + 1) * LABEL_GAP,
        revision: 1,
        url: `https://${name}.example/`,
        title: name.toUpperCase()
    }));
    await domain.seedNodes(nodes);
    const bookmarks = new Map();
    for (const node of nodes) {
        const bookmark = await gateway.create({ parentId: folder.id, title: node.title, url: node.url });
        bookmarks.set(node.logicalId, bookmark.id);
        await domain.seedShadowLink({
            bookmarkId: bookmark.id,
            logicalId: node.logicalId,
            kind: 'tab',
            baseTitle: node.title,
            baseUrl: node.url,
            baseParentBookmarkId: folder.id,
            lastExportedRevision: 1,
            updatedAt: 1000
        });
    }
    const oldHash = await computeBookmarkOrderHash([bookmarks.get('a'), bookmarks.get('b'), bookmarks.get('c')]);
    await domain.store.runTransaction(['shadowContainers'], 'readwrite', tx => tx.put('shadowContainers', {
        containerId: 's1',
        bookmarkContainerId: folder.id,
        baseOrderHash: oldHash,
        status: 'ok',
        updatedAt: 1000
    }));
    await coordinator.init();
    await coordinator.reconcileInboxNow();
    const newOrderIds = [bookmarks.get('c'), bookmarks.get('a'), bookmarks.get('b')];
    const newHash = await computeBookmarkOrderHash(newOrderIds);
    const persistenceGate = deferred();
    let persistenceStartedResolve;
    const persistenceStarted = new Promise(resolve => {
        persistenceStartedResolve = resolve;
    });
    const originalPersist = coordinator._persistInboxEntries.bind(coordinator);
    coordinator._persistInboxEntries = async rows => {
        persistenceStartedResolve();
        await persistenceGate.promise;
        return originalPersist(rows);
    };
    await domain.updateTabMetadata('a', { title: 'A changed', url: 'https://a-changed.example/' });
    simulator.onImportBegan.emit();
    const originalUpdate = gateway.update.bind(gateway);
    let injected = false;
    gateway.update = async (id, changes) => {
        const updated = await originalUpdate(id, changes);
        if (id === bookmarks.get('a') && !injected) {
            injected = true;
            await simulator.reorderChildren(folder.id, newOrderIds);
        }
        return updated;
    };
    const flushPromise = coordinator.flushNow();
    await persistenceStarted;
    // Release persistence before the export's end-of-pass hash refresh awaits the inbox queue; generation check must still skip.
    persistenceGate.resolve();
    await flushPromise;
    assert.equal(injected, true);
    assert.deepEqual((await gateway.getChildren(folder.id)).map(child => child.id), newOrderIds);
    const containerBeforeReconcile = await store.read('shadowContainers', 's1');
    assert.equal(containerBeforeReconcile.baseOrderHash, oldHash, 'baseOrderHash must NOT be refreshed to hide the in-flight external reorder');
    assert.deepEqual((await domain.nodesIn('s1')).map(node => node.logicalId), ['a', 'b', 'c']);
    simulator.onImportEnded.emit();
    await coordinator.reconcileInboxNow();
    const idbOrder = (await domain.nodesIn('s1')).map(node => node.logicalId);
    assert.deepEqual(idbOrder, ['c', 'a', 'b'], 'external reorder is applied to IDB on subsequent reconcile');
    const containerAfterReconcile = await store.read('shadowContainers', 's1');
    assert.equal(containerAfterReconcile.baseOrderHash, newHash);
    assert.equal((await domain.inboxRows()).length, 0);
});

test('I4 disable during in-flight gateway.update cancels before gateway.move; re-enable never resumes old pass; dispose waits cleanup; status is plain', async () => {
    const harness = await createHarness();
    const { coordinator, domain, gateway, store, counted } = harness;
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Cancel' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://v1.example/', title: 'V1' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    await domain.updateTabMetadata(tab.logicalId, { title: 'V2', url: 'https://v2.example/' });
    await domain.moveNodes([tab.logicalId], 's1', { anchorLogicalId: null, relation: 'after' });
    const updateGate = deferred();
    let updateStartedResolve;
    const updateStarted = new Promise(resolve => {
        updateStartedResolve = resolve;
    });
    const originalUpdate = gateway.update.bind(gateway);
    let pausedOnce = false;
    gateway.update = async (id, changes) => {
        const updated = await originalUpdate(id, changes);
        if (id === link.bookmarkId && !pausedOnce) {
            pausedOnce = true;
            updateStartedResolve();
            await updateGate.promise;
        }
        return updated;
    };
    const moves = [];
    const originalMove = gateway.move.bind(gateway);
    let oldPassSettled = false;
    gateway.move = async (id, destination) => {
        moves.push({ id, beforeOldPassSettled: !oldPassSettled });
        return originalMove(id, destination);
    };
    const oldFlushPromise = coordinator.flushNow().then(value => {
        oldPassSettled = true;
        return value;
    });
    await updateStarted;
    const disablePromise = coordinator.setEnabled(false);
    await disablePromise;
    assert.equal(coordinator.getSettings().enabled, false);
    const writeMethods = ['create', 'update', 'move', 'remove'];
    const countsAtDisable = {};
    for (const method of writeMethods) countsAtDisable[method] = counted.counts[method] || 0;
    updateGate.resolve();
    await oldFlushPromise;
    for (const method of writeMethods) {
        assert.equal(counted.counts[method] || 0, countsAtDisable[method], `no ${method} bookmark calls issued after disable resolves`);
    }
    assert.equal(moves.length, 0, 'cancelled pass stops before gateway.move');
    // Re-enable after old cancelled pass settles: a fresh pass performs the pending move once.
    await coordinator.setEnabled(true);
    assert.equal(moves.length, 1, 'new pass created after re-enable performs exactly one move');
    assert.equal((await store.readAll('exportOutbox')).length, 0);
    // Dispose during an in-flight pass waits for cleanup and issues zero bookmark writes afterward.
    await domain.updateTabMetadata(tab.logicalId, { title: 'V3', url: 'https://v3.example/' });
    await domain.moveNodes([tab.logicalId], 's1', { anchorLogicalId: null, relation: 'after' });
    const disposeGate = deferred();
    let disposeUpdateStartedResolve;
    const disposeUpdateStarted = new Promise(resolve => {
        disposeUpdateStartedResolve = resolve;
    });
    pausedOnce = false;
    gateway.update = async (id, changes) => {
        const updated = await originalUpdate(id, changes);
        if (id === link.bookmarkId) {
            disposeUpdateStartedResolve();
            await disposeGate.promise;
        }
        return updated;
    };
    const disposeFlush = coordinator.flushNow().catch(() => null);
    await disposeUpdateStarted;
    const writesBeforeDispose = {};
    for (const method of writeMethods) writesBeforeDispose[method] = counted.counts[method] || 0;
    let disposed = false;
    const disposePromise = coordinator.dispose().then(result => {
        disposed = true;
        return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(disposed, false, 'dispose waits for active pass cleanup');
    disposeGate.resolve();
    await disposePromise;
    await disposeFlush;
    for (const method of writeMethods) {
        assert.equal(counted.counts[method] || 0, writesBeforeDispose[method], `in-flight update counted before dispose; no further ${method} calls during cleanup`);
    }
    // Additionally prove zero bookmark calls are issued strictly after dispose resolves.
    counted.resetCounts();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(counted.totalCalls(), 0, 'zero bookmark calls after dispose resolves');
    const status = coordinator.getStatus();
    assert.equal(typeof status.then, 'undefined', 'getStatus is a plain non-thenable snapshot');
    const refreshed = await coordinator.refreshStatus();
    assert.equal(typeof refreshed.then, 'undefined');
    assert.ok(Number.isInteger(refreshed.pendingOutboxCount));
});

test('I4 re-enable during old cancelled pass does not resume old pass', async () => {
    const harness = await createHarness();
    const { coordinator, domain, gateway } = harness;
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'ReenableDuringPass' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://v1.example/', title: 'V1' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    await domain.updateTabMetadata(tab.logicalId, { title: 'V2', url: 'https://v2.example/' });
    await domain.moveNodes([tab.logicalId], 's1', { anchorLogicalId: null, relation: 'after' });
    const updateGate = deferred();
    let updateStartedResolve;
    const updateStarted = new Promise(resolve => {
        updateStartedResolve = resolve;
    });
    const originalUpdate = gateway.update.bind(gateway);
    gateway.update = async (id, changes) => {
        const updated = await originalUpdate(id, changes);
        if (id === link.bookmarkId) {
            updateStartedResolve();
            await updateGate.promise;
        }
        return updated;
    };
    const moves = [];
    const originalMove = gateway.move.bind(gateway);
    let oldPassSettled = false;
    gateway.move = async (id, destination) => {
        moves.push({ beforeOldPassSettled: !oldPassSettled });
        return originalMove(id, destination);
    };
    const oldFlush = coordinator.flushNow().then(result => {
        oldPassSettled = true;
        return result;
    });
    await updateStarted;
    await coordinator.setEnabled(false);
    const reenablePromise = coordinator.setEnabled(true);
    updateGate.resolve();
    await oldFlush;
    assert.equal(moves.filter(entry => entry.beforeOldPassSettled).length, 0, 'old cancelled pass did not resume after re-enable');
    await reenablePromise;
    assert.equal(moves.length, 1, 'only the fresh post-re-enable pass moves the bookmark');
    assert.equal((await domain.outboxRows()).length, 0);
    await coordinator.dispose();
});

test('I2 restore-bookmark reuses still-existing bookmark (one bookmark, no orphan) and session-folder delete-logical calls deleteSession', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store, counted } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Reuse' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://reuse.example/', title: 'Reuse' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    // Simulate local delete vs externally modified conflict while the bookmark still exists.
    await store.runTransaction(['shadowConflicts', 'exportOutbox'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'reuse-conflict',
            type: 'delete',
            logicalId: tab.logicalId,
            bookmarkId: link.bookmarkId,
            localSnapshot: { operation: 'delete', tombstone: { title: 'Reuse', url: 'https://reuse.example/', parentBookmarkId: folder.id } },
            externalSnapshot: { bookmarkId: link.bookmarkId, title: 'Externally Modified', url: 'https://reuse.example/' },
            baseSnapshot: link,
            createdAt: 1500,
            status: 'pending'
        });
        tx.put('exportOutbox', {
            logicalId: tab.logicalId,
            seq: 77,
            operation: 'delete',
            nodeKind: 'tab',
            bookmarkId: link.bookmarkId,
            dirtyContent: false,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            tombstone: { title: 'Reuse', url: 'https://reuse.example/', parentBookmarkId: folder.id },
            revision: 2
        });
    });
    const bookmarkCountBefore = (await gateway.getChildren(folder.id)).length;
    const restored = await coordinator.resolveConflict('reuse-conflict', 'restore-bookmark');
    assert.equal(restored.status, 'resolved');
    assert.equal(restored.bookmarkId, link.bookmarkId, 'existing bookmark ID reused instead of creating a duplicate');
    const childrenAfter = await gateway.getChildren(folder.id);
    assert.equal(childrenAfter.length, bookmarkCountBefore, 'no second bookmark/orphan created');
    assert.equal(childrenAfter.filter(child => child.url === 'https://reuse.example/').length, 1);
    const reusedBookmark = await gateway.get(link.bookmarkId);
    assert.equal(reusedBookmark.title, 'Reuse', 'reused bookmark content updated to desired logical content');
    const linksForLogical = (await domain.shadowLinks()).filter(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(linksForLogical.length, 1);
    assert.equal(linksForLogical[0].bookmarkId, link.bookmarkId);
    assert.equal((await store.read('exportOutbox', tab.logicalId)), undefined, 'superseded outbox row conditionally cleared');

    // Session-folder delete-logical must require confirmation and call domain.deleteSession(sessionId).
    const session2Harness = await createHarness();
    const h2 = session2Harness;
    const { folder: folder2 } = await seedSessionWithFolder(h2, { sessionId: 's2', name: 'SessionDelete' });
    const tab2 = (await h2.domain.createTab({ sessionId: 's2', containerId: 's2', url: 'https://s2.example/', title: 'S2' })).value;
    await h2.coordinator.init();
    await h2.coordinator.flushNow();
    await h2.coordinator.reconcileInboxNow();
    await h2.simulator.removeTree(folder2.id);
    await new Promise(resolve => setImmediate(resolve));
    await h2.coordinator.reconcileInboxNow();
    const sessionConflict = (await h2.domain.conflictRows()).find(conflict => conflict.status === 'pending' && conflict.type === 'session-folder');
    assert.ok(sessionConflict);
    let unconfirmedError = null;
    try {
        await h2.coordinator.resolveConflict(sessionConflict.conflictId, 'delete-logical');
    } catch (error) {
        unconfirmedError = error;
    }
    assert.equal(unconfirmedError?.code, 'CONFIRMATION_REQUIRED');
    assert.equal(h2.domain.calls.deleteSession, 0);
    assert.equal(h2.domain.calls.deleteNodes, 0);
    const resolved = await h2.coordinator.resolveConflict(sessionConflict.conflictId, 'delete-logical', { confirmed: true });
    assert.equal(resolved.status, 'resolved');
    assert.equal(h2.domain.calls.deleteSession, 1);
    assert.equal(h2.domain.calls.deleteNodes, 0, 'session-folder never falls back to deleteNodes([sessionId])');
    assert.deepEqual(h2.domain.deleteSessionCalls, ['s2']);
    assert.equal(await h2.domain.getNode(tab2.logicalId), null, 'session nodes deleted');
    assert.equal(await h2.store.read('sessions', 's2'), undefined, 'session record deleted');
    assert.equal((await h2.domain.shadowContainers()).some(container => container.containerId === 's2'), false);
    assert.equal((await h2.domain.shadowLinks()).some(candidate => candidate.logicalId === tab2.logicalId), false);
    void simulator; void counted;
});

test('I5/I6 session-folder restore-bookmark rebuilds a coherent mirror and dismiss-keep-detached leaves missing-folder with no child exports', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store } = harness;
    const { root, folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Rebuild' });
    const group = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Group', color: 'blue' })).value;
    const rootTab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://root.example/', title: 'Root' })).value;
    const groupTab = (await domain.createTab({ sessionId: 's1', containerId: group.logicalId, url: 'https://group.example/', title: 'Group tab' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    await simulator.removeTree(folder.id);
    await new Promise(resolve => setImmediate(resolve));
    await coordinator.reconcileInboxNow();
    const conflict = (await domain.conflictRows()).find(entry => entry.status === 'pending' && entry.type === 'session-folder');
    assert.ok(conflict);
    // Dismiss on a copy first would resolve permanently; test dismiss on an independent harness.
    const dismissHarness = await createHarness();
    const { folder: dismissFolder } = await seedSessionWithFolder(dismissHarness, { sessionId: 'sd', name: 'Dismiss' });
    const dismissTab = (await dismissHarness.domain.createTab({ sessionId: 'sd', containerId: 'sd', url: 'https://dismiss.example/', title: 'Dismiss' })).value;
    await dismissHarness.coordinator.init();
    await dismissHarness.coordinator.flushNow();
    await dismissHarness.coordinator.reconcileInboxNow();
    await dismissHarness.simulator.removeTree(dismissFolder.id);
    await new Promise(resolve => setImmediate(resolve));
    await dismissHarness.coordinator.reconcileInboxNow();
    const dismissConflict = (await dismissHarness.domain.conflictRows()).find(entry => entry.status === 'pending' && entry.type === 'session-folder');
    const dismissed = await dismissHarness.coordinator.resolveConflict(dismissConflict.conflictId, 'dismiss-keep-detached');
    assert.equal(dismissed.status, 'resolved');
    const dismissedContainer = (await dismissHarness.domain.shadowContainers()).find(container => container.containerId === 'sd');
    assert.equal(dismissedContainer.status, 'missing-folder');
    const dismissedRecord = (await dismissHarness.domain.conflictRows()).find(entry => entry.conflictId === dismissConflict.conflictId);
    assert.equal(dismissedRecord.resolutionState, 'resolved-detached');
    await dismissHarness.domain.updateTabMetadata(dismissTab.logicalId, { title: 'Edited detached', url: 'https://edited.example/' });
    const dismissCountsBefore = { ...dismissHarness.counted.counts };
    await dismissHarness.coordinator.flushNow();
    const dismissWritesAfter = ['create', 'update', 'move', 'remove'].reduce((sum, key) => sum + ((dismissHarness.counted.counts[key] || 0) - (dismissCountsBefore[key] || 0)), 0);
    assert.equal(dismissWritesAfter, 0, 'no child export into missing session folder');
    assert.ok((await dismissHarness.domain.outboxRows()).some(row => row.logicalId === dismissTab.logicalId), 'pending child outbox preserved');
    await dismissHarness.coordinator.dispose();

    // Restore-bookmark on session-folder rebuilds root/group/tab mirror from domain.
    await domain.updateTabMetadata(rootTab.logicalId, { title: 'Root edited', url: 'https://root.example/' });
    await domain.store.runTransaction(['exportOutbox'], 'readwrite', tx => {
        tx.put('exportOutbox', {
            logicalId: rootTab.logicalId,
            seq: 55,
            operation: 'upsert',
            nodeKind: 'tab',
            bookmarkId: null,
            dirtyContent: true,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            tombstone: null,
            revision: 2
        });
    });
    const rebuilt = await coordinator.resolveConflict(conflict.conflictId, 'restore-bookmark');
    assert.equal(rebuilt.status, 'resolved');
    const newRoot = await gateway.get(rebuilt.bookmarkId);
    assert.equal(newRoot.parentId, root.id);
    assert.equal(newRoot.title, 'Rebuild');
    const containers = await domain.shadowContainers();
    const rootContainer = containers.find(container => container.containerId === 's1');
    assert.equal(rootContainer.status, 'ok');
    assert.equal(rootContainer.bookmarkContainerId, rebuilt.bookmarkId);
    assert.ok(/^[0-9a-f]{64}$/.test(rootContainer.baseOrderHash));
    const groupContainer = containers.find(container => container.containerId === group.logicalId);
    assert.equal(groupContainer.status, 'ok');
    const newLinks = await domain.shadowLinks();
    const newRootTabLink = newLinks.find(link => link.logicalId === rootTab.logicalId);
    const newGroupTabLink = newLinks.find(link => link.logicalId === groupTab.logicalId);
    assert.ok(newRootTabLink && newGroupTabLink);
    const newRootTabBookmark = await gateway.get(newRootTabLink.bookmarkId);
    assert.equal(newRootTabBookmark.title, 'Root edited');
    assert.equal(newRootTabBookmark.parentId, rebuilt.bookmarkId);
    const newGroupTabBookmark = await gateway.get(newGroupTabLink.bookmarkId);
    assert.equal(newGroupTabBookmark.url, 'https://group.example/');
    assert.equal(newGroupTabBookmark.parentId, groupContainer.bookmarkContainerId);
    const rootChildren = await gateway.getChildren(rebuilt.bookmarkId);
    assert.equal(rootChildren.length, 2);
    assert.equal(rootChildren[0].title, 'Group [blue]');
    assert.equal(rootChildren[1].id, newRootTabLink.bookmarkId);
    // Outbox row captured before rebuild (seq 55) is superseded and cleared conditionally.
    assert.equal(await store.read('exportOutbox', rootTab.logicalId), undefined);
    assert.equal((await store.readAll('shadowConflicts')).find(entry => entry.conflictId === conflict.conflictId).status, 'resolved');
    await coordinator.dispose();
});

test('settings validate enum policies and ignore/off content and order imports mark inbox rows processed', async () => {
    assert.throws(() => mergeBookmarkShadowSettings({ externalContentImport: 'bogus' }), TypeError);
    assert.throws(() => mergeBookmarkShadowSettings({ externalOrderImport: 'always' }), TypeError);
    const harness = await createHarness({ settings: { externalContentImport: 'ignore', externalOrderImport: 'off' } });
    const { coordinator, domain, simulator, gateway } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'IgnorePolicies' });
    const nodes = ['a', 'b'].map((name, index) => ({
        logicalId: name,
        sessionId: 's1',
        kind: 'tab',
        containerId: 's1',
        label: (index + 1) * LABEL_GAP,
        revision: 1,
        url: `https://${name}.example/`,
        title: name.toUpperCase()
    }));
    await domain.seedNodes(nodes);
    const bookmarks = new Map();
    for (const node of nodes) {
        const bookmark = await gateway.create({ parentId: folder.id, title: node.title, url: node.url });
        bookmarks.set(node.logicalId, bookmark.id);
        await domain.seedShadowLink({
            bookmarkId: bookmark.id,
            logicalId: node.logicalId,
            kind: 'tab',
            baseTitle: node.title,
            baseUrl: node.url,
            baseParentBookmarkId: folder.id,
            lastExportedRevision: 1,
            updatedAt: 1000
        });
    }
    await storeSeedOrderHash(domain, folder.id, [bookmarks.get('a'), bookmarks.get('b')]);
    await coordinator.init();
    await coordinator.reconcileInboxNow();
    await simulator.update(bookmarks.get('a'), { title: 'Ignored external', url: 'https://ignored.example/' });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    assert.equal((await domain.getNode('a')).title, 'A', 'ignored external content does not overwrite node');
    assert.equal((await domain.inboxRows()).length, 0, 'ignored inbox row is marked processed');
    const linkA = (await domain.shadowLinks()).find(link => link.logicalId === 'a');
    assert.equal(linkA.baseTitle, 'Ignored external');
    await simulator.reorderChildren(folder.id, [bookmarks.get('b'), bookmarks.get('a')]);
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    assert.deepEqual((await domain.nodesIn('s1')).map(node => node.logicalId), ['a', 'b'], 'ignored order does not rewrite IDB order');
    assert.equal((await domain.inboxRows()).length, 0);
    const container = (await domain.shadowContainers()).find(entry => entry.containerId === 's1');
    assert.equal(container.baseOrderHash, await computeBookmarkOrderHash([bookmarks.get('b'), bookmarks.get('a')]), 'ignored order acknowledges current hash');
    await coordinator.dispose();
});

async function storeSeedOrderHash(domain, folderBookmarkId, orderedBookmarkIds) {
    await domain.store.runTransaction(['shadowContainers'], 'readwrite', tx => {
        tx.put('shadowContainers', {
            containerId: 's1',
            bookmarkContainerId: folderBookmarkId,
            baseOrderHash: null,
            status: 'ok',
            updatedAt: 1000
        });
    });
    const container = await domain.store.read('shadowContainers', 's1');
    container.baseOrderHash = await computeBookmarkOrderHash(orderedBookmarkIds);
    await domain.store.runTransaction(['shadowContainers'], 'readwrite', tx => tx.put('shadowContainers', container));
}

test('I6 importInitialFromBookmarks is idempotent on repeated calls and reuses session/logical IDs', async () => {
    const harness = await createHarness();
    const { simulator, domain, gateway, store, counted } = harness;
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const folder = await simulator.create({ parentId: root.id, title: 'Work' });
    const groupFolder = await simulator.create({ parentId: folder.id, title: 'Dev [blue]' });
    await simulator.create({ parentId: folder.id, title: 'Tab 1', url: 'https://one.example/' });
    await simulator.create({ parentId: groupFolder.id, title: 'Tab 2', url: 'https://two.example/' });
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 3333 });
    const first = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
    assert.equal(first.length, 1);
    const sessionId = first[0].sessionId;
    const linksFirst = (await store.readAll('shadowLinks')).map(link => ({ bookmarkId: link.bookmarkId, logicalId: link.logicalId })).sort((a, b) => a.bookmarkId.localeCompare(b.bookmarkId));
    const containersFirst = (await store.readAll('shadowContainers')).map(container => ({ containerId: container.containerId, bookmarkContainerId: container.bookmarkContainerId })).sort((a, b) => a.containerId.localeCompare(b.containerId));
    const nodesFirst = (await store.getAllByIndex('nodes', 'bySessionId', sessionId)).map(node => node.logicalId).sort();
    const sessionsFirst = await store.readAll('sessions');
    const second = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
    assert.equal(second.length, 1);
    assert.equal(second[0].sessionId, sessionId, 'repeated initial import reuses the mapped sessionId');
    const linksSecond = (await store.readAll('shadowLinks')).map(link => ({ bookmarkId: link.bookmarkId, logicalId: link.logicalId })).sort((a, b) => a.bookmarkId.localeCompare(b.bookmarkId));
    const containersSecond = (await store.readAll('shadowContainers')).map(container => ({ containerId: container.containerId, bookmarkContainerId: container.bookmarkContainerId })).sort((a, b) => a.containerId.localeCompare(b.containerId));
    const nodesSecond = (await store.getAllByIndex('nodes', 'bySessionId', sessionId)).map(node => node.logicalId).sort();
    const sessionsSecond = await store.readAll('sessions');
    assert.deepEqual(linksSecond, linksFirst, 'logical IDs mapped to existing bookmark IDs are reused');
    assert.deepEqual(containersSecond, containersFirst);
    assert.deepEqual(nodesSecond, nodesFirst);
    assert.equal(sessionsSecond.length, sessionsFirst.length, 'no duplicate session records');
    assert.equal(domain.calls.importBookmarkPlan, 2);
    // Explicit discoverRoot(rootBookmarkId) verifies via gateway.get without scanning the bookmark bar subtree.
    counted.resetCounts();
    const discovered = await importer.discoverRoot({ rootBookmarkId: root.id });
    assert.equal(discovered.rootId, root.id);
    assert.equal(counted.counts.getSubTree || 0, 0, 'explicit rootBookmarkId does not call getSubTree');
    assert.ok((counted.counts.get || 0) >= 1);
});

test('I5 restoreSession rejects cross-session folder binding without overwriting existing links', async () => {
    const harness = await createHarness();
    const { simulator, domain, gateway, store } = harness;
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const workFolder = await simulator.create({ parentId: root.id, title: 'Work' });
    await simulator.create({ parentId: workFolder.id, title: 'Work tab', url: 'https://work.example/' });
    const otherFolder = await simulator.create({ parentId: root.id, title: 'Other' });
    await simulator.create({ parentId: otherFolder.id, title: 'Other tab', url: 'https://other.example/' });
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 4444 });
    const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
    const workMapping = imported.find(entry => entry.bookmarkFolderId === workFolder.id);
    const otherMapping = imported.find(entry => entry.bookmarkFolderId === otherFolder.id);
    const linksBefore = await store.readAll('shadowLinks');
    const containersBefore = await store.readAll('shadowContainers');
    const nodesBefore = await store.getAllByIndex('nodes', 'bySessionId', otherMapping.sessionId);
    await assert.rejects(
        importer.restoreSession({ sessionId: workMapping.sessionId, bookmarkFolderId: otherFolder.id, confirmed: true }),
        error => error?.code === 'BOOKMARK_FOLDER_ALREADY_BOUND'
    );
    assert.deepEqual(await store.readAll('shadowLinks'), linksBefore, 'other session shadow links untouched');
    assert.deepEqual(await store.readAll('shadowContainers'), containersBefore);
    assert.deepEqual(await store.getAllByIndex('nodes', 'bySessionId', otherMapping.sessionId), nodesBefore);
});

test('I5 restoreSession reads action-time committed target state and old outbox rows do not survive restore', async () => {
    const harness = await createHarness();
    const { simulator, domain, gateway, store } = harness;
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const folder = await simulator.create({ parentId: root.id, title: 'Session' });
    await simulator.create({ parentId: folder.id, title: 'Tab', url: 'https://tab.example/' });
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 5555 });
    const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
    const sessionId = imported[0].sessionId;
    const oldSessionNodes = await store.getAllByIndex('nodes', 'bySessionId', sessionId);
    assert.ok(oldSessionNodes.length >= 1);
    const oldLogicalId = oldSessionNodes[0].logicalId;
    // An action-time committed outbox row for the old target session exists before restore.
    await store.runTransaction(['exportOutbox'], 'readwrite', tx => {
        tx.put('exportOutbox', {
            logicalId: oldLogicalId,
            seq: 41,
            operation: 'upsert',
            nodeKind: 'tab',
            bookmarkId: null,
            dirtyContent: true,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            tombstone: null,
            revision: 1
        });
    });
    await importer.restoreSession({ sessionId, bookmarkFolderId: folder.id, confirmed: true });
    assert.equal(domain.calls.materializePending, undefined, 'no materializePending barrier exists on the domain contract');
    const outboxAfter = await store.readAll('exportOutbox');
    assert.equal(outboxAfter.some(row => row.logicalId === oldLogicalId), false, 'old target-session outbox row cleared by restore');
});

test('I5 partial restore interruption plus retry does not duplicate sessions or nodes', async () => {
    const harness = await createHarness();
    const { simulator, domain, gateway, store } = harness;
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const folder = await simulator.create({ parentId: root.id, title: 'Session' });
    await simulator.create({ parentId: folder.id, title: 'Tab A', url: 'https://a.example/' });
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 6666 });
    const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
    const sessionId = imported[0].sessionId;
    await simulator.create({ parentId: folder.id, title: 'Tab B', url: 'https://b.example/' });
    const originalImport = domain.importBookmarkPlan.bind(domain);
    let failOnce = true;
    domain.importBookmarkPlan = async plan => {
        if (failOnce) {
            failOnce = false;
            // Simulate interruption after a partial first batch replaced the session record and wrote one node.
            const oldSessionNodes = await store.getAllByIndex('nodes', 'bySessionId', plan.sessionPlan.sessionId);
            await store.runTransaction(['sessions', 'nodes'], 'readwrite', tx => {
                for (const oldNode of oldSessionNodes) tx.delete('nodes', oldNode.logicalId);
                tx.put('sessions', {
                    sessionId: plan.sessionPlan.sessionId,
                    name: plan.sessionPlan.name ?? plan.sessionPlan.title ?? '',
                    title: plan.sessionPlan.title ?? '',
                    createdAt: 1,
                    updatedAt: 1,
                    logicalTabCount: plan.sessionPlan.logicalTabCount,
                    rootItemCount: plan.sessionPlan.rootItemCount,
                    revision: plan.sessionPlan.revision ?? 0
                });
                const partialNode = plan.tabNodes[0] ?? plan.groupNodes[0];
                if (partialNode) tx.put('nodes', clone(partialNode));
            });
            throw new Error('simulated partial import interruption');
        }
        return originalImport(plan);
    };
    await assert.rejects(
        importer.restoreSession({ sessionId, bookmarkFolderId: folder.id, confirmed: true }),
        /partial import interruption/
    );
    const restored = await importer.restoreSession({ sessionId, bookmarkFolderId: folder.id, confirmed: true });
    assert.equal(restored.sessionId, sessionId);
    const sessionsForTarget = (await store.readAll('sessions')).filter(session => session.sessionId === sessionId);
    assert.equal(sessionsForTarget.length, 1, 'retry does not duplicate the session record');
    const nodes = await store.getAllByIndex('nodes', 'bySessionId', sessionId);
    assert.equal(nodes.length, restored.nodeCount, 'retry leaves exactly the restored node count');
    const links = await store.readAll('shadowLinks');
    assert.equal(new Set(links.map(link => link.bookmarkId)).size, links.length, 'one shadow link per bookmark');
    assert.equal(new Set(links.map(link => link.logicalId)).size, links.length, 'one shadow link per logical node');
    assert.ok(nodes.some(node => node.title === 'Tab B'));
});

test('critical witness: verified completion updates base under newer outbox row and pending content conflict preserves original external B', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Witness' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://a.example/', title: 'A' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(link.baseTitle, 'A');
    assert.equal(link.baseUrl, 'https://a.example/');
    // External bookmark becomes B with its inbox changed event persisted but not reconciled yet.
    await simulator.update(link.bookmarkId, { title: 'B', url: 'https://b.example/' });
    await coordinator._inboxQueue;
    assert.ok((await domain.inboxRows()).some(row => row.key === `node:${link.bookmarkId}` && row.dirtyContent));
    // Local node becomes C (dirtyContent); during gateway.update to C a newer local edit D (higher outbox seq) is materialized.
    await domain.updateTabMetadata(tab.logicalId, { title: 'C', url: 'https://c.example/' });
    const exportedSeq = (await domain.outboxRows()).find(row => row.logicalId === tab.logicalId).seq;
    const originalUpdate = gateway.update.bind(gateway);
    let injected = false;
    gateway.update = async (id, changes) => {
        const updated = await originalUpdate(id, changes);
        if (id === link.bookmarkId && !injected) {
            injected = true;
            await domain.updateTabMetadata(tab.logicalId, { title: 'D', url: 'https://d.example/' });
        }
        return updated;
    };
    const statusAfterFirst = await coordinator.flushNow();
    gateway.update = originalUpdate;
    assert.equal(injected, true);
    // Bookmark was written to C, and the verified completion must advance the base to C even though D's newer row won the seq check.
    assert.equal((await gateway.get(link.bookmarkId)).title, 'C');
    assert.equal((await gateway.get(link.bookmarkId)).url, 'https://c.example/');
    const linkAfterFirst = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(linkAfterFirst.baseTitle, 'C', 'verified completion advances base despite newer outbox row');
    assert.equal(linkAfterFirst.baseUrl, 'https://c.example/');
    // Newer outbox row D survives with its seq and dirty flags intact.
    const outboxAfterFirst = await domain.outboxRows();
    assert.equal(outboxAfterFirst.length, 1);
    assert.equal(outboxAfterFirst[0].logicalId, tab.logicalId);
    assert.ok(outboxAfterFirst[0].seq > exportedSeq, 'newer outbox seq preserved');
    assert.equal(outboxAfterFirst[0].dirtyContent, true);
    assert.equal(statusAfterFirst.pendingOutboxCount, 1);
    // The pending content conflict created while overwriting B with C still preserves original external B (never self-written C).
    const conflictsAfterFirst = (await domain.conflictRows()).filter(conflict => conflict.status === 'pending' && conflict.type === 'content');
    assert.equal(conflictsAfterFirst.length, 1);
    assert.equal(conflictsAfterFirst[0].externalValue.title, 'B');
    assert.equal(conflictsAfterFirst[0].externalValue.url, 'https://b.example/');
    assert.equal(conflictsAfterFirst[0].externalSnapshot.title, 'B');
    // Second flush exports D, drains the newer outbox row, and never overwrites B with C or D.
    await coordinator.flushNow();
    assert.equal((await gateway.get(link.bookmarkId)).title, 'D');
    assert.equal((await gateway.get(link.bookmarkId)).url, 'https://d.example/');
    assert.equal((await domain.outboxRows()).length, 0);
    const linkAfterSecond = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(linkAfterSecond.baseTitle, 'D');
    const conflictsAfterSecond = (await domain.conflictRows()).filter(conflict => conflict.status === 'pending' && conflict.type === 'content');
    assert.equal(conflictsAfterSecond.length, 1, 'no duplicate or replacement content conflict created');
    assert.equal(conflictsAfterSecond[0].externalValue.title, 'B', 'original external B stays preserved for user resolution');
    assert.equal(conflictsAfterSecond[0].externalSnapshot.title, 'B');
    assert.ok(store.readAll);
    void folder;
});

test('completion with newer outbox row attaches created bookmarkId without clearing newer seq or dirty flags', async () => {
    const harness = await createHarness();
    const { coordinator, domain, gateway } = harness;
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'NewerCreate' });
    const created = await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://new-v1.example/', title: 'New V1' });
    const logicalId = created.value.logicalId;
    const originalCreate = gateway.create.bind(gateway);
    let injected = false;
    let newerSeq = null;
    gateway.create = async details => {
        const result = await originalCreate(details);
        if (!injected && details.url === 'https://new-v1.example/') {
            injected = true;
            const receipt = await domain.updateTabMetadata(logicalId, { title: 'New V2', url: 'https://new-v2.example/' });
            newerSeq = receipt.seq;
        }
        return result;
    };
    await coordinator.flushNow();
    gateway.create = originalCreate;
    assert.equal(injected, true);
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === logicalId);
    assert.ok(link);
    assert.equal(link.baseTitle, 'New V1', 'base reflects the created bookmark content actually written');
    const remaining = await domain.outboxRows();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].bookmarkId, link.bookmarkId, 'newer row receives created bookmarkId');
    assert.equal(remaining[0].seq, newerSeq, 'newer seq unchanged');
    assert.equal(remaining[0].dirtyContent, true, 'newer dirty flags unchanged');
    assert.equal((await gateway.get(link.bookmarkId)).title, 'New V1');
    await coordinator.flushNow();
    assert.equal((await gateway.get(link.bookmarkId)).title, 'New V2');
    assert.equal((await gateway.get(link.bookmarkId)).url, 'https://new-v2.example/');
    assert.equal((await domain.outboxRows()).length, 0);
    const finalLink = (await domain.shadowLinks()).find(candidate => candidate.logicalId === logicalId);
    assert.equal(finalLink.baseTitle, 'New V2');
});

test('restore-bookmark persists shadowLinks before assertActive so cancellation never orphans or duplicates a created bookmark', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'RestoreCancel' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://restore-cancel.example/', title: 'Restore Cancel' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    await simulator.remove(link.bookmarkId);
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    const conflict = (await domain.conflictRows()).find(entry => entry.status === 'pending' && entry.type === 'delete' && entry.logicalId === tab.logicalId);
    assert.ok(conflict);
    const gate = deferred();
    let startedResolve;
    const started = new Promise(resolve => {
        startedResolve = resolve;
    });
    const originalCreate = gateway.create.bind(gateway);
    let paused = false;
    gateway.create = async details => {
        const created = await originalCreate(details);
        if (!paused && details.url === 'https://restore-cancel.example/') {
            paused = true;
            startedResolve();
            await gate.promise;
        }
        return created;
    };
    const restorePromise = coordinator.resolveConflict(conflict.conflictId, 'restore-bookmark');
    await started;
    await coordinator.setEnabled(false);
    gate.resolve();
    await assert.rejects(restorePromise, error => error?.code === 'PASS_CANCELLED');
    gateway.create = originalCreate;
    const persistedLink = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    assert.ok(persistedLink, 'created bookmark mapping persisted before cancellation assert');
    const createdBookmark = await gateway.get(persistedLink.bookmarkId);
    assert.equal(createdBookmark.url, 'https://restore-cancel.example/');
    assert.equal(createdBookmark.parentId, folder.id);
    const childrenAfterCancel = await gateway.getChildren(folder.id);
    assert.equal(childrenAfterCancel.filter(child => child.url === 'https://restore-cancel.example/').length, 1);
    const conflictStillPending = (await domain.conflictRows()).find(entry => entry.conflictId === conflict.conflictId);
    assert.equal(conflictStillPending.status, 'pending');
    await coordinator.setEnabled(true);
    const retried = await coordinator.resolveConflict(conflict.conflictId, 'restore-bookmark');
    assert.equal(retried.status, 'resolved');
    assert.equal(retried.bookmarkId, createdBookmark.id, 'retry reuses the bookmark created before cancellation');
    const childrenAfterRetry = await gateway.getChildren(folder.id);
    assert.equal(childrenAfterRetry.length, childrenAfterCancel.length, 'retry creates no duplicate bookmark');
    assert.equal(childrenAfterRetry.filter(child => child.url === 'https://restore-cancel.example/').length, 1);
    const linksForLogical = (await domain.shadowLinks()).filter(candidate => candidate.logicalId === tab.logicalId);
    assert.equal(linksForLogical.length, 1);
    assert.equal(linksForLogical[0].bookmarkId, createdBookmark.id);
});

test('session mirror rebuild persists mappings before assertActive and reuses them on retry after cancellation', async () => {
    const runRebuildCancelCase = async ({ label, matchCreate }) => {
        const harness = await createHarness();
        const { coordinator, domain, simulator, gateway } = harness;
        const { root, folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'RebuildCancel' });
        const group = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Group', color: 'blue' })).value;
        const groupTab = (await domain.createTab({ sessionId: 's1', containerId: group.logicalId, url: 'https://group-tab.example/', title: 'Group tab' })).value;
        const rootTab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://root-tab.example/', title: 'Root tab' })).value;
        await coordinator.init();
        await coordinator.flushNow();
        await coordinator.reconcileInboxNow();
        await simulator.removeTree(folder.id);
        await new Promise(resolve => setImmediate(resolve));
        await coordinator.reconcileInboxNow();
        const conflict = (await domain.conflictRows()).find(entry => entry.status === 'pending' && entry.type === 'session-folder');
        assert.ok(conflict, `${label}: session-folder conflict exists`);
        const gate = deferred();
        let startedResolve;
        const started = new Promise(resolve => {
            startedResolve = resolve;
        });
        const originalCreate = gateway.create.bind(gateway);
        let paused = false;
        let createIndex = 0;
        gateway.create = async details => {
            const created = await originalCreate(details);
            createIndex++;
            if (!paused && matchCreate(details, createIndex)) {
                paused = true;
                startedResolve();
                await gate.promise;
            }
            return created;
        };
        const restorePromise = coordinator.resolveConflict(conflict.conflictId, 'restore-bookmark');
        await started;
        await coordinator.setEnabled(false);
        gate.resolve();
        await assert.rejects(restorePromise, error => error?.code === 'PASS_CANCELLED');
        gateway.create = originalCreate;
        const linksAfterCancel = await domain.shadowLinks();
        const containersAfterCancel = await domain.shadowContainers();
        const groupLinkAfterCancel = linksAfterCancel.find(entry => entry.logicalId === group.logicalId);
        assert.ok(groupLinkAfterCancel, `${label}: group shadowLinks mapping persisted before cancellation`);
        const groupBookmarkAfterCancel = await gateway.get(groupLinkAfterCancel.bookmarkId);
        assert.equal(groupBookmarkAfterCancel.title, 'Group [blue]');
        const groupContainerAfterCancel = containersAfterCancel.find(entry => entry.containerId === group.logicalId);
        assert.ok(groupContainerAfterCancel, `${label}: group shadowContainers mapping persisted before cancellation`);
        assert.equal(groupContainerAfterCancel.status, 'ok');
        assert.equal(groupContainerAfterCancel.bookmarkContainerId, groupBookmarkAfterCancel.id);
        const rootContainerAfterCancel = containersAfterCancel.find(entry => entry.containerId === 's1');
        assert.ok(rootContainerAfterCancel, `${label}: root container mapping persisted before cancellation`);
        const groupTabLinkAfterCancel = linksAfterCancel.find(entry => entry.logicalId === groupTab.logicalId);
        if (label === 'group-create') {
            assert.equal(groupTabLinkAfterCancel, undefined, 'cancellation at group create happens before child tab create');
        } else {
            assert.ok(groupTabLinkAfterCancel, `${label}: tab shadowLinks mapping persisted before cancellation`);
            const groupTabBookmark = await gateway.get(groupTabLinkAfterCancel.bookmarkId);
            assert.equal(groupTabBookmark.url, 'https://group-tab.example/');
            assert.equal(groupTabBookmark.parentId, groupBookmarkAfterCancel.id);
        }
        await coordinator.setEnabled(true);
        const retried = await coordinator.resolveConflict(conflict.conflictId, 'restore-bookmark');
        assert.equal(retried.status, 'resolved');
        const newRoot = await gateway.get(retried.bookmarkId);
        assert.equal(newRoot.parentId, root.id);
        const rootFolders = (await gateway.getChildren(root.id)).filter(child => child.url == null && child.title === 'RebuildCancel');
        assert.equal(rootFolders.length, 1, `${label}: retry reuses the rebuilt session root folder`);
        assert.equal(rootFolders[0].id, retried.bookmarkId);
        const linksFinal = await domain.shadowLinks();
        const groupLinkFinal = linksFinal.find(entry => entry.logicalId === group.logicalId);
        assert.ok(groupLinkFinal);
        assert.equal(groupLinkFinal.bookmarkId, groupLinkAfterCancel.bookmarkId, `${label}: retry reuses group folder bookmark`);
        assert.equal(linksFinal.filter(entry => entry.logicalId === group.logicalId).length, 1);
        if (groupTabLinkAfterCancel) {
            const groupTabLinkFinal = linksFinal.find(entry => entry.logicalId === groupTab.logicalId);
            assert.equal(groupTabLinkFinal.bookmarkId, groupTabLinkAfterCancel.bookmarkId, `${label}: retry reuses tab bookmark`);
        }
        assert.equal(linksFinal.filter(entry => entry.logicalId === groupTab.logicalId).length, 1);
        assert.equal(linksFinal.filter(entry => entry.logicalId === rootTab.logicalId).length, 1);
        const rootChildren = await gateway.getChildren(retried.bookmarkId);
        const groupFolders = rootChildren.filter(child => child.url == null && child.title === 'Group [blue]');
        assert.equal(groupFolders.length, 1, `${label}: no duplicate group folder`);
        assert.equal(groupFolders[0].id, groupLinkAfterCancel.bookmarkId);
        assert.equal(rootChildren.filter(child => child.url === 'https://root-tab.example/').length, 1, `${label}: no duplicate root tab`);
        assert.equal((await gateway.getChildren(groupLinkFinal.bookmarkId)).filter(child => child.url === 'https://group-tab.example/').length, 1, `${label}: no duplicate group tab`);
        const containersFinal = await domain.shadowContainers();
        assert.equal(containersFinal.filter(entry => entry.containerId === group.logicalId).length, 1);
        assert.equal(containersFinal.find(entry => entry.containerId === group.logicalId).bookmarkContainerId, groupLinkAfterCancel.bookmarkId);
        await coordinator.dispose();
    };
    await runRebuildCancelCase({ label: 'group-create', matchCreate: details => details.title === 'Group [blue]' && details.url === undefined });
    await runRebuildCancelCase({ label: 'tab-create', matchCreate: details => details.url === 'https://group-tab.example/' });
});

test('disable during import clears importInProgress so re-enable processes external inbox changes via reconcile and flush', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator } = harness;
    simulator.onImportBegan = new SimulatedBookmarkEvent('onImportBegan');
    simulator.onImportEnded = new SimulatedBookmarkEvent('onImportEnded');
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'ImportDisable' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://import-base.example/', title: 'Base' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const link = (await domain.shadowLinks()).find(candidate => candidate.logicalId === tab.logicalId);
    // Cycle 1: onImportBegan -> setEnabled(false) -> onImportEnded -> re-enable.
    simulator.onImportBegan.emit();
    assert.equal(coordinator._importInProgress, true);
    void link;
    await coordinator.setEnabled(false);
    assert.equal(coordinator._importInProgress, false, 'setEnabled(false) synchronously clears importInProgress');
    simulator.onImportEnded.emit();
    assert.equal(coordinator._importInProgress, false, 'onImportEnded clears importInProgress even while disabled');
    await coordinator.setEnabled(true);
    await simulator.update(link.bookmarkId, { title: 'External reconcile', url: 'https://external-reconcile.example/' });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    const nodeAfterReconcile = await domain.getNode(tab.logicalId);
    assert.equal(nodeAfterReconcile.title, 'External reconcile');
    assert.equal(nodeAfterReconcile.url, 'https://external-reconcile.example/');
    // Cycle 2: setSettings disabled clears stale importInProgress too; flushNow processes inbox after re-enable.
    simulator.onImportBegan.emit();
    assert.equal(coordinator._importInProgress, true);
    coordinator.setSettings({ enabled: false });
    assert.equal(coordinator._importInProgress, false, 'setSettings({enabled:false}) synchronously clears importInProgress');
    simulator.onImportEnded.emit();
    coordinator.setSettings({ enabled: true });
    await simulator.update(link.bookmarkId, { title: 'External flush', url: 'https://external-flush.example/' });
    await coordinator._inboxQueue;
    await coordinator.flushNow();
    const nodeAfterFlush = await domain.getNode(tab.logicalId);
    assert.equal(nodeAfterFlush.title, 'External flush');
    assert.equal(nodeAfterFlush.url, 'https://external-flush.example/');
    assert.equal((await domain.inboxRows()).length, 0);
});

test('session-folder delete-logical reads action-time committed session tree and cleans mappings for moved tabs', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    const { root, folder: folder1 } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'SessionOne' });
    const tab1 = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://s1.example/', title: 'S1' })).value;
    await domain.seedSession({ sessionId: 's2', name: 'SessionTwo', title: 'SessionTwo', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    const folder2 = await gateway.create({ parentId: root.id, title: 'SessionTwo' });
    await domain.seedShadowContainer({
        containerId: 's2',
        bookmarkContainerId: folder2.id,
        baseOrderHash: await computeBookmarkOrderHash([]),
        status: 'ok',
        updatedAt: 1000
    });
    const tab2 = (await domain.createTab({ sessionId: 's2', containerId: 's2', url: 'https://s2.example/', title: 'S2' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    assert.ok((await domain.shadowLinks()).some(link => link.logicalId === tab2.logicalId));
    await simulator.removeTree(folder1.id);
    await new Promise(resolve => setImmediate(resolve));
    await coordinator.reconcileInboxNow();
    const conflict = (await domain.conflictRows()).find(entry => entry.status === 'pending' && entry.type === 'session-folder' && entry.logicalId === 's1');
    assert.ok(conflict);
    // Commit a cross-session move of tab2 from s2 into s1 before resolving the conflict; delete-logical must delete it with s1.
    const tab2BeforeMove = await domain.getNode(tab2.logicalId);
    await domain.moveNodes([tab2.logicalId], 's1', { endOfContainer: true });
    const tab2AfterMove = await domain.getNode(tab2.logicalId);
    assert.equal(tab2AfterMove.containerId, 's1');
    assert.equal(tab2AfterMove.sessionId, 's1');
    void tab2BeforeMove;
    const resolved = await coordinator.resolveConflict(conflict.conflictId, 'delete-logical', { confirmed: true });
    assert.equal(resolved.status, 'resolved');
    assert.equal(domain.deleteSessionCalls.includes('s1'), true);
    assert.equal(await domain.getNode(tab2.logicalId), null, 'moved tab was deleted with target session');
    const linksAfter = await domain.shadowLinks();
    assert.equal(linksAfter.some(link => link.logicalId === tab2.logicalId), false, 'no stale shadowLinks row for moved tab after cleanup');
    assert.equal(linksAfter.some(link => link.logicalId === tab1.logicalId), false, 'no stale shadowLinks row for original s1 tab');
    assert.equal((await domain.shadowContainers()).some(container => container.containerId === 's1'), false);
    assert.equal(linksAfter.some(link => link.logicalId === tab2.logicalId && link.bookmarkId === null), false);
    const resolvedRecord = (await domain.conflictRows()).find(entry => entry.conflictId === conflict.conflictId);
    assert.equal(resolvedRecord.status, 'resolved');
    void tab1;
});

test('external group folder move outside managed parent detaches mappings and recreates group folder under the logical parent', async () => {
    for (const reconcileBeforeFlush of [true, false]) {
        const harness = await createHarness();
        const { coordinator, domain, simulator, gateway } = harness;
        const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: `GroupMove-${reconcileBeforeFlush}` });
        const group = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Detach', color: 'blue' })).value;
        const child = (await domain.createTab({ sessionId: 's1', containerId: group.logicalId, url: 'https://child-original.example/', title: 'Child Original' })).value;
        await coordinator.init();
        await coordinator.flushNow();
        await coordinator.reconcileInboxNow();
        const linkGroup = (await domain.shadowLinks()).find(link => link.logicalId === group.logicalId);
        const linkChild = (await domain.shadowLinks()).find(link => link.logicalId === child.logicalId);
        const oldGroupFolderId = linkGroup.bookmarkId;
        const oldChildBookmarkId = linkChild.bookmarkId;
        assert.equal((await gateway.get(oldGroupFolderId)).parentId, folder.id);
        await simulator.move(oldGroupFolderId, { parentId: '1', index: 0 });
        await coordinator._inboxQueue;
        if (reconcileBeforeFlush) {
            await coordinator.reconcileInboxNow();
            const containersAfterReconcile = (await domain.shadowContainers()).filter(container => container.containerId === group.logicalId);
            assert.equal(containersAfterReconcile.some(container => container.status === 'ok' && container.bookmarkContainerId === oldGroupFolderId), false, 'old detached group folder container is not ok');
            assert.equal((await domain.shadowLinks()).some(link => link.logicalId === group.logicalId), false, 'stale group link mapping cleared');
        }
        await domain.updateTabMetadata(child.logicalId, { title: 'Child Edited', url: 'https://child-edited.example/' });
        await coordinator.flushNow();
        // The externally moved folder and its children stay untouched; no export writes into it.
        const movedFolder = await gateway.get(oldGroupFolderId);
        assert.equal(movedFolder.parentId, '1');
        assert.equal(movedFolder.title, 'Detach [blue]');
        const movedChildren = await gateway.getChildren(oldGroupFolderId);
        assert.deepEqual(movedChildren.map(childBookmark => childBookmark.id), [oldChildBookmarkId], 'no new/moved bookmarks inside externally moved folder');
        const preservedOldChild = await gateway.get(oldChildBookmarkId);
        assert.equal(preservedOldChild.title, 'Child Original', 'no content update written into moved G folder for child');
        assert.equal(preservedOldChild.url, 'https://child-original.example/');
        // A new/mapped group folder is created under the session subfolder and the child exports there.
        const newContainer = (await domain.shadowContainers()).find(container => container.containerId === group.logicalId);
        assert.ok(newContainer, `reconcileBeforeFlush=${reconcileBeforeFlush}: group container mapping exists`);
        assert.equal(newContainer.status, 'ok');
        assert.notEqual(newContainer.bookmarkContainerId, oldGroupFolderId, 'new group folder differs from old detached folder');
        const newGroupFolder = await gateway.get(newContainer.bookmarkContainerId);
        assert.equal(newGroupFolder.parentId, folder.id, 'recreated group folder parent is the session subfolder');
        const newChildLink = (await domain.shadowLinks()).find(link => link.logicalId === child.logicalId);
        assert.ok(newChildLink);
        assert.notEqual(newChildLink.bookmarkId, oldChildBookmarkId, 'child mapped to new bookmark instead of old moved one');
        const newChildBookmark = await gateway.get(newChildLink.bookmarkId);
        assert.equal(newChildBookmark.parentId, newContainer.bookmarkContainerId, 'new child bookmark parent is new logical group folder');
        assert.equal(newChildBookmark.title, 'Child Edited');
        assert.equal(newChildBookmark.url, 'https://child-edited.example/');
        assert.equal((await domain.outboxRows()).length, 0);
        await coordinator.dispose();
    }
});

test('external metadata import refreshes lastExportedRevision to the refreshed domain node revision', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator } = harness;
    await seedSessionWithFolder(harness, { sessionId: 's1', name: 'Revisions' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://revision-base.example/', title: 'Revision Base' })).value;
    const group = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'RevisionGroup', color: 'blue' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    // Reconcile-time unmounted tab external edit.
    const tabLinkBefore = (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId);
    await simulator.update(tabLinkBefore.bookmarkId, { title: 'External revision', url: 'https://external-revision.example/' });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    const tabNode = await domain.getNode(tab.logicalId);
    const tabLink = (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId);
    assert.equal(tabLink.baseTitle, 'External revision');
    assert.equal(tabLink.lastExportedRevision, tabNode.revision, 'reconcile-time tab import refreshes lastExportedRevision');
    // Reconcile-time external group metadata edit.
    const groupLinkBefore = (await domain.shadowLinks()).find(link => link.logicalId === group.logicalId);
    await simulator.update(groupLinkBefore.bookmarkId, { title: 'RenamedGroup [red]' });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    const groupNode = await domain.getNode(group.logicalId);
    const groupLink = (await domain.shadowLinks()).find(link => link.logicalId === group.logicalId);
    assert.equal(groupLink.baseTitle, 'RenamedGroup [red]');
    assert.equal(groupLink.lastExportedRevision, groupNode.revision, 'reconcile-time group import refreshes lastExportedRevision');
    // Export-time import-external path (base == idb, bookmark differs) for a tab touched with identical content.
    const tab2 = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://export-revision-base.example/', title: 'Export Revision Base' })).value;
    const group2 = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'ExportRevisionGroup', color: 'green' })).value;
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    const tab2LinkBefore = (await domain.shadowLinks()).find(link => link.logicalId === tab2.logicalId);
    const group2LinkBefore = (await domain.shadowLinks()).find(link => link.logicalId === group2.logicalId);
    await simulator.update(tab2LinkBefore.bookmarkId, { title: 'Export External Tab', url: 'https://export-external-tab.example/' });
    await simulator.update(group2LinkBefore.bookmarkId, { title: 'ExportExternalGroup [yellow]' });
    await coordinator._inboxQueue;
    await domain.updateTabMetadata(tab2.logicalId, { title: 'Export Revision Base', url: 'https://export-revision-base.example/' });
    await domain.updateGroupMeta(group2.logicalId, { name: 'ExportRevisionGroup', color: 'green' });
    await coordinator.flushNow();
    const tab2Node = await domain.getNode(tab2.logicalId);
    const tab2Link = (await domain.shadowLinks()).find(link => link.logicalId === tab2.logicalId);
    const group2Node = await domain.getNode(group2.logicalId);
    const group2Link = (await domain.shadowLinks()).find(link => link.logicalId === group2.logicalId);
    assert.equal(tab2Node.title, 'Export External Tab');
    assert.equal(tab2Link.lastExportedRevision, tab2Node.revision, 'export-time tab import completion refreshes lastExportedRevision');
    assert.equal(group2Node.name, 'ExportExternalGroup');
    assert.equal(group2Link.lastExportedRevision, group2Node.revision, 'export-time group import completion refreshes lastExportedRevision');
});

test('C-INT defense in depth: stale delete tombstone with reassigned bookmarkId is acknowledged without deleting bookmark or new link', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store } = harness;
    const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'StaleTombstone' });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://witness.example/', title: 'Witness' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    const oldLink = (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId);
    assert.ok(oldLink);
    const bookmarkId = oldLink.bookmarkId;
    // Stale delete tombstone for the old logical ID while bookmarkId is now mapped to a new live logical node.
    await store.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
        tx.put('shadowLinks', {
            bookmarkId,
            logicalId: 'new-live-logical',
            kind: 'tab',
            baseTitle: 'Witness',
            baseUrl: 'https://witness.example/',
            baseParentBookmarkId: folder.id,
            lastExportedRevision: 1,
            updatedAt: 1
        });
        tx.put('exportOutbox', {
            logicalId: tab.logicalId,
            seq: 900,
            operation: 'delete',
            nodeKind: 'tab',
            bookmarkId,
            dirtyContent: false,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            anchorLogicalId: null,
            positionRelation: null,
            tombstone: { title: 'Witness', url: 'https://witness.example/', parentBookmarkId: folder.id },
            revision: 2
        });
    });
    await coordinator.flushNow();
    assert.equal(await simulator.get(bookmarkId).then(() => true, () => false), true, 'reassigned bookmark is never removed');
    assert.equal((await gateway.get(bookmarkId)).url, 'https://witness.example/');
    const linkAfter = (await domain.shadowLinks()).find(link => link.bookmarkId === bookmarkId);
    assert.equal(linkAfter?.logicalId, 'new-live-logical', 'new logical mapping intact');
    assert.equal(await store.read('exportOutbox', tab.logicalId), undefined, 'stale row acknowledged conditionally');
    assert.equal((await domain.outboxRows()).length, 0);
    assert.equal((await domain.conflictRows()).filter(conflict => conflict.status === 'pending').length, 0);

    // When the logical node has a different current mapping and the tombstone's old bookmarkId has no link, the
    // logical link is followed and the unrelated old bookmarkId is left untouched.
    const logicalLinkBookmark = await gateway.create({ parentId: folder.id, title: 'Current', url: 'https://current.example/' });
    const unrelatedBookmark = await gateway.create({ parentId: folder.id, title: 'Unrelated', url: 'https://unrelated.example/' });
    await store.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
        tx.put('shadowLinks', {
            bookmarkId: logicalLinkBookmark.id,
            logicalId: 'logical-followed',
            kind: 'tab',
            baseTitle: 'Current',
            baseUrl: 'https://current.example/',
            baseParentBookmarkId: folder.id,
            lastExportedRevision: 1,
            updatedAt: 1
        });
        tx.put('exportOutbox', {
            logicalId: 'logical-followed',
            seq: 901,
            operation: 'delete',
            nodeKind: 'tab',
            bookmarkId: unrelatedBookmark.id,
            dirtyContent: false,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            anchorLogicalId: null,
            positionRelation: null,
            tombstone: { title: 'Current', url: 'https://current.example/', parentBookmarkId: folder.id },
            revision: 2
        });
    });
    await coordinator.flushNow();
    assert.equal(await simulator.get(logicalLinkBookmark.id).then(() => true, () => false), false, 'logical link bookmark is followed and removed');
    assert.equal(await simulator.get(unrelatedBookmark.id).then(() => true, () => false), true, 'unrelated old bookmarkId left untouched');
    assert.equal((await domain.outboxRows()).length, 0);
});

test('C-INT defense: BookmarkImporter clears stale delete tombstones referencing reused bookmark IDs before returning', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store } = harness;
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 1234 });
    const root = await simulator.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    const folder = await simulator.create({ parentId: root.id, title: 'Import' });
    const bookmark = await simulator.create({ parentId: folder.id, title: 'Reused tab', url: 'https://reused.example/' });
    await store.runTransaction(['exportOutbox'], 'readwrite', tx => {
        tx.put('exportOutbox', {
            logicalId: 'old-deleted-logical',
            seq: 5,
            operation: 'delete',
            nodeKind: 'tab',
            bookmarkId: bookmark.id,
            dirtyContent: false,
            dirtyPosition: false,
            dirtyGroupMeta: false,
            anchorLogicalId: null,
            positionRelation: null,
            tombstone: { title: 'Reused tab', url: 'https://reused.example/', parentBookmarkId: folder.id },
            revision: 2
        });
    });
    await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
    assert.equal(await store.read('exportOutbox', 'old-deleted-logical'), undefined, 'stale tombstone cleared inside importer before return');
    const importedLink = (await domain.shadowLinks()).find(link => link.bookmarkId === bookmark.id);
    assert.ok(importedLink);
    assert.notEqual(importedLink.logicalId, 'old-deleted-logical');
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.flushNow();
    assert.equal(await simulator.get(bookmark.id).then(() => true, () => false), true, 're-imported bookmark survives repeated flush');
    assert.equal((await gateway.get(bookmark.id)).url, 'https://reused.example/');
    assert.equal((await domain.shadowLinks()).find(link => link.bookmarkId === bookmark.id)?.logicalId, importedLink.logicalId);
    assert.equal((await domain.outboxRows()).length, 0);
});

test('brand-new empty session is mirrored to a bookmark subfolder on flush and later tabs export inside it; missing-folder sessions are not auto-recreated', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store } = harness;
    await domain.seedSession({ sessionId: 'fresh', name: 'Fresh Session', title: 'Fresh Session', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    await domain.seedSession({ sessionId: 'detached', name: 'Detached Session', title: 'Detached Session', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    const detachedFolder = await gateway.create({ parentId: '1', title: 'Detached Session' });
    const root = await gateway.create({ parentId: '1', title: 'InfiniTabs Sessions' });
    await domain.seedShadowContainer({
        containerId: 'detached',
        bookmarkContainerId: 'missing-folder-bookmark-id',
        baseOrderHash: null,
        status: 'missing-folder',
        updatedAt: 1000
    });
    void detachedFolder;
    void root;
    await coordinator.init();
    await coordinator.flushNow();
    const barChildren = await gateway.getChildren('1');
    const shadowRoot = barChildren.find(child => child.title === 'InfiniTabs Sessions');
    assert.ok(shadowRoot);
    const freshFolder = (await gateway.getChildren(shadowRoot.id)).find(child => child.title === 'Fresh Session');
    assert.ok(freshFolder, 'empty session subfolder created');
    assert.equal((await gateway.getChildren(freshFolder.id)).length, 0);
    const freshContainer = await domain.shadowContainers().then(rows => rows.find(row => row.containerId === 'fresh'));
    assert.equal(freshContainer.bookmarkContainerId, freshFolder.id);
    assert.equal(freshContainer.status, 'ok');
    assert.equal(freshContainer.baseOrderHash, null);
    // Missing-folder container with the same title is not auto-recreated.
    const detachedContainer = (await domain.shadowContainers()).find(row => row.containerId === 'detached');
    assert.equal(detachedContainer.status, 'missing-folder');
    // New tab in the brand-new session exports inside its existing subfolder.
    const tab = (await domain.createTab({ sessionId: 'fresh', containerId: 'fresh', url: 'https://fresh-tab.example/', title: 'Fresh tab' })).value;
    await coordinator.flushNow();
    const freshChildren = await gateway.getChildren(freshFolder.id);
    assert.equal(freshChildren.length, 1);
    assert.equal(freshChildren[0].url, 'https://fresh-tab.example/');
    assert.equal(freshChildren[0].id, (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId).bookmarkId);
    assert.equal((await gateway.getChildren(shadowRoot.id)).filter(child => child.url === 'https://fresh-tab.example/').length, 0, 'tab not placed at root level');
    assert.equal((await gateway.getChildren('1')).filter(child => child.url === 'https://fresh-tab.example/').length, 0, 'tab not placed on bookmarks bar');
    assert.equal(await simulator.get(freshFolder.id).then(() => true, () => false), true);
    void store;
});

test('group item metadata edit after external folder move never renames moved folder and recreates mapping under session folder', async () => {
    for (const reconcileBeforeFlush of [false, true]) {
        const harness = await createHarness();
        const { coordinator, domain, simulator, gateway } = harness;
        const { folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: `GroupMeta-${reconcileBeforeFlush}` });
        const group = (await domain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Original', color: 'blue' })).value;
        const child = (await domain.createTab({ sessionId: 's1', containerId: group.logicalId, url: 'https://child.example/', title: 'Child' })).value;
        await coordinator.init();
        await coordinator.flushNow();
        const groupLink = (await domain.shadowLinks()).find(link => link.logicalId === group.logicalId);
        const childLink = (await domain.shadowLinks()).find(link => link.logicalId === child.logicalId);
        const oldFolderId = groupLink.bookmarkId;
        await simulator.move(oldFolderId, { parentId: '1', index: 0 });
        await domain.updateGroupMeta(group.logicalId, { name: 'Renamed', color: 'red' });
        await coordinator._inboxQueue;
        if (reconcileBeforeFlush) await coordinator.reconcileInboxNow();
        await coordinator.flushNow();
        const movedFolder = await gateway.get(oldFolderId);
        assert.equal(movedFolder.parentId, '1');
        assert.equal(movedFolder.title, 'Original [blue]', 'externally moved folder is not renamed as our own');
        assert.deepEqual((await gateway.getChildren(oldFolderId)).map(entry => entry.id), [childLink.bookmarkId], 'no local writes into moved folder');
        const newContainer = (await domain.shadowContainers()).find(container => container.containerId === group.logicalId);
        assert.ok(newContainer && newContainer.status === 'ok');
        assert.notEqual(newContainer.bookmarkContainerId, oldFolderId);
        const newFolder = await gateway.get(newContainer.bookmarkContainerId);
        assert.equal(newFolder.parentId, folder.id);
        assert.equal(newFolder.title, 'Renamed [red]');
        const groupLinkAfter = (await domain.shadowLinks()).find(link => link.logicalId === group.logicalId);
        assert.equal(groupLinkAfter.baseParentBookmarkId, folder.id);
    }
});

test('external cross-container move import refreshes link lastExportedRevision to refreshed domain node revision', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    const { root, folder: folder1 } = await seedSessionWithFolder(harness, { sessionId: 's1', name: 'MoveOne' });
    const folder2 = await gateway.create({ parentId: root.id, title: 'MoveTwo' });
    await domain.seedSession({ sessionId: 's2', name: 'MoveTwo', title: 'MoveTwo', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    await domain.seedShadowContainer({
        containerId: 's2', bookmarkContainerId: folder2.id, baseOrderHash: await computeBookmarkOrderHash([]), status: 'ok', updatedAt: 1000
    });
    const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://moved.example/', title: 'Moved' })).value;
    await coordinator.init();
    await coordinator.flushNow();
    const linkBefore = (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId);
    assert.equal(linkBefore.baseParentBookmarkId, folder1.id);
    await simulator.move(linkBefore.bookmarkId, { parentId: folder2.id, index: 0 });
    await coordinator._inboxQueue;
    await coordinator.reconcileInboxNow();
    const nodeAfter = await domain.getNode(tab.logicalId);
    const linkAfter = (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId);
    assert.equal(domain.calls.applyExternalMove, 1);
    assert.equal(nodeAfter.containerId, 's2');
    assert.ok(nodeAfter.revision > linkBefore.lastExportedRevision);
    assert.equal(linkAfter.baseParentBookmarkId, folder2.id);
    assert.equal(linkAfter.lastExportedRevision, nodeAfter.revision, 'applyExternalMove refreshes lastExportedRevision');
});

test('nested-group takeover cleans all old conflicting session containers and links only after success', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway, store } = harness;
    const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => 2345 });
    await domain.seedSession({ sessionId: 'target', name: 'Target', title: 'Target', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    await domain.seedSession({ sessionId: 'source', name: 'Source', title: 'Source', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    const targetTab = (await domain.createTab({ sessionId: 'target', containerId: 'target', url: 'https://target.example/', title: 'Target tab' })).value;
    const outer = (await domain.createGroup({ sessionId: 'source', containerId: 'source', name: 'Outer', color: 'blue' })).value;
    const inner = (await domain.createGroup({ sessionId: 'source', containerId: outer.logicalId, name: 'Inner', color: 'red' })).value;
    await domain.createTab({ sessionId: 'source', containerId: outer.logicalId, url: 'https://outer-tab.example/', title: 'Outer tab' });
    await domain.createTab({ sessionId: 'source', containerId: inner.logicalId, url: 'https://inner-tab.example/', title: 'Inner tab' });
    await coordinator.init();
    await coordinator.flushNow();
    const sourceFolder = (await domain.shadowContainers()).find(container => container.containerId === 'source').bookmarkContainerId;
    const oldSourceContainerIds = ['source', outer.logicalId, inner.logicalId];
    const containersBefore = clone(await domain.shadowContainers());
    const linksBefore = clone(await domain.shadowLinks());
    const originalImport = domain.importBookmarkPlan.bind(domain);
    domain.importBookmarkPlan = async () => {
        throw new Error('simulated nested takeover failure');
    };
    await assert.rejects(
        importer.restoreSession({ sessionId: 'target', bookmarkFolderId: sourceFolder, confirmed: true, allowTakeover: true }),
        /simulated nested takeover failure/
    );
    domain.importBookmarkPlan = originalImport;
    assert.deepEqual(await domain.shadowContainers(), containersBefore, 'failed takeover leaves nested containers intact');
    assert.deepEqual(await domain.shadowLinks(), linksBefore, 'failed takeover leaves links intact');
    const restored = await importer.restoreSession({ sessionId: 'target', bookmarkFolderId: sourceFolder, confirmed: true, allowTakeover: true });
    assert.equal(restored.sessionId, 'target');
    const containersAfter = await domain.shadowContainers();
    const linksAfter = await domain.shadowLinks();
    for (const oldId of oldSourceContainerIds) {
        assert.equal(containersAfter.some(container => container.containerId === oldId), false, `old container ${oldId} removed after successful takeover`);
        assert.equal(linksAfter.some(link => link.logicalId === oldId), false, `old link ${oldId} removed after successful takeover`);
    }
    const newNodes = await store.getAllByIndex('nodes', 'bySessionId', 'target');
    assert.equal(newNodes.length, restored.nodeCount);
    const newLogicalIds = new Set(newNodes.map(node => node.logicalId));
    assert.ok(linksAfter.every(link => newLogicalIds.has(link.logicalId) && link.logicalId !== targetTab.logicalId));
    assert.equal(linksAfter.length, newNodes.length);
    const newGroupContainers = containersAfter.filter(container => container.containerId !== 'target');
    assert.equal(newGroupContainers.length, 2, 'two nested group containers created');
    for (const container of newGroupContainers) {
        assert.equal(linksAfter.some(link => link.logicalId === container.containerId && link.bookmarkId === container.bookmarkContainerId), true);
    }
    assert.equal(new Set(containersAfter.map(container => container.bookmarkContainerId)).size, containersAfter.length);
    void simulator; void gateway;
});

test('externally moved session folder is repaired into InfiniTabs root on dirty child flush even with populated verified-folder TTL cache', async () => {
    for (const reconcileBeforeFlush of [false, true]) {
        const harness = await createHarness();
        const { coordinator, domain, simulator, gateway } = harness;
        const { root, folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: `MoveRoot-${reconcileBeforeFlush}` });
        const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://move-root-original.example/', title: 'MoveRoot tab' })).value;
        await coordinator.init();
        await coordinator.flushNow();
        await coordinator.reconcileInboxNow();
        // Prior clean flush leaves the cross-pass TTL cache populated; the harness clock stays at 1000 (inside the 5-minute TTL).
        assert.equal(coordinator._verifiedFolderCache.has(folder.id), true, 'prior flush populates verified-folder TTL cache');
        const oldLink = (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId);
        const oldBookmarkId = oldLink.bookmarkId;
        const otherFolder = await gateway.create({ parentId: '1', title: 'Other destination' });
        await simulator.move(folder.id, { parentId: otherFolder.id, index: 0 });
        await coordinator._inboxQueue;
        if (reconcileBeforeFlush) await coordinator.reconcileInboxNow();
        await domain.updateTabMetadata(tab.logicalId, { title: 'MoveRoot edited', url: 'https://move-root-edited.example/' });
        const status = await coordinator.flushNow();
        assert.equal(status.lastError, null);
        // The moved external folder stays untouched and never receives our writes.
        const movedFolder = await gateway.get(folder.id);
        assert.equal(movedFolder.parentId, otherFolder.id, `reconcileBeforeFlush=${reconcileBeforeFlush}: moved folder stays at external parent`);
        assert.equal(movedFolder.title, `MoveRoot-${reconcileBeforeFlush}`);
        assert.deepEqual((await gateway.getChildren(folder.id)).map(child => child.id), [oldBookmarkId], 'no new bookmarks created inside moved folder');
        const oldBookmark = await gateway.get(oldBookmarkId);
        assert.equal(oldBookmark.title, 'MoveRoot tab', 'no content update written into moved folder');
        assert.equal(oldBookmark.url, 'https://move-root-original.example/');
        // Mapping is recreated under the InfiniTabs root and the dirty child exports there.
        const newContainer = (await domain.shadowContainers()).find(container => container.containerId === 's1');
        assert.ok(newContainer && newContainer.status === 'ok');
        assert.notEqual(newContainer.bookmarkContainerId, folder.id, 'session container maps to fresh folder');
        const newFolder = await gateway.get(newContainer.bookmarkContainerId);
        assert.equal(newFolder.parentId, root.id, 'recreated session folder parent is the InfiniTabs root');
        const newLink = (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId);
        assert.ok(newLink);
        assert.notEqual(newLink.bookmarkId, oldBookmarkId);
        assert.equal(newLink.baseParentBookmarkId, newFolder.id);
        const newBookmark = await gateway.get(newLink.bookmarkId);
        assert.equal(newBookmark.parentId, newFolder.id);
        assert.equal(newBookmark.title, 'MoveRoot edited');
        assert.equal(newBookmark.url, 'https://move-root-edited.example/');
        assert.equal((await domain.outboxRows()).length, 0);
        assert.equal((await domain.conflictRows()).filter(conflict => conflict.status === 'pending').length, 0);
        await coordinator.dispose();
    }
});

test('disabling shadow clears verified folder TTL cache so external folder deletion while disabled is repaired immediately on re-enable', async () => {
    for (const disableVia of ['setEnabled', 'setSettings']) {
        const harness = await createHarness();
        const { coordinator, domain, simulator, gateway } = harness;
        const { root, folder } = await seedSessionWithFolder(harness, { sessionId: 's1', name: `DisableCache-${disableVia}` });
        const tab = (await domain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://cache-tab.example/', title: 'Cache tab' })).value;
        await coordinator.init();
        await coordinator.flushNow();
        await coordinator.reconcileInboxNow();
        assert.equal(coordinator._verifiedFolderCache.has(folder.id), true, 'verified folder TTL cache populated before disable');
        if (disableVia === 'setEnabled') await coordinator.setEnabled(false);
        else coordinator.setSettings({ enabled: false });
        assert.equal(coordinator._verifiedFolderCache.size, 0, `${disableVia}: disabling clears the verified folder TTL cache`);
        await simulator.removeTree(folder.id);
        assert.equal(await simulator.get(folder.id).then(() => true, () => false), false);
        if (disableVia === 'setEnabled') {
            await coordinator.setEnabled(true);
        } else {
            coordinator.setSettings({ enabled: true });
            await coordinator.flushNow();
        }
        // The clock is still 1000 (well inside the 5-minute TTL), so immediate repair proves stale cached verification is not reused.
        const newContainer = (await domain.shadowContainers()).find(container => container.containerId === 's1');
        assert.ok(newContainer && newContainer.status === 'ok', `${disableVia}: vanished session folder repaired on re-enable`);
        assert.notEqual(newContainer.bookmarkContainerId, folder.id);
        const newFolder = await gateway.get(newContainer.bookmarkContainerId);
        assert.equal(newFolder.parentId, root.id);
        const newLink = (await domain.shadowLinks()).find(link => link.logicalId === tab.logicalId);
        assert.ok(newLink);
        const recreatedBookmark = await gateway.get(newLink.bookmarkId);
        assert.equal(recreatedBookmark.parentId, newFolder.id);
        assert.equal(recreatedBookmark.title, 'Cache tab');
        assert.equal(recreatedBookmark.url, 'https://cache-tab.example/');
        assert.equal((await domain.outboxRows()).length, 0);
        await coordinator.dispose();
    }
});

test('adopts an existing legacy InfiniTabs root under Other Bookmarks without creating a duplicate root under the Bookmarks bar', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, gateway } = harness;
    await domain.seedSession({ sessionId: 'legacy-other-root', name: 'Legacy Other Root', title: 'Legacy Other Root', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    const legacyRoot = await simulator.create({ parentId: '2', title: 'InfiniTabs Sessions' });
    await coordinator.init();
    await coordinator.flushNow();
    const barRoots = (await gateway.getChildren('1')).filter(child => child.title === 'InfiniTabs Sessions');
    assert.equal(barRoots.length, 0, 'existing legacy root under Other Bookmarks must be adopted, never duplicated under the bar');
    const container = (await domain.shadowContainers()).find(entry => entry.containerId === 'legacy-other-root');
    assert.ok(container && container.status === 'ok');
    const folder = await gateway.get(container.bookmarkContainerId);
    assert.equal(folder.parentId, legacyRoot.id);
    assert.ok((await gateway.getChildren(legacyRoot.id)).some(child => child.id === folder.id));
    assert.equal((await gateway.getChildren('2')).some(child => child.id === legacyRoot.id), true);
    await coordinator.dispose();
});

test('external maintenance fence keeps shadow init, flush and inbox work from racing migration mapping writes and resumes normally', async () => {
    const harness = await createHarness();
    const { coordinator, domain, simulator, counted, timers, store } = harness;
    await domain.seedSession({ sessionId: 'live-window-session', name: 'Live Window', title: 'Live Window', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    const liveTab = await domain.createTab({ sessionId: 'live-window-session', containerId: 'live-window-session', url: 'https://live-before-fence.example/', title: 'Live Before Fence' });
    assert.ok(liveTab?.value?.logicalId);

    // A legacy importer is about to write its shadow mappings while the live session already has pending outbox work.
    await coordinator.beginExternalMaintenance('legacy-migration');
    const migrationRoot = await simulator.create({ parentId: '2', title: 'InfiniTabs Sessions' });
    const migrationFolder = await simulator.create({ parentId: migrationRoot.id, title: 'Imported Legacy Session [windowId:7]' });
    await domain.seedSession({ sessionId: 'imported-legacy-session', name: 'Imported Legacy Session', title: 'Imported Legacy Session', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
    await domain.seedShadowContainer({
        containerId: 'imported-legacy-session',
        bookmarkContainerId: migrationFolder.id,
        baseOrderHash: await computeBookmarkOrderHash([]),
        status: 'ok',
        updatedAt: 500
    });
    counted.resetCounts();

    // Even an explicit flush, inbox reconcile or scheduled quiet/max timer must not call bookmarks or rewrite mappings during the fence.
    coordinator.scheduleFlush();
    timers.advance(700000);
    const fencedStatus = await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    assert.equal(Object.values(counted.counts).reduce((total, value) => total + value, 0), 0, 'fenced flush/inbox work makes zero bookmark API calls');
    assert.ok(fencedStatus.pendingOutboxCount >= 1, 'pending outbox work is reported as still pending while fenced');
    assert.ok((await domain.outboxRows()).some(row => row.logicalId === liveTab.value.logicalId), 'outbox rows survive the fence');
    const preservedContainer = (await domain.shadowContainers()).find(container => container.containerId === 'imported-legacy-session');
    assert.ok(preservedContainer && preservedContainer.bookmarkContainerId === migrationFolder.id, 'migration mapping is untouched while fenced');

    await coordinator.endExternalMaintenance();
    await coordinator.init();
    await coordinator.flushNow();
    await coordinator.reconcileInboxNow();
    assert.ok(Object.values(counted.counts).reduce((total, value) => total + value, 0) > 0, 'bookmark reconciliation runs after migration completes');
    assert.equal((await domain.outboxRows()).length, 0, 'pending outbox rows reconcile normally after release');
    assert.equal((await store.readAll('shadowContainers')).find(container => container.containerId === 'imported-legacy-session').bookmarkContainerId, migrationFolder.id, 'existing migration folder mapping is reused rather than duplicated');
    const liveContainer = (await domain.shadowContainers()).find(container => container.containerId === 'live-window-session');
    assert.ok(liveContainer && liveContainer.status === 'ok');
    const liveFolder = (await simulator.get(liveContainer.bookmarkContainerId))[0];
    assert.equal(liveFolder.parentId, migrationRoot.id, 'live session mirrors under the existing legacy root');
    await coordinator.dispose();
});

test('resolveConflict rejects with retryable BOOKMARK_SHADOW_BUSY while external maintenance fence is active and resolves after release', async () => {
    const harness = await createHarness();
    const { coordinator, store } = harness;
    await store.runTransaction(['shadowConflicts'], 'readwrite', tx => {
        tx.put('shadowConflicts', {
            conflictId: 'fenced-conflict',
            type: 'folder',
            logicalId: 'missing-node',
            bookmarkId: 'bm-fenced',
            status: 'pending',
            createdAt: 1
        });
    });
    await coordinator.beginExternalMaintenance('legacy-migration');
    let timeoutHandle = null;
    try {
        const raced = await Promise.race([
            coordinator.resolveConflict('fenced-conflict', 'dismiss-keep-detached')
                .then(value => ({ value }), error => ({ error })),
            new Promise(resolve => {
                timeoutHandle = setTimeout(() => resolve({ timedOut: true }), 200);
            })
        ]);
        clearTimeout(timeoutHandle);
        assert.equal(raced.timedOut, undefined, 'fenced resolveConflict must return promptly instead of waiting for fence release');
        assert.ok(raced.error instanceof Error);
        assert.equal(raced.error.code, 'BOOKMARK_SHADOW_BUSY');
        assert.equal(raced.error.retryable, true);
        assert.equal((await store.read('shadowConflicts', 'fenced-conflict')).status, 'pending');
    } finally {
        if (timeoutHandle !== null) clearTimeout(timeoutHandle);
        coordinator.endExternalMaintenance();
    }
    const resolved = await coordinator.resolveConflict('fenced-conflict', 'dismiss-keep-detached');
    assert.equal(resolved.status, 'resolved');
});

test('setEnabled(true) rejects with retryable BOOKMARK_SHADOW_BUSY while external maintenance fence is active without changing settings', async () => {
    const harness = await createHarness({ settings: { enabled: false } });
    const { coordinator } = harness;
    await coordinator.init();
    const before = coordinator.getSettings();
    await coordinator.beginExternalMaintenance('legacy-migration');
    try {
        await assert.rejects(
            () => coordinator.setEnabled(true),
            error => error?.code === 'BOOKMARK_SHADOW_BUSY' && error?.retryable === true
        );
        assert.deepEqual(coordinator.getSettings(), before, 'busy rejection leaves settings unchanged');
        assert.equal(coordinator.getSettings().enabled, false);
    } finally {
        coordinator.endExternalMaintenance();
    }
    await coordinator.setEnabled(true);
    assert.equal(coordinator.getSettings().enabled, true);
    await coordinator.dispose();
});

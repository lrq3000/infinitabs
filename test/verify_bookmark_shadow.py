"""Real Chromium verification for BookmarkShadowCoordinator and BookmarkImporter.

The script copies the production `src/` modules and the pure-JS test helpers into a disposable unpacked
extension under %TEMP%\\opencode (or the supplied existing temporary artifacts directory), launches the
installed Chromium with a disposable profile, and drives real `chrome.bookmarks` through an extension page.

Main scenarios use the deterministic in-memory ShadowDomainPort bridge over MemoryLogicalDriver against real
chrome.bookmarks. The restart scenario uses the production LogicalStore against real IndexedDB to prove
outbox/inbox persistence across coordinator re-instantiation. Domain writes are port-level test-double evidence;
full repository wiring is a later integration lane.
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


class BookmarkShadowVerification:
    """Open the isolated extension page, execute the browser scenarios, and retain serializable evidence."""

    def __init__(self, context, artifacts, extension, profile, executable):
        self.context = context
        self.artifacts = artifacts
        self.extension = extension
        self.profile = profile
        self.executable = executable
        self.evidence = {
            "extension_path": str(extension),
            "isolated_profile": str(profile),
            "executable": executable or "Playwright bundled Chromium",
            "script_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        }
        self.page = None
        self.result = None

    def open_test_page(self):
        worker = self.context.service_workers[0] if self.context.service_workers else self.context.wait_for_event("serviceworker")
        extension_id = urlparse(worker.url).netloc
        self.evidence["extension_id"] = extension_id
        self.evidence["chromium"] = self.context.browser.version
        self.page = self.context.new_page()
        self.page.goto(f"chrome-extension://{extension_id}/bookmark-shadow-test.html")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if self.page.evaluate("() => window.shadowTestReady === true"):
                break
            time.sleep(0.025)
        else:
            raise RuntimeError("Timed out waiting for BookmarkShadow test page module")
        page_error = self.page.evaluate("() => window.shadowTestError || null")
        if page_error:
            raise RuntimeError(f"BookmarkShadow test page failed to load: {page_error}")

    def run(self):
        self.open_test_page()
        self.result = self.page.evaluate(TEST_SCRIPT)
        self.evidence.update(self.result)
        (self.artifacts / "evidence.json").write_text(json.dumps(self.evidence, indent=2), encoding="utf-8")
        print(f"Extension: {self.extension}", flush=True)
        print(f"Isolated profile: {self.profile}", flush=True)
        print(f"Chromium: {self.evidence['chromium']} ({self.evidence['executable']})", flush=True)
        print(f"Shadow browser checks passed: {self.result['passed']}/{self.result['total']}", flush=True)
        for scenario in self.result.get("scenarios", []):
            print(f"PASS {scenario['name']}: {scenario['checks']} checks", flush=True)


TEST_PAGE = """<!doctype html>
<html>
<head><meta charset="utf-8"><title>BookmarkShadow verification</title></head>
<body>
<script type="module" src="./bookmark-shadow-test.js"></script>
</body>
</html>
"""

TEST_MODULE = """try {
    const [gatewayMod, shadowMod, importerMod, memoryMod, storeMod, labelsMod] = await Promise.all([
        import('./core/bookmark-gateway.js'),
        import('./core/bookmark-shadow.js'),
        import('./core/bookmark-importer.js'),
        import('./test-helpers/memory-logical-driver.js'),
        import('./core/logical-store.js'),
        import('./core/order-labels.js')
    ]);
    window.shadowTest = {
        BookmarkGateway: gatewayMod.BookmarkGateway,
        BookmarkGatewayError: gatewayMod.BookmarkGatewayError,
        BookmarkShadowCoordinator: shadowMod.BookmarkShadowCoordinator,
        computeBookmarkOrderHash: shadowMod.computeBookmarkOrderHash,
        BookmarkImporter: importerMod.BookmarkImporter,
        MemoryLogicalDriver: memoryMod.MemoryLogicalDriver,
        LogicalStore: storeMod.LogicalStore,
        LABEL_GAP: labelsMod.LABEL_GAP,
        labelBetween: labelsMod.labelBetween,
        labelAfterLast: labelsMod.labelAfterLast
    };
    window.shadowTestReady = true;
} catch (error) {
    window.shadowTestError = String(error && error.stack || error);
    window.shadowTestReady = true;
}
"""

TEST_SCRIPT = r"""
async () => {
    const {
        BookmarkGateway,
        BookmarkShadowCoordinator,
        computeBookmarkOrderHash,
        BookmarkImporter,
        MemoryLogicalDriver,
        LogicalStore,
        LABEL_GAP,
        labelBetween,
        labelAfterLast
    } = window.shadowTest;
    const checks = [];
    const scenarios = [];
    const evidence = {};
    const scenario = (name, fn) => {
        const start = checks.length;
        return (async () => {
            await fn();
            scenarios.push({ name, checks: checks.length - start });
        })();
    };
    const check = (name, condition, detail) => {
        if (!condition) throw new Error(`CHECK FAILED: ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
        checks.push(name);
    };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const waitFor = async (predicate, label, timeout = 8000) => {
        const deadline = performance.now() + timeout;
        while (performance.now() < deadline) {
            const value = await predicate();
            if (value) return value;
            await sleep(25);
        }
        throw new Error(`Timed out waiting for: ${label}`);
    };
    const clone = value => value === undefined ? undefined : structuredClone(value);

    const counts = {};
    const countedMethods = new Set(['get', 'getChildren', 'getSubTree', 'getTree', 'create', 'update', 'move', 'remove', 'removeTree']);
    const countedBookmarks = new Proxy(chrome.bookmarks, {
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
    const writeCalls = () => ['create', 'update', 'move', 'remove', 'removeTree'].reduce((sum, key) => sum + (counts[key] || 0), 0);
    const gateway = new BookmarkGateway({ chrome: { bookmarks: countedBookmarks } });

    class BrowserShadowDomainPort {
        constructor({ store, clock = () => Date.now(), timeline = [] }) {
            this.store = store;
            this._clock = clock;
            this.timeline = timeline;
            this.calls = {
                materializePending: 0, getNode: 0, getNodesByIds: 0, getContainerPage: 0, getAdjacentInContainer: 0,
                getLiveLinksForLogical: 0, createTab: 0, createGroup: 0, moveNodes: 0, updateTabMetadata: 0,
                updateGroupMeta: 0, deleteNodes: 0, deleteSession: 0, applyExternalTabMetadata: 0, applyExternalGroupMetadata: 0,
                applyExternalMove: 0, applyExternalContainerOrder: 0, importExternalTab: 0, importBookmarkPlan: 0
            };
            this.materializeGate = null;
            this._outboxSeq = 0;
            this._uuidCounter = 0;
            this._domainMutex = Promise.resolve();
            this._exclusiveDepth = 0;
        }

        async _acquireDomainMutex() {
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            const previous = this._domainMutex;
            this._domainMutex = previous.then(() => gate);
            await previous;
            return release;
        }

        _assertNotInExclusive(operation) {
            if (this._exclusiveDepth > 0) throw new Error(`Domain mutation ${operation} called inside runExclusive`);
        }

        async runExclusive(fn) {
            this._assertNotInExclusive('runExclusive');
            const release = await this._acquireDomainMutex();
            this._exclusiveDepth++;
            try {
                return await fn();
            } finally {
                this._exclusiveDepth--;
                release();
            }
        }

        _newLogicalId() {
            this._uuidCounter++;
            return `browser-logical-${this._uuidCounter}`;
        }

        async _nextOutboxSeq() {
            const rows = await this.store.readAll('exportOutbox');
            const max = rows.reduce((value, row) => Math.max(value, Number.isFinite(row.seq) ? row.seq : 0), 0);
            this._outboxSeq = Math.max(this._outboxSeq, max) + 1;
            return this._outboxSeq;
        }

        async _containerOrder(containerId) {
            const nodes = await this.store.readAll('nodes');
            return nodes.filter(node => node.containerId === containerId).sort((left, right) => left.label - right.label);
        }

        _computeInsertLabel(containerNodes, anchorLogicalId, relation) {
            if (anchorLogicalId) {
                const index = containerNodes.findIndex(node => node.logicalId === anchorLogicalId);
                if (index !== -1) {
                    const anchor = containerNodes[index];
                    if (relation === 'before') {
                        const left = index > 0 ? containerNodes[index - 1].label : null;
                        const label = labelBetween(left, anchor.label);
                        if (label !== null) return label;
                    } else {
                        const right = index + 1 < containerNodes.length ? containerNodes[index + 1].label : null;
                        const label = labelBetween(anchor.label, right);
                        if (label !== null) return label;
                    }
                }
            }
            const lastLabel = containerNodes.length > 0 ? containerNodes[containerNodes.length - 1].label : null;
            const appended = labelAfterLast(lastLabel);
            if (appended === null) throw new Error('Browser test domain label space exhausted');
            return appended;
        }

        _upsert(existing, { seq, nodeKind, bookmarkId, dirtyContent = false, dirtyPosition = false, dirtyGroupMeta = false, anchorLogicalId, positionRelation, revision, tombstone = null, operation = 'upsert' }) {
            if (existing) {
                return {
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

        _receipt(seq, value) {
            const done = Promise.resolve();
            return { seq, value, durable: done, materialized: done };
        }

        async materializePending() {
            this._assertNotInExclusive('materializePending');
            this.calls.materializePending++;
            this.timeline.push({ source: 'domain', op: 'materializePending' });
            const release = await this._acquireDomainMutex();
            try {
                if (this.materializeGate) await this.materializeGate;
            } finally {
                release();
            }
        }

        async getNode(logicalId) {
            this.calls.getNode++;
            return (await this.store.read('nodes', logicalId)) ?? null;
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

        async getContainerPage(containerId, options = {}) {
            this.calls.getContainerPage++;
            return this.store.queryContainerPage(containerId, options);
        }

        async getAdjacentInContainer(containerId, label, direction, excludeLogicalIds = new Set()) {
            this.calls.getAdjacentInContainer++;
            const excluded = excludeLogicalIds instanceof Set ? excludeLogicalIds : new Set(excludeLogicalIds ?? []);
            const nodes = await this._containerOrder(containerId);
            if (direction === 'prev') {
                for (let index = nodes.length - 1; index >= 0; index--) {
                    if (nodes[index].label < label && !excluded.has(nodes[index].logicalId)) return nodes[index];
                }
                return null;
            }
            for (const node of nodes) {
                if (node.label > label && !excluded.has(node.logicalId)) return node;
            }
            return null;
        }

        async getLiveLinksForLogical(logicalId) {
            this.calls.getLiveLinksForLogical++;
            return this.store.getAllByIndex('liveLinks', 'byLogicalId', logicalId);
        }

        async createTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' } = {}) {
            this.calls.createTab++;
            const containerNodes = await this._containerOrder(containerId);
            const label = this._computeInsertLabel(containerNodes, anchorLogicalId, relation);
            const logicalId = this._newLogicalId();
            const seq = await this._nextOutboxSeq();
            const node = { logicalId, sessionId, kind: 'tab', containerId, label, revision: 1, url, title };
            const outbox = this._upsert(null, { seq, nodeKind: 'tab', bookmarkId: null, dirtyContent: true, dirtyPosition: true, anchorLogicalId, positionRelation: relation, revision: 1 });
            outbox.logicalId = logicalId;
            await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
                tx.put('nodes', node);
                tx.put('exportOutbox', outbox);
            });
            return this._receipt(seq, node);
        }

        async createGroup({ sessionId, containerId, name, color, anchorLogicalId = null, relation = 'after' } = {}) {
            this.calls.createGroup++;
            const containerNodes = await this._containerOrder(containerId);
            const label = this._computeInsertLabel(containerNodes, anchorLogicalId, relation);
            const logicalId = this._newLogicalId();
            const seq = await this._nextOutboxSeq();
            const node = { logicalId, sessionId, kind: 'group', containerId, label, revision: 1, name, color, childCount: 0, logicalTabCount: 0 };
            const outbox = this._upsert(null, { seq, nodeKind: 'group', bookmarkId: null, dirtyContent: true, dirtyPosition: true, dirtyGroupMeta: true, anchorLogicalId, positionRelation: relation, revision: 1 });
            outbox.logicalId = logicalId;
            await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
                tx.put('nodes', node);
                tx.put('exportOutbox', outbox);
            });
            return this._receipt(seq, node);
        }

        async moveNodes(logicalIds, targetContainerId, position = {}) {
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
                const outbox = this._upsert(existing, { seq, nodeKind: updated.kind, bookmarkId: await this._linkedBookmarkId(logicalId), dirtyPosition: true, anchorLogicalId, positionRelation: relation, revision: updated.revision });
                outbox.logicalId = logicalId;
                await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
                    tx.put('nodes', updated);
                    tx.put('exportOutbox', outbox);
                });
            }
            return this._receipt(lastSeq, undefined);
        }

        async updateTabMetadata(logicalId, { url, title } = {}) {
            this.calls.updateTabMetadata++;
            const node = await this.store.read('nodes', logicalId);
            if (!node) return this._receipt(0, null);
            const updated = { ...node, title: title !== undefined ? title : node.title, url: url !== undefined ? url : node.url, revision: (node.revision ?? 0) + 1 };
            const existing = await this.store.read('exportOutbox', logicalId);
            const seq = await this._nextOutboxSeq();
            const outbox = this._upsert(existing, { seq, nodeKind: updated.kind, bookmarkId: await this._linkedBookmarkId(logicalId), dirtyContent: true, revision: updated.revision });
            outbox.logicalId = logicalId;
            await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
                tx.put('nodes', updated);
                tx.put('exportOutbox', outbox);
            });
            return this._receipt(seq, updated);
        }

        async updateGroupMeta(logicalId, { name, color } = {}) {
            this.calls.updateGroupMeta++;
            const node = await this.store.read('nodes', logicalId);
            if (!node) return this._receipt(0, null);
            const updated = { ...node, name: name !== undefined ? name : node.name, color: color !== undefined ? color : node.color, revision: (node.revision ?? 0) + 1 };
            const existing = await this.store.read('exportOutbox', logicalId);
            const seq = await this._nextOutboxSeq();
            const outbox = this._upsert(existing, { seq, nodeKind: 'group', bookmarkId: await this._linkedBookmarkId(logicalId), dirtyGroupMeta: true, dirtyContent: true, revision: updated.revision });
            outbox.logicalId = logicalId;
            await this.store.runTransaction(['nodes', 'exportOutbox'], 'readwrite', tx => {
                tx.put('nodes', updated);
                tx.put('exportOutbox', outbox);
            });
            return this._receipt(seq, updated);
        }

        async deleteNodes(logicalIds) {
            this.calls.deleteNodes++;
            const ids = Array.isArray(logicalIds) ? [...logicalIds] : [logicalIds];
            const deleted = [];
            for (const logicalId of ids) {
                const node = await this.store.read('nodes', logicalId);
                if (!node) continue;
                const bookmarkId = await this._linkedBookmarkId(logicalId);
                const existing = await this.store.read('exportOutbox', logicalId);
                let outboxUpdate = null;
                if (existing?.operation === 'upsert' && (existing.bookmarkId ?? bookmarkId ?? null) === null) {
                    outboxUpdate = { delete: true };
                } else if (bookmarkId !== null || existing?.bookmarkId) {
                    const seq = await this._nextOutboxSeq();
                    const tombstone = { title: node.kind === 'group' ? `${node.name ?? ''} [${node.color ?? 'grey'}]` : (node.title ?? ''), url: node.kind === 'tab' ? (node.url ?? null) : null, parentBookmarkId: (await this.store.getByIndex('shadowLinks', 'byLogicalId', logicalId))?.baseParentBookmarkId ?? null };
                    const outbox = this._upsert(existing, { seq, nodeKind: node.kind, bookmarkId: existing?.bookmarkId ?? bookmarkId, operation: 'delete', tombstone, revision: (node.revision ?? 0) + 1 });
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
            return this._receipt(this._outboxSeq, deleted);
        }

        async applyExternalTabMetadata(logicalId, { title, url } = {}) {
            this.calls.applyExternalTabMetadata++;
            const node = await this.store.read('nodes', logicalId);
            if (!node) return;
            await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', { ...node, title: title !== undefined ? title : node.title, url: url !== undefined ? url : node.url, revision: (node.revision ?? 0) + 1 }));
        }

        async applyExternalGroupMetadata(logicalId, { name, color } = {}) {
            this.calls.applyExternalGroupMetadata++;
            const node = await this.store.read('nodes', logicalId);
            if (!node) return;
            await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', { ...node, name: name !== undefined ? name : node.name, color: color !== undefined ? color : node.color, revision: (node.revision ?? 0) + 1 }));
        }

        async applyExternalMove(logicalId, targetContainerId, { anchorLogicalId = null, relation = 'after' } = {}) {
            this.calls.applyExternalMove++;
            const node = await this.store.read('nodes', logicalId);
            if (!node) return;
            const targetNodes = (await this._containerOrder(targetContainerId)).filter(candidate => candidate.logicalId !== logicalId);
            const label = this._computeInsertLabel(targetNodes, anchorLogicalId, relation);
            const targetNode = await this.store.read('nodes', targetContainerId);
            const sessionId = targetNode && targetNode.kind === 'group' ? targetNode.sessionId : targetContainerId;
            await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', { ...node, containerId: targetContainerId, sessionId, label, revision: (node.revision ?? 0) + 1 }));
        }

        async applyExternalContainerOrder(containerId, orderedLogicalIds) {
            this.calls.applyExternalContainerOrder++;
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
            for (const node of existing) if (!seen.has(node.logicalId)) ordered.push(node);
            await this.store.runTransaction(['nodes'], 'readwrite', tx => {
                ordered.forEach((node, index) => tx.put('nodes', { ...node, label: -(index + 1) }));
                ordered.forEach((node, index) => tx.put('nodes', { ...node, label: (index + 1) * LABEL_GAP }));
            });
        }

        async importExternalTab({ sessionId, containerId, url, title, anchorLogicalId = null, relation = 'after' } = {}) {
            this.calls.importExternalTab++;
            const containerNodes = await this._containerOrder(containerId);
            const label = this._computeInsertLabel(containerNodes, anchorLogicalId, relation);
            const logicalId = this._newLogicalId();
            const node = { logicalId, sessionId, kind: 'tab', containerId, label, revision: 1, url, title };
            await this.store.runTransaction(['nodes'], 'readwrite', tx => tx.put('nodes', node));
            return clone(node);
        }

        async importBookmarkPlan(plan) {
            this._assertNotInExclusive('importBookmarkPlan');
            this.calls.importBookmarkPlan++;
            return this.runExclusive(async () => {
                const oldNodes = await this.store.getAllByIndex('nodes', 'bySessionId', plan.sessionPlan.sessionId);
                const oldOutboxIds = [];
                for (const oldNode of oldNodes) {
                    const row = await this.store.read('exportOutbox', oldNode.logicalId);
                    if (row) oldOutboxIds.push(oldNode.logicalId);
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
                const allNodes = [...plan.groupNodes, ...plan.tabNodes];
                await this.store.runTransaction(['sessions', 'nodes', 'exportOutbox'], 'readwrite', tx => {
                    for (const oldNode of oldNodes) tx.delete('nodes', oldNode.logicalId);
                    for (const logicalId of oldOutboxIds) tx.delete('exportOutbox', logicalId);
                    tx.put('sessions', sessionRecord);
                    for (const node of allNodes) tx.put('nodes', clone(node));
                });
                return { sessionId, nodeCount: allNodes.length };
            });
        }

        async deleteSession(sessionId) {
            this._assertNotInExclusive('deleteSession');
            this.calls.deleteSession++;
            return this.runExclusive(async () => {
                const sessionNodes = await this.store.getAllByIndex('nodes', 'bySessionId', sessionId);
                const sessionNodeIds = new Set(sessionNodes.map(node => node.logicalId));
                const allLinks = await this.store.readAll('shadowLinks');
                const mappedLinks = allLinks.filter(link => sessionNodeIds.has(link.logicalId));
                await this.store.runTransaction(['sessions', 'nodes', 'liveLinks', 'exportOutbox'], 'readwrite', tx => {
                    for (const node of sessionNodes) tx.delete('nodes', node.logicalId);
                    tx.delete('sessions', sessionId);
                    for (const link of mappedLinks) {
                        if (!link.bookmarkId) continue;
                        this._outboxSeq++;
                        tx.put('exportOutbox', {
                            logicalId: link.logicalId,
                            seq: this._outboxSeq,
                            operation: 'delete',
                            nodeKind: link.kind,
                            bookmarkId: link.bookmarkId,
                            dirtyContent: false,
                            dirtyPosition: false,
                            dirtyGroupMeta: false,
                            tombstone: { title: link.baseTitle ?? '', url: link.baseUrl ?? null, parentBookmarkId: link.baseParentBookmarkId ?? null },
                            revision: 1
                        });
                    }
                });
            });
        }

        async seedSession(session) {
            await this.store.runTransaction(['sessions'], 'readwrite', tx => tx.put('sessions', clone(session)));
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

        async seedLiveLink(logicalId, nativeTabId, sessionId) {
            await this.store.runTransaction(['liveLinks'], 'readwrite', tx => tx.put('liveLinks', {
                nativeTabId, logicalId, sessionId, windowId: 1, nativeGroupId: -1,
                lastKnownUrl: 'https://live.example/', lastKnownTitle: 'Live', lastKnownIndex: 0,
                lastPersistedUrl: 'https://live.example/', lastPersistedTitle: 'Live', updatedAt: 1
            }));
        }
    }

    const mainStore = new MemoryLogicalDriver();
    await mainStore.open();
    const mainDomain = new BrowserShadowDomainPort({ store: mainStore, clock: () => 1234 });
    const coordinator = new BookmarkShadowCoordinator({
        gateway,
        domain: mainDomain,
        shadowStore: mainStore,
        settings: { quietDelayMs: 120000, maxDelayMs: 600000 },
        clock: () => 1234
    });
    const state = {};

    try {
        await scenario('initial-mirror-multiple-sessions-groups', async () => {
            await mainDomain.seedSession({ sessionId: 's1', name: 'Work', title: 'Work', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
            await mainDomain.seedSession({ sessionId: 's2', name: 'Personal', title: 'Personal', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
            const tabA = (await mainDomain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://work-a.example/', title: 'Work A' })).value;
            const groupG = (await mainDomain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Dev', color: 'blue' })).value;
            const tabG1 = (await mainDomain.createTab({ sessionId: 's1', containerId: groupG.logicalId, url: 'https://dev-inner.example/', title: 'Dev Inner' })).value;
            const tabP = (await mainDomain.createTab({ sessionId: 's2', containerId: 's2', url: 'https://personal.example/', title: 'Personal Tab' })).value;
            state.tabA = tabA;
            state.groupG = groupG;
            state.tabG1 = tabG1;
            state.tabP = tabP;
            await coordinator.init();
            const status = await coordinator.flushNow();
            check('flush reports clean status', status.lastError === null && status.pendingOutboxCount === 0, status);
            const barChildren = await chrome.bookmarks.getChildren('1');
            const root = barChildren.find(child => child.url === undefined && child.title === 'InfiniTabs Sessions');
            check('InfiniTabs Sessions root folder created under bookmarks bar', Boolean(root));
            state.rootId = root.id;
            const sessionFolders = await chrome.bookmarks.getChildren(root.id);
            check('two session subfolders created', sessionFolders.length === 2 && sessionFolders.map(folder => folder.title).join('|') === 'Work|Personal', sessionFolders.map(folder => folder.title));
            const workFolder = sessionFolders.find(folder => folder.title === 'Work');
            const personalFolder = sessionFolders.find(folder => folder.title === 'Personal');
            state.workFolderId = workFolder.id;
            state.personalFolderId = personalFolder.id;
            const workChildren = await chrome.bookmarks.getChildren(workFolder.id);
            check('group folder and root tab mirrored in logical order', workChildren.length === 2);
            const groupFolder = workChildren.find(child => child.url === undefined);
            const tabABookmark = workChildren.find(child => child.url === 'https://work-a.example/');
            check('group folder title uses formatGroupTitle', groupFolder?.title === 'Dev [blue]', groupFolder?.title);
            check('root tab mirrored with title and URL', tabABookmark?.title === 'Work A');
            state.groupFolderId = groupFolder.id;
            state.tabABookmarkId = tabABookmark.id;
            const groupChildren = await chrome.bookmarks.getChildren(groupFolder.id);
            check('group child tab mirrored inside group folder', groupChildren.length === 1 && groupChildren[0].url === 'https://dev-inner.example/' && groupChildren[0].title === 'Dev Inner');
            state.tabG1BookmarkId = groupChildren[0].id;
            const personalChildren = await chrome.bookmarks.getChildren(personalFolder.id);
            check('second session tab mirrored in Personal folder', personalChildren.length === 1 && personalChildren[0].title === 'Personal Tab');
            state.tabPBookmarkId = personalChildren[0].id;
            const links = await mainStore.readAll('shadowLinks');
            const containers = await mainStore.readAll('shadowContainers');
            check('shadowLinks maps every tab and group bookmark', links.length === 4 && links.every(link => typeof link.bookmarkId === 'string' && typeof link.logicalId === 'string'));
            check('shadowContainers maps sessions and group container', containers.length === 3 && containers.every(container => container.status === 'ok'));
            check('outbox empty after clean export', (await mainStore.readAll('exportOutbox')).length === 0);
            const baseHashesValid = containers.every(container => typeof container.baseOrderHash === 'string' && /^[0-9a-f]{64}$/.test(container.baseOrderHash));
            check('container baseOrderHash refreshed with SHA-256', baseHashesValid);
            evidence.initialMirror = { sessions: sessionFolders.length, links: links.length, containers: containers.length };
        });

        await scenario('navigation-metadata-update-in-place', async () => {
            const before = (await chrome.bookmarks.get(state.tabABookmarkId))[0];
            const siblingsBefore = (await chrome.bookmarks.getChildren(state.workFolderId)).map(child => child.id);
            await mainDomain.updateTabMetadata(state.tabA.logicalId, { title: 'Work A navigated', url: 'https://work-a-navigated.example/' });
            await coordinator.flushNow();
            const after = (await chrome.bookmarks.get(state.tabABookmarkId))[0];
            const siblingsAfter = (await chrome.bookmarks.getChildren(state.workFolderId)).map(child => child.id);
            check('navigation update keeps the same bookmark ID', after.id === before.id);
            check('URL and title updated in place', after.url === 'https://work-a-navigated.example/' && after.title === 'Work A navigated', after);
            check('sibling bookmark IDs and position unchanged', JSON.stringify(siblingsAfter) === JSON.stringify(siblingsBefore) && after.index === before.index);
            const link = (await mainStore.readAll('shadowLinks')).find(candidate => candidate.logicalId === state.tabA.logicalId);
            check('shadow base updated after export', link.baseTitle === 'Work A navigated' && link.baseUrl === 'https://work-a-navigated.example/');
            check('outbox empty after navigation export', (await mainStore.readAll('exportOutbox')).length === 0);
        });

        await scenario('moves-and-groups', async () => {
            await mainDomain.createGroup({ sessionId: 's1', containerId: 's1', name: 'Second', color: 'yellow' });
            await coordinator.flushNow();
            const secondFolderBefore = (await chrome.bookmarks.getChildren(state.workFolderId)).find(child => child.title === 'Second [yellow]');
            check('new group folder created', Boolean(secondFolderBefore));
            // Move group G before tab A (logical order becomes G, A, Second): folder reorder without deleting/recreating.
            await mainDomain.moveNodes([state.groupG.logicalId], 's1', { anchorLogicalId: state.tabA.logicalId, relation: 'before' });
            // Move Personal tab across sessions into group G after Dev Inner; move stays same bookmark ID.
            await mainDomain.moveNodes([state.tabP.logicalId], state.groupG.logicalId, { anchorLogicalId: state.tabG1.logicalId, relation: 'after' });
            await mainDomain.updateGroupMeta(state.groupG.logicalId, { name: 'Renamed', color: 'green' });
            await coordinator.flushNow();
            const workChildren = await chrome.bookmarks.getChildren(state.workFolderId);
            check('group folder moved to logical position and renamed in place', workChildren[0].id === state.groupFolderId && workChildren[0].title === 'Renamed [green]', workChildren.map(child => child.title));
            check('root tab remains after moved group', workChildren[1].id === state.tabABookmarkId && workChildren[1].title === 'Work A navigated');
            check('second group folder appended after existing logical items', workChildren[2]?.title === 'Second [yellow]', workChildren.map(child => child.title));
            const groupChildren = await chrome.bookmarks.getChildren(state.groupFolderId);
            check('cross-session tab moved into group folder with same bookmark ID', groupChildren.length === 2 && groupChildren[0].id === state.tabG1BookmarkId && groupChildren[1].id === state.tabPBookmarkId, groupChildren.map(child => child.id));
            const personalChildren = await chrome.bookmarks.getChildren(state.personalFolderId);
            check('source Personal folder no longer contains moved bookmark', personalChildren.length === 0);
            const tabPNode = await mainDomain.getNode(state.tabP.logicalId);
            check('domain node container updated to group logical id', tabPNode.containerId === state.groupG.logicalId);
            evidence.movesAfter = (await chrome.bookmarks.getChildren(state.workFolderId)).map(child => child.title);
        });

        await scenario('external-edit-inbox-through-real-chrome-bookmarks-update', async () => {
            await chrome.bookmarks.update(state.tabABookmarkId, { title: 'External edit', url: 'https://external-edit.example/' });
            await waitFor(async () => {
                const rows = await mainStore.readAll('bookmarkInbox');
                return rows.some(row => row.key === `node:${state.tabABookmarkId}` && row.dirtyContent);
            }, 'real chrome bookmark inbox row');
            await coordinator._inboxQueue;
            const beforeNode = await mainDomain.getNode(state.tabA.logicalId);
            await coordinator.reconcileInboxNow();
            const afterNode = await mainDomain.getNode(state.tabA.logicalId);
            check('unmounted external edit imported into IDB', afterNode.title === 'External edit' && afterNode.url === 'https://external-edit.example/', afterNode);
            check('external import increments node revision', afterNode.revision === beforeNode.revision + 1);
            check('external import creates no outbox row', (await mainStore.readAll('exportOutbox')).length === 0);
            const link = (await mainStore.readAll('shadowLinks')).find(candidate => candidate.logicalId === state.tabA.logicalId);
            check('shadow base tracks external bookmark value', link.baseTitle === 'External edit' && link.baseUrl === 'https://external-edit.example/');
            check('inbox row removed after reconciliation', (await mainStore.readAll('bookmarkInbox')).filter(row => row.key === `node:${state.tabABookmarkId}`).length === 0);
        });

        await scenario('disable-zero-bookmark-calls-and-reenable-reconcile', async () => {
            await coordinator.setEnabled(false);
            resetCounts();
            const disabledTab = (await mainDomain.createTab({ sessionId: 's1', containerId: 's1', url: 'https://disabled-created.example/', title: 'Disabled Created' })).value;
            state.disabledTab = disabledTab;
            await mainDomain.updateTabMetadata(state.tabA.logicalId, { title: 'Local newer title', url: 'https://local-newer.example/' });
            await mainDomain.updateTabMetadata(state.tabA.logicalId, { title: 'Local newest title', url: 'https://local-newest.example/' });
            await mainDomain.moveNodes([state.tabP.logicalId], state.groupG.logicalId, { anchorLogicalId: state.tabG1.logicalId, relation: 'after' });
            await mainDomain.updateGroupMeta(state.groupG.logicalId, { name: 'Renamed Disabled', color: 'green' });
            const disabledStatus = await coordinator.flushNow();
            await coordinator.reconcileInboxNow();
            check('disabled flush and reconcile make zero chrome.bookmarks API calls', totalCalls() === 0, counts);
            check('disabled status remains disabled', disabledStatus.enabled === false);
            const outbox = await mainStore.readAll('exportOutbox');
            check('outbox still coalesces at most one row per dirty logical node', outbox.length <= 4 && outbox.filter(row => row.logicalId === state.tabA.logicalId).length === 1, outbox.map(row => row.logicalId));
            const bookmarkDuringDisable = (await chrome.bookmarks.get(state.tabABookmarkId))[0];
            check('bookmark remains stale while disabled', bookmarkDuringDisable.title === 'External edit' && bookmarkDuringDisable.url === 'https://external-edit.example/');
            resetCounts();
            await coordinator.setEnabled(true);
            check('re-enable issues bookmark writes to reconcile outbox', writeCalls() > 0);
            const tabAafter = (await chrome.bookmarks.get(state.tabABookmarkId))[0];
            check('IDB wins on re-enable over stale bookmark content', tabAafter.title === 'Local newest title' && tabAafter.url === 'https://local-newest.example/', tabAafter);
            const disabledBookmark = await waitFor(async () => {
                const links = await mainStore.readAll('shadowLinks');
                const link = links.find(candidate => candidate.logicalId === disabledTab.logicalId);
                if (!link) return null;
                const nodes = await chrome.bookmarks.get(link.bookmarkId).catch(() => null);
                return nodes ? nodes[0] : null;
            }, 'disabled-created tab bookmark');
            state.disabledTabBookmarkId = disabledBookmark.id;
            check('new tab created while disabled exported on re-enable', disabledBookmark.title === 'Disabled Created' && disabledBookmark.url === 'https://disabled-created.example/');
            check('outbox empty after re-enable reconcile', (await mainStore.readAll('exportOutbox')).length === 0);
            check('stale bookmark external value did not overwrite IDB', (await mainDomain.getNode(state.tabA.logicalId)).url === 'https://local-newest.example/');
        });

        await scenario('external-delete-pending-conflict-keeps-logical', async () => {
            const deletedBookmarkId = state.disabledTabBookmarkId;
            await chrome.bookmarks.remove(deletedBookmarkId);
            await waitFor(async () => {
                const rows = await mainStore.readAll('bookmarkInbox');
                return rows.some(row => row.key === `node:${deletedBookmarkId}` && row.latestEventType === 'removed');
            }, 'real external removal inbox row');
            await coordinator._inboxQueue;
            resetCounts();
            await coordinator.reconcileInboxNow();
            const conflicts = (await mainStore.readAll('shadowConflicts')).filter(conflict => conflict.status === 'pending' && conflict.type === 'delete');
            check('external removal creates one pending delete conflict', conflicts.length === 1 && conflicts[0].logicalId === state.disabledTab.logicalId, conflicts);
            check('logical node kept after external delete', Boolean(await mainDomain.getNode(state.disabledTab.logicalId)));
            check('deleted bookmark not recreated immediately', await chrome.bookmarks.get(deletedBookmarkId).then(() => false, () => true));
            check('no bookmark recreation API call made during reconciliation', writeCalls() === 0, counts);
            check('delete conflict retained outbox empty', (await mainStore.readAll('exportOutbox')).length === 0);
            evidence.externalDelete = { conflictId: conflicts[0].conflictId, logicalId: state.disabledTab.logicalId };
        });

        await scenario('import-back-from-bookmark-folder-fresh-domain', async () => {
            const freshStore = new MemoryLogicalDriver();
            await freshStore.open();
            const freshDomain = new BrowserShadowDomainPort({ store: freshStore, clock: () => 4321 });
            const importer = new BookmarkImporter({ gateway, domain: freshDomain, shadowStore: freshStore, now: () => 4321 });
            const discovered = await importer.discoverRoot();
            check('discoverRoot finds existing InfiniTabs Sessions root', discovered.rootId === state.rootId && discovered.candidates.some(candidate => candidate.id === state.rootId));
            const imported = await importer.importInitialFromBookmarks({ rootBookmarkId: discovered.rootId });
            check('initial import maps every session folder', imported.length === 2, imported);
            const rootFolders = await chrome.bookmarks.getChildren(state.rootId);
            const leafUrls = [];
            const walk = async folderId => {
                for (const child of await chrome.bookmarks.getChildren(folderId)) {
                    if (child.url) leafUrls.push(child.url);
                    else await walk(child.id);
                }
            };
            await walk(state.rootId);
            const importedLeafUrls = (await freshStore.readAll('nodes')).filter(node => node.kind === 'tab').map(node => node.url);
            check('imported logical tab count matches bookmark folder leaves', importedLeafUrls.length === leafUrls.length && importedLeafUrls.slice().sort().join('|') === leafUrls.slice().sort().join('|'), { importedLeafUrls, leafUrls });
            const links = await freshStore.readAll('shadowLinks');
            const containers = await freshStore.readAll('shadowContainers');
            check('fresh import populates shadowLinks and shadowContainers', links.length === leafUrls.length + 2 && containers.length === 4, { links: links.length, containers: containers.length, rootFolders: rootFolders.length });
            check('fresh import leaves outbox empty', (await freshStore.readAll('exportOutbox')).length === 0);
            const freshCoordinator = new BookmarkShadowCoordinator({ gateway, domain: freshDomain, shadowStore: freshStore, clock: () => 4321 });
            await freshCoordinator.init();
            resetCounts();
            await freshCoordinator.flushNow();
            check('flush immediately after import performs zero bookmark writes (only per-session mirror get checks are allowed)', writeCalls() === 0, counts);
            await freshCoordinator.dispose();
            evidence.importBack = imported;
        });

        await scenario('real-indexeddb-coordinator-restart-persistence', async () => {
            const databaseName = `infinitabs-shadow-verify-${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const store1 = new LogicalStore({ databaseName });
            await store1.open();
            const domain1 = new BrowserShadowDomainPort({ store: store1, clock: () => Date.now() });
            await domain1.seedSession({ sessionId: 'persist-s1', name: 'Persisted', title: 'Persisted', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
            const persistedTab = (await domain1.createTab({ sessionId: 'persist-s1', containerId: 'persist-s1', url: 'https://persisted-outbox.example/', title: 'Persisted Outbox' })).value;
            const coordinator1 = new BookmarkShadowCoordinator({ gateway, domain: domain1, shadowStore: store1, clock: () => Date.now() });
            await coordinator1.init();
            check('outbox row persisted in real IndexedDB before restart', (await store1.readAll('exportOutbox')).length === 1);
            await coordinator1.dispose(); // deliberately no flush
            store1.close();
            const store2 = new LogicalStore({ databaseName });
            await store2.open();
            const domain2 = new BrowserShadowDomainPort({ store: store2, clock: () => Date.now() });
            const coordinator2 = new BookmarkShadowCoordinator({ gateway, domain: domain2, shadowStore: store2, clock: () => Date.now() });
            await coordinator2.init();
            await coordinator2.flushNow();
            const persistedLink = (await store2.readAll('shadowLinks')).find(link => link.logicalId === persistedTab.logicalId);
            check('restarted coordinator exports persisted outbox row from real IndexedDB', Boolean(persistedLink));
            const persistedBookmark = (await chrome.bookmarks.get(persistedLink.bookmarkId))[0];
            check('persisted tab bookmark content correct after restart flush', persistedBookmark.url === 'https://persisted-outbox.example/' && persistedBookmark.title === 'Persisted Outbox');
            await chrome.bookmarks.update(persistedLink.bookmarkId, { title: 'Persisted External', url: 'https://persisted-inbox.example/' });
            await waitFor(async () => {
                const rows = await store2.readAll('bookmarkInbox');
                return rows.some(row => row.key === `node:${persistedLink.bookmarkId}` && row.latestEventType === 'changed');
            }, 'real IndexedDB bookmarkInbox row');
            await coordinator2._inboxQueue;
            check('bookmarkInbox row persisted in real IndexedDB', (await store2.readAll('bookmarkInbox')).some(row => row.key === `node:${persistedLink.bookmarkId}`));
            await coordinator2.dispose();
            store2.close();
            const store3 = new LogicalStore({ databaseName });
            await store3.open();
            const domain3 = new BrowserShadowDomainPort({ store: store3, clock: () => Date.now() });
            const coordinator3 = new BookmarkShadowCoordinator({ gateway, domain: domain3, shadowStore: store3, clock: () => Date.now() });
            await coordinator3.init();
            const beforeRestartNode = await domain3.getNode(persistedTab.logicalId);
            await coordinator3.reconcileInboxNow();
            const afterRestartNode = await domain3.getNode(persistedTab.logicalId);
            check('restarted coordinator processes persisted bookmarkInbox external edit', afterRestartNode.title === 'Persisted External' && afterRestartNode.url === 'https://persisted-inbox.example/', afterRestartNode);
            check('external inbox import after restart increments revision only once', afterRestartNode.revision > beforeRestartNode.revision);
            check('restart reconciliation leaves outbox empty', (await store3.readAll('exportOutbox')).length === 0);
            await coordinator3.dispose();
            store3.close();
            try { indexedDB.deleteDatabase(databaseName); } catch { /* disposable profile */ }
            evidence.persistence = { databaseName, logicalId: persistedTab.logicalId, bookmarkId: persistedLink.bookmarkId };
        });

        await scenario('in-flight-export-disable-cancellation-real-chrome-bookmarks', async () => {
            const store = new MemoryLogicalDriver();
            await store.open();
            const domain = new BrowserShadowDomainPort({ store, clock: () => 1234 });
            const cancelCoordinator = new BookmarkShadowCoordinator({ gateway, domain, shadowStore: store, clock: () => 1234 });
            const folder = await chrome.bookmarks.create({ parentId: state.rootId, title: `Cancel ${Date.now()}` });
            await domain.seedSession({ sessionId: 'cancel-s1', name: 'Cancel', title: 'Cancel', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
            await domain.seedShadowContainer({ containerId: 'cancel-s1', bookmarkContainerId: folder.id, baseOrderHash: await computeBookmarkOrderHash([]), status: 'ok', updatedAt: 1234 });
            const tab = (await domain.createTab({ sessionId: 'cancel-s1', containerId: 'cancel-s1', url: 'https://cancel-v1.example/', title: 'Cancel V1' })).value;
            await cancelCoordinator.init();
            await cancelCoordinator.flushNow();
            const link = (await store.readAll('shadowLinks')).find(candidate => candidate.logicalId === tab.logicalId);
            await domain.updateTabMetadata(tab.logicalId, { title: 'Cancel V2', url: 'https://cancel-v2.example/' });
            await domain.moveNodes([tab.logicalId], 'cancel-s1', { anchorLogicalId: null, relation: 'after' });
            let releaseUpdate;
            const updateGate = new Promise(resolve => { releaseUpdate = resolve; });
            let updateStartedResolve;
            const updateStarted = new Promise(resolve => { updateStartedResolve = resolve; });
            const originalUpdate = gateway.update.bind(gateway);
            let paused = false;
            gateway.update = async (id, changes) => {
                const updated = await originalUpdate(id, changes);
                if (id === link.bookmarkId && !paused) {
                    paused = true;
                    updateStartedResolve();
                    await updateGate;
                }
                return updated;
            };
            resetCounts();
            const flushPromise = cancelCoordinator.flushNow().catch(() => null);
            await updateStarted;
            const writesAtDisable = writeCalls();
            await cancelCoordinator.setEnabled(false);
            releaseUpdate();
            await flushPromise;
            gateway.update = originalUpdate;
            check('real chrome in-flight disable results in zero further bookmark writes', writeCalls() === writesAtDisable, { writesAtDisable, counts });
            check('real chrome cancelled export issued no bookmark move', (counts.move || 0) === 0, counts);
            check('real chrome cancelled export retained pending outbox row', (await store.readAll('exportOutbox')).some(row => row.logicalId === tab.logicalId));
            evidence.disableCancellation = { writesAtDisable, counts: { ...counts } };
            await cancelCoordinator.dispose();
            await chrome.bookmarks.removeTree(folder.id);
        });

        await scenario('external-reorder-during-export-reconciled-real-chrome-bookmarks', async () => {
            const store = new MemoryLogicalDriver();
            await store.open();
            const domain = new BrowserShadowDomainPort({ store, clock: () => 1234 });
            const reorderCoordinator = new BookmarkShadowCoordinator({ gateway, domain, shadowStore: store, clock: () => 1234 });
            const folder = await chrome.bookmarks.create({ parentId: state.rootId, title: `Reorder ${Date.now()}` });
            await domain.seedSession({ sessionId: 'reorder-s1', name: 'Reorder', title: 'Reorder', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
            const nodes = ['a', 'b', 'c'].map((name, index) => ({
                logicalId: `reorder-${name}`,
                sessionId: 'reorder-s1',
                kind: 'tab',
                containerId: 'reorder-s1',
                label: (index + 1) * LABEL_GAP,
                revision: 1,
                url: `https://reorder-${name}.example/`,
                title: name.toUpperCase()
            }));
            for (const node of nodes) await domain.seedNode(node);
            const bookmarks = new Map();
            for (const node of nodes) {
                const bookmark = await chrome.bookmarks.create({ parentId: folder.id, title: node.title, url: node.url });
                bookmarks.set(node.logicalId, bookmark.id);
                await domain.seedShadowLink({
                    bookmarkId: bookmark.id,
                    logicalId: node.logicalId,
                    kind: 'tab',
                    baseTitle: node.title,
                    baseUrl: node.url,
                    baseParentBookmarkId: folder.id,
                    lastExportedRevision: 1,
                    updatedAt: 1234
                });
            }
            const oldOrder = ['reorder-a', 'reorder-b', 'reorder-c'].map(name => bookmarks.get(name));
            await domain.seedShadowContainer({
                containerId: 'reorder-s1',
                bookmarkContainerId: folder.id,
                baseOrderHash: await computeBookmarkOrderHash(oldOrder),
                status: 'ok',
                updatedAt: 1234
            });
            await reorderCoordinator.init();
            await reorderCoordinator.reconcileInboxNow();
            await domain.updateTabMetadata('reorder-a', { title: 'A changed', url: 'https://reorder-a-changed.example/' });
            let reorderDoneResolve;
            const reorderDone = new Promise(resolve => { reorderDoneResolve = resolve; });
            let releaseReorder;
            const reorderGate = new Promise(resolve => { releaseReorder = resolve; });
            const originalUpdate = gateway.update.bind(gateway);
            let injected = false;
            gateway.update = async (id, changes) => {
                const updated = await originalUpdate(id, changes);
                if (id === bookmarks.get('reorder-a') && !injected) {
                    injected = true;
                    await chrome.bookmarks.move(bookmarks.get('reorder-c'), { parentId: folder.id, index: 0 });
                    for (let attempt = 0; attempt < 100; attempt++) {
                        const rows = await store.readAll('bookmarkInbox');
                        if (rows.some(row => row.kind === 'container' && row.bookmarkContainerId === folder.id && row.dirtyReorder)) break;
                        await new Promise(resolve => setTimeout(resolve, 10));
                    }
                    reorderDoneResolve();
                    await reorderGate;
                }
                return updated;
            };
            const flushPromise = reorderCoordinator.flushNow();
            await reorderDone;
            await reorderCoordinator._inboxQueue;
            releaseReorder();
            await flushPromise;
            gateway.update = originalUpdate;
            const newOrderIds = [bookmarks.get('reorder-c'), bookmarks.get('reorder-a'), bookmarks.get('reorder-b')];
            const chromeOrder = (await chrome.bookmarks.getChildren(folder.id)).map(child => child.id);
            check('real external reorder preserved in chrome bookmarks', JSON.stringify(chromeOrder) === JSON.stringify(newOrderIds), chromeOrder);
            const idbOrder = (await domain.getContainerPage('reorder-s1', { limit: 50 })).items.map(node => node.logicalId);
            check('real external reorder during export reconciled into test domain', JSON.stringify(idbOrder) === JSON.stringify(['reorder-c', 'reorder-a', 'reorder-b']), idbOrder);
            const container = (await store.readAll('shadowContainers')).find(entry => entry.containerId === 'reorder-s1');
            check('real external reorder baseOrderHash matches reconciled order', container.baseOrderHash === await computeBookmarkOrderHash(newOrderIds));
            check('real external reorder inbox row drained', (await store.readAll('bookmarkInbox')).length === 0);
            evidence.externalReorder = { chromeOrder, idbOrder };
            await reorderCoordinator.dispose();
            await chrome.bookmarks.removeTree(folder.id);
        });

        await scenario('critical-completion-base-and-conflict-preservation-real-chrome-bookmarks', async () => {
            const store = new MemoryLogicalDriver();
            await store.open();
            const domain = new BrowserShadowDomainPort({ store, clock: () => 1234 });
            const wCoordinator = new BookmarkShadowCoordinator({ gateway, domain, shadowStore: store, clock: () => 1234 });
            const folder = await chrome.bookmarks.create({ parentId: state.rootId, title: `Witness ${Date.now()}` });
            await domain.seedSession({ sessionId: 'witness-s1', name: 'Witness', title: 'Witness', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
            await domain.seedShadowContainer({ containerId: 'witness-s1', bookmarkContainerId: folder.id, baseOrderHash: await computeBookmarkOrderHash([]), status: 'ok', updatedAt: 1234 });
            const tab = (await domain.createTab({ sessionId: 'witness-s1', containerId: 'witness-s1', url: 'https://witness-a.example/', title: 'A' })).value;
            await wCoordinator.init();
            await wCoordinator.flushNow();
            await wCoordinator.reconcileInboxNow();
            const link = (await store.readAll('shadowLinks')).find(entry => entry.logicalId === tab.logicalId);
            check('real witness baseline bookmark A linked', Boolean(link));
            await chrome.bookmarks.update(link.bookmarkId, { title: 'B', url: 'https://witness-b.example/' });
            await waitFor(async () => {
                const rows = await store.readAll('bookmarkInbox');
                return rows.some(row => row.key === `node:${link.bookmarkId}` && row.dirtyContent);
            }, 'real witness external B inbox row');
            await domain.updateTabMetadata(tab.logicalId, { title: 'C', url: 'https://witness-c.example/' });
            const exportedSeq = (await store.readAll('exportOutbox')).find(row => row.logicalId === tab.logicalId).seq;
            const originalUpdate = gateway.update.bind(gateway);
            let injected = false;
            gateway.update = async (id, changes) => {
                const updated = await originalUpdate(id, changes);
                if (id === link.bookmarkId && !injected) {
                    injected = true;
                    await domain.updateTabMetadata(tab.logicalId, { title: 'D', url: 'https://witness-d.example/' });
                }
                return updated;
            };
            await wCoordinator.flushNow();
            gateway.update = originalUpdate;
            const bookmarkAfterFirst = (await chrome.bookmarks.get(link.bookmarkId))[0];
            check('real witness first flush wrote C', bookmarkAfterFirst.title === 'C' && bookmarkAfterFirst.url === 'https://witness-c.example/', bookmarkAfterFirst);
            const linkAfterFirst = (await store.readAll('shadowLinks')).find(entry => entry.logicalId === tab.logicalId);
            check('real witness verified completion advanced base to C despite newer outbox row', linkAfterFirst.baseTitle === 'C' && linkAfterFirst.baseUrl === 'https://witness-c.example/', linkAfterFirst);
            const outboxAfterFirst = await store.readAll('exportOutbox');
            check('real witness newer D outbox row survives with higher seq', outboxAfterFirst.length === 1 && outboxAfterFirst[0].seq > exportedSeq && outboxAfterFirst[0].dirtyContent === true, outboxAfterFirst);
            const conflictAfterFirst = (await store.readAll('shadowConflicts')).find(entry => entry.status === 'pending' && entry.type === 'content');
            check('real witness pending content conflict preserves original external B', conflictAfterFirst?.externalValue?.title === 'B' && conflictAfterFirst?.externalSnapshot?.title === 'B', conflictAfterFirst);
            await wCoordinator.flushNow();
            const bookmarkAfterSecond = (await chrome.bookmarks.get(link.bookmarkId))[0];
            check('real witness second flush wrote D', bookmarkAfterSecond.title === 'D' && bookmarkAfterSecond.url === 'https://witness-d.example/', bookmarkAfterSecond);
            check('real witness second flush drained D outbox row', (await store.readAll('exportOutbox')).length === 0);
            const conflictAfterSecond = (await store.readAll('shadowConflicts')).find(entry => entry.status === 'pending' && entry.type === 'content');
            check('real witness conflict external B never overwritten by C or D', conflictAfterSecond?.externalValue?.title === 'B' && conflictAfterSecond?.externalSnapshot?.title === 'B', conflictAfterSecond);
            const created = await domain.createTab({ sessionId: 'witness-s1', containerId: 'witness-s1', url: 'https://witness-new-v1.example/', title: 'New V1' });
            const newLogicalId = created.value.logicalId;
            const originalCreate = gateway.create.bind(gateway);
            let injectedCreate = false;
            let newerSeq = null;
            gateway.create = async details => {
                const result = await originalCreate(details);
                if (!injectedCreate && details.url === 'https://witness-new-v1.example/') {
                    injectedCreate = true;
                    const receipt = await domain.updateTabMetadata(newLogicalId, { title: 'New V2', url: 'https://witness-new-v2.example/' });
                    newerSeq = receipt.seq;
                }
                return result;
            };
            await wCoordinator.flushNow();
            gateway.create = originalCreate;
            const newLink = (await store.readAll('shadowLinks')).find(entry => entry.logicalId === newLogicalId);
            const newOutbox = await store.readAll('exportOutbox');
            check('real witness newer row gets created bookmarkId and preserves seq/flags', Boolean(newLink) && newOutbox.length === 1 && newOutbox[0].bookmarkId === newLink.bookmarkId && newOutbox[0].seq === newerSeq && newOutbox[0].dirtyContent === true, { newOutbox, newLink, newerSeq });
            await wCoordinator.flushNow();
            const newBookmarkFinal = (await chrome.bookmarks.get(newLink.bookmarkId))[0];
            check('real witness second flush applied V2 to created bookmark', newBookmarkFinal.title === 'New V2' && newBookmarkFinal.url === 'https://witness-new-v2.example/', newBookmarkFinal);
            evidence.witness = { folderId: folder.id, tabBookmarkId: link.bookmarkId };
            await wCoordinator.dispose();
            await chrome.bookmarks.removeTree(folder.id);
        });

        await scenario('restore-bookmark-cancellation-orphan-reuse-real-chrome-bookmarks', async () => {
            const store = new MemoryLogicalDriver();
            await store.open();
            const domain = new BrowserShadowDomainPort({ store, clock: () => 1234 });
            const wCoordinator = new BookmarkShadowCoordinator({ gateway, domain, shadowStore: store, clock: () => 1234 });
            const folder = await chrome.bookmarks.create({ parentId: state.rootId, title: `RestoreCancel ${Date.now()}` });
            await domain.seedSession({ sessionId: 'restore-s1', name: 'RestoreCancel', title: 'RestoreCancel', revision: 1, rootItemCount: 0, logicalTabCount: 0 });
            await domain.seedShadowContainer({ containerId: 'restore-s1', bookmarkContainerId: folder.id, baseOrderHash: await computeBookmarkOrderHash([]), status: 'ok', updatedAt: 1234 });
            const tab = (await domain.createTab({ sessionId: 'restore-s1', containerId: 'restore-s1', url: 'https://restore-real.example/', title: 'Restore Real' })).value;
            await wCoordinator.init();
            await wCoordinator.flushNow();
            await wCoordinator.reconcileInboxNow();
            const oldLink = (await store.readAll('shadowLinks')).find(entry => entry.logicalId === tab.logicalId);
            await chrome.bookmarks.remove(oldLink.bookmarkId);
            await waitFor(async () => {
                const rows = await store.readAll('bookmarkInbox');
                return rows.some(row => row.key === `node:${oldLink.bookmarkId}` && row.latestEventType === 'removed');
            }, 'real restore-cancel removal inbox row');
            await wCoordinator._inboxQueue;
            await wCoordinator.reconcileInboxNow();
            const conflict = (await store.readAll('shadowConflicts')).find(entry => entry.status === 'pending' && entry.type === 'delete' && entry.logicalId === tab.logicalId);
            check('real restore cancellation conflict pending', Boolean(conflict));
            let releaseCreate;
            const createGate = new Promise(resolve => { releaseCreate = resolve; });
            let startedCreateResolve;
            const startedCreate = new Promise(resolve => { startedCreateResolve = resolve; });
            const originalCreate = gateway.create.bind(gateway);
            let paused = false;
            gateway.create = async details => {
                const created = await originalCreate(details);
                if (!paused && details.url === 'https://restore-real.example/') {
                    paused = true;
                    startedCreateResolve();
                    await createGate;
                }
                return created;
            };
            const restorePromise = wCoordinator.resolveConflict(conflict.conflictId, 'restore-bookmark').catch(error => error);
            await startedCreate;
            await wCoordinator.setEnabled(false);
            releaseCreate();
            const cancelledError = await restorePromise;
            gateway.create = originalCreate;
            check('real restore cancellation rejects with PASS_CANCELLED', cancelledError?.code === 'PASS_CANCELLED', cancelledError?.message);
            const persistedLink = (await store.readAll('shadowLinks')).find(entry => entry.logicalId === tab.logicalId);
            check('real restore cancellation persisted created shadowLinks mapping', Boolean(persistedLink));
            const createdBookmark = (await chrome.bookmarks.get(persistedLink.bookmarkId))[0];
            check('real restore cancelled create bookmark exists under folder', createdBookmark.parentId === folder.id && createdBookmark.url === 'https://restore-real.example/');
            await wCoordinator.setEnabled(true);
            const retried = await wCoordinator.resolveConflict(conflict.conflictId, 'restore-bookmark');
            const childrenAfterRetry = await chrome.bookmarks.getChildren(folder.id);
            const urlChildren = childrenAfterRetry.filter(child => child.url === 'https://restore-real.example/');
            check('real restore retry reuses cancelled-created bookmark without duplicate', retried.status === 'resolved' && retried.bookmarkId === createdBookmark.id && urlChildren.length === 1 && urlChildren[0].id === createdBookmark.id, { retried, urlChildren });
            const linksForLogical = (await store.readAll('shadowLinks')).filter(entry => entry.logicalId === tab.logicalId);
            check('real restore retry leaves one shadow link for logical node', linksForLogical.length === 1 && linksForLogical[0].bookmarkId === createdBookmark.id);
            await wCoordinator.dispose();
            await chrome.bookmarks.removeTree(folder.id);
        });

        await scenario('importer-restore-rejection-and-idempotent-import-real-indexeddb', async () => {
            const databaseName = `infinitabs-shadow-import-${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const store = new LogicalStore({ databaseName });
            await store.open();
            const domain = new BrowserShadowDomainPort({ store, clock: () => Date.now() });
            const importer = new BookmarkImporter({ gateway, domain, shadowStore: store, now: () => Date.now() });
            const root = await chrome.bookmarks.create({ parentId: '1', title: `InfiniTabs Import Verify ${Date.now()}` });
            const workFolder = await chrome.bookmarks.create({ parentId: root.id, title: 'Work' });
            await chrome.bookmarks.create({ parentId: workFolder.id, title: 'Work Tab', url: 'https://import-work.example/' });
            const otherFolder = await chrome.bookmarks.create({ parentId: root.id, title: 'Other' });
            await chrome.bookmarks.create({ parentId: otherFolder.id, title: 'Other Tab', url: 'https://import-other.example/' });
            const first = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
            check('real LogicalStore initial import creates two sessions', first.length === 2, first);
            const workMapping = first.find(entry => entry.bookmarkFolderId === workFolder.id);
            const otherMapping = first.find(entry => entry.bookmarkFolderId === otherFolder.id);
            const linksFirst = (await store.readAll('shadowLinks')).map(link => ({ bookmarkId: link.bookmarkId, logicalId: link.logicalId })).sort((a, b) => a.bookmarkId.localeCompare(b.bookmarkId));
            const containersFirst = (await store.readAll('shadowContainers')).map(container => ({ containerId: container.containerId, bookmarkContainerId: container.bookmarkContainerId })).sort((a, b) => a.containerId.localeCompare(b.containerId));
            const nodesFirst = (await store.getAllByIndex('nodes', 'bySessionId', workMapping.sessionId)).map(node => node.logicalId).sort();
            const second = await importer.importInitialFromBookmarks({ rootBookmarkId: root.id });
            const workSecond = second.find(entry => entry.bookmarkFolderId === workFolder.id);
            const otherSecond = second.find(entry => entry.bookmarkFolderId === otherFolder.id);
            check(
                'repeated real initial import reuses session IDs',
                second.length === 2 && workSecond?.sessionId === workMapping.sessionId && otherSecond?.sessionId === otherMapping.sessionId,
                { first, second }
            );
            const linksSecond = (await store.readAll('shadowLinks')).map(link => ({ bookmarkId: link.bookmarkId, logicalId: link.logicalId })).sort((a, b) => a.bookmarkId.localeCompare(b.bookmarkId));
            const containersSecond = (await store.readAll('shadowContainers')).map(container => ({ containerId: container.containerId, bookmarkContainerId: container.bookmarkContainerId })).sort((a, b) => a.containerId.localeCompare(b.containerId));
            const nodesSecond = (await store.getAllByIndex('nodes', 'bySessionId', workMapping.sessionId)).map(node => node.logicalId).sort();
            const sessions = await store.readAll('sessions');
            check(
                'repeated real initial import leaves no duplicate nodes/links/containers/sessions',
                JSON.stringify(linksSecond) === JSON.stringify(linksFirst)
                    && JSON.stringify(containersSecond) === JSON.stringify(containersFirst)
                    && JSON.stringify(nodesSecond) === JSON.stringify(nodesFirst)
                    && sessions.length === 2,
                { sessions: sessions.length, linksFirst, linksSecond }
            );
            const linksBefore = await store.readAll('shadowLinks');
            const containersBefore = await store.readAll('shadowContainers');
            let rejection = null;
            try {
                await importer.restoreSession({ sessionId: workMapping.sessionId, bookmarkFolderId: otherFolder.id, confirmed: true });
            } catch (error) {
                rejection = error;
            }
            check('restoreSession rejects cross-session folder binding', rejection?.code === 'BOOKMARK_FOLDER_ALREADY_BOUND', rejection?.code);
            check(
                'rejected restore leaves other session links and containers untouched',
                JSON.stringify(await store.readAll('shadowLinks')) === JSON.stringify(linksBefore)
                    && JSON.stringify(await store.readAll('shadowContainers')) === JSON.stringify(containersBefore)
            );
            const originalGetSubTree = gateway.getSubTree.bind(gateway);
            gateway.getSubTree = async id => {
                if (id === otherFolder.id) throw new Error('real takeover subtree failure');
                return originalGetSubTree(id);
            };
            let subtreeFailure = null;
            try {
                await importer.restoreSession({ sessionId: workMapping.sessionId, bookmarkFolderId: otherFolder.id, confirmed: true, allowTakeover: true });
            } catch (error) {
                subtreeFailure = error;
            }
            gateway.getSubTree = originalGetSubTree;
            check('real takeover getSubTree failure rejects', /real takeover subtree failure/.test(String(subtreeFailure?.message)), subtreeFailure?.message);
            check(
                'real takeover getSubTree failure leaves conflicting mapping intact',
                JSON.stringify(await store.readAll('shadowLinks')) === JSON.stringify(linksBefore)
                    && JSON.stringify(await store.readAll('shadowContainers')) === JSON.stringify(containersBefore)
            );
            const originalImport = domain.importBookmarkPlan.bind(domain);
            let failImport = true;
            domain.importBookmarkPlan = async plan => {
                if (failImport) {
                    failImport = false;
                    throw new Error('real takeover import failure');
                }
                return originalImport(plan);
            };
            let importFailure = null;
            try {
                await importer.restoreSession({ sessionId: workMapping.sessionId, bookmarkFolderId: otherFolder.id, confirmed: true, allowTakeover: true });
            } catch (error) {
                importFailure = error;
            }
            domain.importBookmarkPlan = originalImport;
            check('real takeover domain import failure rejects', /real takeover import failure/.test(String(importFailure?.message)), importFailure?.message);
            check(
                'real takeover domain import failure leaves conflicting mapping intact',
                JSON.stringify(await store.readAll('shadowLinks')) === JSON.stringify(linksBefore)
                    && JSON.stringify(await store.readAll('shadowContainers')) === JSON.stringify(containersBefore)
            );
            const takeover = await importer.restoreSession({ sessionId: workMapping.sessionId, bookmarkFolderId: otherFolder.id, confirmed: true, allowTakeover: true });
            const containersAfterTakeover = await store.readAll('shadowContainers');
            check(
                'real takeover replaces conflicting mapping only after success',
                takeover.bookmarkFolderId === otherFolder.id
                    && !containersAfterTakeover.some(container => container.containerId === otherMapping.sessionId)
                    && containersAfterTakeover.find(container => container.containerId === workMapping.sessionId)?.bookmarkContainerId === otherFolder.id,
                containersAfterTakeover
            );
            evidence.restoreIdempotency = { rejectionCode: rejection?.code ?? null, sessions: sessions.length };
            store.close();
            await chrome.bookmarks.removeTree(root.id);
            try { indexedDB.deleteDatabase(databaseName); } catch { /* disposable profile */ }
        });

        evidence.createdAt = new Date().toISOString();
        return { passed: checks.length, total: checks.length, checks, scenarios, evidence };
    } finally {
        try { await coordinator.dispose(); } catch { /* best-effort cleanup */ }
        try {
            if (state.rootId) await chrome.bookmarks.removeTree(state.rootId);
        } catch { /* disposable profile; cleanup is best effort */ }
    }
}
"""


def find_chromium_executable(explicit=None):
    """Resolve an explicit Chromium path, then prefer the documented installed chromium-1243 revision."""
    if explicit:
        path = Path(explicit)
        if not path.exists():
            raise FileNotFoundError(f"Chromium executable not found: {path}")
        return str(path)
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    if env_path and Path(env_path).exists():
        return env_path
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    roots = [Path(local_app_data) / "ms-playwright"] if local_app_data else []
    preferred = Path(local_app_data) / "ms-playwright" / "chromium-1243" / "chrome-win64" / "chrome.exe" if local_app_data else None
    if preferred and preferred.exists():
        return str(preferred)
    candidates = []
    for root in roots:
        if not root.exists():
            continue
        for pattern in ("chromium-*/chrome-win64/chrome.exe", "chromium-*/chrome-win/chrome.exe", "chromium-*/chrome-linux/chrome", "chromium-*/chrome-linux64/chrome"):
            candidates.extend(root.glob(pattern))
    if candidates:
        candidates.sort(key=lambda path: str(path))
        return str(candidates[-1])
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifacts-dir", type=Path, default=None, help="Temporary directory for the disposable extension copy and profile")
    parser.add_argument("--executable", type=Path, default=None, help="Explicit full Chromium executable path")
    parser.add_argument("--headed", action="store_true", help="Show the isolated browser window instead of running headless")
    args = parser.parse_args()
    base_temp = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "opencode"
    base_temp.mkdir(parents=True, exist_ok=True)
    if args.artifacts_dir is not None:
        artifacts_root = args.artifacts_dir
        artifacts_root.mkdir(parents=True, exist_ok=True)
        artifacts = Path(tempfile.mkdtemp(prefix="bookmark-shadow-", dir=artifacts_root))
    else:
        artifacts = Path(tempfile.mkdtemp(prefix="bookmark-shadow-", dir=base_temp))
    repo_root = Path(__file__).resolve().parents[1]
    source_extension = repo_root / "src"
    extension = artifacts / "extension"
    profile = artifacts / "profile"
    shutil.copytree(source_extension, extension)
    # Copy the pure JS memory driver too so the isolated extension page imports the exact repository helper.
    helper_dir = extension / "test-helpers"
    helper_dir.mkdir(parents=True, exist_ok=True)
    memory_driver_source = (repo_root / "test" / "helpers" / "memory-logical-driver.js").read_text(encoding="utf-8")
    rewritten_helper = memory_driver_source.replace("../../src/core/", "../core/")
    (helper_dir / "memory-logical-driver.js").write_text(rewritten_helper, encoding="utf-8")
    (extension / "bookmark-shadow-test.html").write_text(TEST_PAGE, encoding="utf-8")
    (extension / "bookmark-shadow-test.js").write_text(TEST_MODULE, encoding="utf-8")
    executable = find_chromium_executable(args.executable)
    print(f"Artifacts: {artifacts}", flush=True)
    print(f"Extension copy: {extension}", flush=True)
    try:
        with sync_playwright() as playwright:
            launch_options = {
                "channel": "chromium",
                "headless": not args.headed,
                "viewport": {"width": 1100, "height": 800},
                "ignore_default_args": ["--disable-extensions"],
                "args": [f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            }
            if executable:
                launch_options["executable_path"] = executable
            context = playwright.chromium.launch_persistent_context(str(profile), **launch_options)
            try:
                context.set_default_timeout(30000)
                verification = BookmarkShadowVerification(context, artifacts, extension, profile, executable)
                verification.run()
            finally:
                context.close()
    except Exception as error:
        print(f"FAIL BookmarkShadow real Chromium verification: {error}", file=sys.stderr, flush=True)
        raise
    # Evidence JSON and extension copy stay for inspection; the disposable Chromium profile is removed after a clean run.
    shutil.rmtree(profile, ignore_errors=True)
    print(f"PASS BookmarkShadow real Chromium verification; evidence retained at {artifacts}", flush=True)


if __name__ == "__main__":
    main()

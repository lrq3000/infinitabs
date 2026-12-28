// Pure bookmark-tree import planner for the InfiniTabs core redesign.
// Builds deterministic session/group/tab plans plus shadowLinks base records from one session bookmark subtree without calling chrome.bookmarks or touching IndexedDB; the later importer/restore integration lane supplies the gateway subtree read and repository writes.

import { parseGroupTitle as defaultParseGroupTitle } from '../utils.js';
import { computeBookmarkOrderHash } from './bookmark-shadow.js';
import { discoverBookmarkRootFolders } from './bookmark-gateway.js';

// Spacing between consecutive item labels in a container, matching the LABEL_GAP exported by order-labels.js on the sibling integration branch. Kept as a local constant here because order-labels.js is not merged into this planner branch yet; integration should reuse the shared symbol. Large spacing leaves midpoint room between labels for cheap future insertions without renumbering siblings.
export const IMPORT_LABEL_GAP = 1048576;

/**
 * Validation error carrying every plan defect found by validateBookmarkImportPlan.
 */
export class BookmarkImportValidationError extends Error {
    constructor(errors) {
        super(`Invalid bookmark import plan: ${errors.join('; ')}`);
        this.name = 'BookmarkImportValidationError';
        this.code = 'INVALID_BOOKMARK_IMPORT_PLAN';
        this.errors = errors;
    }
}

function defaultCreateUuid() {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
    throw new Error('buildSessionImportPlan requires an injected createUuid function when crypto.randomUUID is unavailable');
}

function validateBookmarkNodeId(node, label) {
    if (!node || typeof node !== 'object') throw new TypeError(`${label} must be a bookmark node object`);
    if (typeof node.id !== 'string' || node.id.length === 0) throw new TypeError(`${label} requires a non-empty string bookmark id`);
}

function normalizeSessionFolderSubtreeNode(subtree) {
    if (Array.isArray(subtree)) {
        if (subtree.length !== 1) throw new RangeError('Expected exactly one bookmark session folder node');
        return subtree[0];
    }
    return subtree;
}

function normalizeGroupTitle(parser, folderTitle) {
    let parsed;
    try {
        parsed = parser(folderTitle);
    } catch (error) {
        throw new Error(`parseGroupTitle failed for bookmark folder title "${folderTitle}": ${error.message}`, { cause: error });
    }
    const name = typeof parsed?.name === 'string' ? parsed.name : folderTitle;
    const color = typeof parsed?.color === 'string' && parsed.color.length > 0 ? parsed.color : 'grey';
    return { name, color };
}

/**
 * Builds a pure import plan for one bookmark session folder subtree (or a single-element array as returned by chrome.bookmarks.getSubTree).
 * The session folder maps to a session container (`sessionPlan.sessionId`), group folders become group nodes whose logicalId is the child container ID, URL bookmarks become tab nodes with kind 'tab', and shadow links preserve bookmark IDs in `links[].bookmarkId` with base fields initialized from bookmark values. Logical IDs come exclusively from the injected createUuid factory and never reuse bookmark IDs. Labels are assigned per container in bookmark order via initialLabel(index), starting at index 0 for each container; the default assigns IMPORT_LABEL_GAP * (index + 1) so consecutive labels keep midpoint room for future ordered inserts. The returned structure is deterministic and independent of UUID lexical values; optional now sets shadow link updatedAt (default 0) and initialRevision sets imported node revisions (default 0).
 * @param {object|object[]} sessionBookmarkSubtree
 * @param {{ createUuid?: () => string, initialLabel?: (index: number) => number, parseGroupTitle?: (fullTitle: string) => { name: string, color: string }, initialRevision?: number, now?: number }} options
 * @returns {{ sessionPlan: object, groupNodes: object[], tabNodes: object[], links: object[] }}
 */
export function buildSessionImportPlan(sessionBookmarkSubtree, {
    createUuid = defaultCreateUuid,
    initialLabel = index => IMPORT_LABEL_GAP * (index + 1),
    parseGroupTitle = defaultParseGroupTitle,
    initialRevision = 0,
    now = 0
} = {}) {
    const sessionFolder = Array.isArray(sessionBookmarkSubtree) ? sessionBookmarkSubtree[0] : sessionBookmarkSubtree;
    validateBookmarkNodeId(sessionFolder, 'sessionBookmarkSubtree');
    if (Array.isArray(sessionBookmarkSubtree) && sessionBookmarkSubtree.length !== 1) throw new RangeError('sessionBookmarkSubtree array must contain exactly one session folder node');
    if (sessionFolder.url !== undefined && sessionFolder.url !== null) throw new TypeError('sessionBookmarkSubtree must be a bookmark folder, not a URL bookmark');
    if (typeof createUuid !== 'function') throw new TypeError('createUuid must be a function');
    if (typeof initialLabel !== 'function') throw new TypeError('initialLabel must be a function');
    if (typeof parseGroupTitle !== 'function') throw new TypeError('parseGroupTitle must be a function');
    if (typeof initialRevision !== 'number' || !Number.isInteger(initialRevision) || initialRevision < 0) throw new RangeError('initialRevision must be a non-negative integer');
    if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('now must be a finite number');

    const groupNodes = [];
    const tabNodes = [];
    const links = [];
    // The session container ID is allocated first so traversal allocation order is stable and documented.
    const sessionId = createUuid();
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('createUuid must return a non-empty string');
    const seenLogicalIds = new Set([sessionId]);
    const allocateLogicalId = () => {
        const logicalId = createUuid();
        if (typeof logicalId !== 'string' || logicalId.length === 0) throw new Error('createUuid must return a non-empty string');
        if (seenLogicalIds.has(logicalId)) throw new Error(`createUuid returned duplicate logicalId: ${logicalId}`);
        seenLogicalIds.add(logicalId);
        return logicalId;
    };
    const sessionPlan = {
        sessionId,
        bookmarkContainerId: sessionFolder.id,
        title: sessionFolder.title ?? '',
        name: sessionFolder.title ?? '',
        revision: 0,
        rootItemCount: 0,
        logicalTabCount: 0,
        children: []
    };

    const makeLink = (bookmarkNode, logicalId, kind, baseUrl, parentBookmarkId) => ({
        bookmarkId: bookmarkNode.id,
        logicalId,
        kind,
        baseTitle: bookmarkNode.title ?? '',
        baseUrl,
        baseParentBookmarkId: parentBookmarkId,
        lastExportedRevision: initialRevision,
        updatedAt: now
    });

    const walkChildren = (folderNode, containerId, childLogicalIds) => {
        // Iterate direct children in exact bookmark order; each container restarts initialLabel at index 0 and returns its total descendant tab count for counter fields.
        const children = Array.isArray(folderNode.children) ? folderNode.children : [];
        let logicalTabCount = 0;
        for (let index = 0; index < children.length; index++) {
            const child = children[index];
            validateBookmarkNodeId(child, `bookmark child at index ${index} of folder ${folderNode.id}`);
            const label = initialLabel(index);
            if (typeof label !== 'number' || !Number.isSafeInteger(label) || label <= 0) throw new RangeError(`initialLabel(${index}) must return a positive safe integer; got ${label}`);
            if (child.url !== undefined && child.url !== null) {
                if (typeof child.url !== 'string') throw new TypeError(`Bookmark ${child.id} url must be a string`);
                const logicalId = allocateLogicalId();
                const tabNode = {
                    logicalId,
                    sessionId,
                    kind: 'tab',
                    containerId,
                    label,
                    revision: initialRevision,
                    url: child.url,
                    title: child.title ?? ''
                };
                tabNodes.push(tabNode);
                links.push(makeLink(child, logicalId, 'tab', tabNode.url, folderNode.id));
                childLogicalIds.push(logicalId);
                logicalTabCount++;
                continue;
            }
            // Any non-URL bookmark node is a group folder. Its own logicalId doubles as the containerId for all nested children, and group metadata is parsed into clean name/color fields.
            const logicalId = allocateLogicalId();
            const folderTitle = child.title ?? '';
            const { name, color } = normalizeGroupTitle(parseGroupTitle, folderTitle);
            const groupNode = {
                logicalId,
                sessionId,
                kind: 'group',
                containerId,
                label,
                revision: initialRevision,
                name,
                color,
                childCount: 0,
                logicalTabCount: 0
            };
            groupNodes.push(groupNode);
            links.push(makeLink(child, logicalId, 'group', null, folderNode.id));
            childLogicalIds.push(logicalId);
            const nestedLogicalIds = [];
            const nestedTabCount = walkChildren(child, logicalId, nestedLogicalIds);
            groupNode.childCount = Array.isArray(child.children) ? child.children.length : 0;
            groupNode.logicalTabCount = nestedTabCount;
            logicalTabCount += nestedTabCount;
        }
        return logicalTabCount;
    };

    const rootLogicalIds = [];
    const totalTabs = walkChildren(sessionFolder, sessionId, rootLogicalIds);
    sessionPlan.children = rootLogicalIds;
    sessionPlan.rootItemCount = rootLogicalIds.length;
    sessionPlan.logicalTabCount = totalTabs;
    const plan = { sessionPlan, groupNodes, tabNodes, links };
    validateBookmarkImportPlan(plan);
    return plan;
}

function collectPlanNodeErrors(plan) {
    const errors = [];
    if (!plan || typeof plan !== 'object') return ['plan must be an object'];
    if (!plan.sessionPlan || typeof plan.sessionPlan !== 'object') errors.push('plan.sessionPlan must be an object');
    const sessionId = plan.sessionPlan?.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) errors.push('sessionPlan.sessionId must be a non-empty string');
    if (!Array.isArray(plan.groupNodes)) errors.push('groupNodes must be an array');
    if (!Array.isArray(plan.tabNodes)) errors.push('tabNodes must be an array');
    if (!Array.isArray(plan.links)) errors.push('links must be an array');
    if (errors.length > 0) return errors;
    const nodes = [...plan.groupNodes, ...plan.tabNodes];
    // Duplicate logical IDs are checked across group and tab nodes and against the session container ID, since a collision would make container identity ambiguous.
    const seenLogicalIds = new Map();
    const registerLogicalId = (logicalId, descriptor) => {
        if (typeof logicalId !== 'string' || logicalId.length === 0) {
            errors.push(`${descriptor} requires a non-empty string logicalId`);
            return;
        }
        if (seenLogicalIds.has(logicalId)) {
            errors.push(`Duplicate logicalId "${logicalId}" shared by ${seenLogicalIds.get(logicalId)} and ${descriptor}`);
            return;
        }
        seenLogicalIds.set(logicalId, descriptor);
    };
    if (typeof sessionId === 'string' && sessionId.length > 0) seenLogicalIds.set(sessionId, 'sessionPlan.sessionId');
    for (const [arrayName, nodesOfKind, expectedKind] of [['groupNodes', plan.groupNodes, 'group'], ['tabNodes', plan.tabNodes, 'tab']]) {
        nodesOfKind.forEach((node, index) => {
            const descriptor = `${arrayName}[${index}]`;
            if (!node || typeof node !== 'object') {
                errors.push(`${descriptor} must be an object`);
                return;
            }
            registerLogicalId(node.logicalId, descriptor);
            if (node.kind !== expectedKind) errors.push(`${descriptor} must have kind "${expectedKind}"`);
            if (node.sessionId !== sessionId) errors.push(`${descriptor} sessionId does not match sessionPlan.sessionId`);
        });
    }
    // Build O(1) container and cycle-check lookup maps after logical IDs are registered.
    const groupContainers = new Map();
    for (const groupNode of plan.groupNodes) {
        if (groupNode && typeof groupNode.logicalId === 'string') groupContainers.set(groupNode.logicalId, groupNode);
    }
    const validParents = new Set();
    if (typeof sessionId === 'string' && sessionId.length > 0) validParents.add(sessionId);
    for (const groupId of groupContainers.keys()) validParents.add(groupId);
    const labelsByContainer = new Map();
    for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const descriptor = `${node.kind}:${node.logicalId}`;
        if (typeof node.containerId !== 'string' || !validParents.has(node.containerId)) {
            errors.push(`Invalid parent container for ${descriptor}: ${node.containerId}`);
        }
        if (typeof node.label !== 'number' || !Number.isSafeInteger(node.label) || node.label <= 0) {
            errors.push(`Invalid label for ${descriptor}: ${node.label}`);
        }
        if (typeof node.containerId === 'string') {
            let labels = labelsByContainer.get(node.containerId);
            if (!labels) {
                labels = new Map();
                labelsByContainer.set(node.containerId, labels);
            }
            if (labels.has(node.label)) {
                errors.push(`Duplicate label ${node.label} in container ${node.containerId} shared by ${labels.get(node.label)} and ${descriptor}`);
            } else {
                labels.set(node.label, descriptor);
            }
        }
    }
    // Group cycles: follow containerId parent links for each group node. Each group is visited at most once across all walks, so total cycle detection is O(G) after O(1) map lookups.
    const state = new Map();
    const reportCycle = (groupId, cycle) => {
        errors.push(`Group cycle detected: ${cycle.join(' -> ')}`);
        void groupId;
    };
    for (const startId of groupContainers.keys()) {
        if (state.get(startId) === 2) continue;
        const trail = [];
        const positionInTrail = new Map();
        let current = startId;
        while (groupContainers.has(current)) {
            if (state.get(current) === 2) break;
            if (positionInTrail.has(current)) {
                const cycleStart = positionInTrail.get(current);
                reportCycle(current, [...trail.slice(cycleStart), current]);
                break;
            }
            positionInTrail.set(current, trail.length);
            trail.push(current);
            const node = groupContainers.get(current);
            const parent = node.containerId;
            if (typeof parent !== 'string') break;
            current = parent;
        }
        for (const id of trail) state.set(id, 2);
    }
    return errors;
}

/**
 * Validates an import plan produced by buildSessionImportPlan (or its equivalent): no duplicate logical IDs (including collision with the session container ID), valid parent containers (sessionId or group logicalId, never a tab), unique positive labels per container, matching session IDs, and no group containment cycles. Throws BookmarkImportValidationError with every finding in `.errors` when invalid; returns true when valid.
 * @param {object} plan
 * @returns {true}
 */
export function validateBookmarkImportPlan(plan) {
    const errors = collectPlanNodeErrors(plan);
    if (errors.length > 0) throw new BookmarkImportValidationError(errors);
    return true;
}

/**
 * Derives the persisted shadowLinks and shadowContainers base records for one imported session plan.
 * Session roots map through shadowContainers(sessionId -> session folder bookmark); each group node's logicalId also
 * becomes its containerId and its shadowLinks entry (bookmarkId -> logicalId) supplies the group folder bookmark ID.
 * baseOrderHash is initialized to null here; BookmarkImporter fills it from the plan order before writing.
 * @param {object} plan
 * @param {{ now?: number }} options
 * @returns {{ links: object[], containers: object[] }}
 */
export function collectSessionLinksForShadowContainers(plan, { now = 0, validated = false } = {}) {
    if (!validated) validateBookmarkImportPlan(plan);
    if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('now must be a finite number');
    const links = plan.links.map(link => ({
        bookmarkId: link.bookmarkId,
        logicalId: link.logicalId,
        kind: link.kind,
        baseTitle: link.baseTitle,
        baseUrl: link.baseUrl,
        baseParentBookmarkId: link.baseParentBookmarkId,
        lastExportedRevision: link.lastExportedRevision,
        updatedAt: link.updatedAt
    }));
    const linkByLogicalId = new Map(links.map(link => [link.logicalId, link]));
    const containers = [{
        containerId: plan.sessionPlan.sessionId,
        bookmarkContainerId: plan.sessionPlan.bookmarkContainerId,
        baseOrderHash: null,
        status: 'ok',
        updatedAt: now
    }];
    for (const groupNode of plan.groupNodes) {
        const groupLink = linkByLogicalId.get(groupNode.logicalId);
        if (!groupLink) throw new Error(`Import plan group node ${groupNode.logicalId} has no shadow link`);
        containers.push({
            containerId: groupNode.logicalId,
            bookmarkContainerId: groupLink.bookmarkId,
            baseOrderHash: null,
            status: 'ok',
            updatedAt: now
        });
    }
    return { links, containers };
}

/**
 * Bookmark recovery/restore service. Reads bookmark subtrees only through the gateway on explicit initial recovery or
 * confirmed restore paths, delegates administrative node/session writes to domain.importBookmarkPlan, and owns the
 * shadowLinks/shadowContainers base mappings and target-session outbox cleanup after import commits.
 */
export class BookmarkImporter {
    constructor({ gateway, domain, shadowStore = domain?.store, now = () => Date.now(), createUuid = null } = {}) {
        if (!gateway || typeof gateway !== 'object') throw new TypeError('BookmarkImporter requires a gateway');
        if (!domain || typeof domain !== 'object') throw new TypeError('BookmarkImporter requires a domain port');
        if (!shadowStore || typeof shadowStore.runTransaction !== 'function') {
            throw new TypeError('BookmarkImporter requires a shadowStore implementing LogicalStore methods');
        }
        this._gateway = gateway;
        this._domain = domain;
        this._shadowStore = shadowStore;
        this._now = typeof now === 'function' ? now : () => Date.now();
        this._createUuid = typeof createUuid === 'function'
            ? createUuid
            : () => {
                if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
                throw new Error('BookmarkImporter requires an injected createUuid function when crypto.randomUUID is unavailable');
            };
        // Serializes complete admin import/restore operations (including mapping replacement) on this importer so an
        // explicit restore cannot interleave with a background migration folder import.
        this._adminTail = Promise.resolve();
        // Local mapping-write counter combined with the shadow store's committed-transaction revision (when exposed)
        // so shared shadow indexes can be invalidated by any importer or direct admin mapping writer.
        this._mappingRevision = 0;
    }

    _runAdminExclusive(task) {
        const run = this._adminTail.then(task, task);
        this._adminTail = run.then(() => undefined, () => undefined);
        return run;
    }

    _markShadowMappingsChanged(writeTracker = null) {
        this._mappingRevision += 1;
        if (writeTracker) writeTracker.mappingMarks += 1;
    }

    /** Current token identifying the committed shadow mapping state observed through this importer and its store. */
    getShadowMappingRevision() {
        const storeRevision = Number.isFinite(this._shadowStore?.shadowMappingRevision)
            ? this._shadowStore.shadowMappingRevision
            : 0;
        return `${this._mappingRevision}:${storeRevision}`;
    }

    _parseShadowMappingRevision(token) {
        const [mappingPart, storePart] = String(token ?? '').split(':');
        const mappingRevision = Number(mappingPart);
        const storeRevision = Number(storePart);
        return {
            mappingRevision: Number.isFinite(mappingRevision) ? mappingRevision : this._mappingRevision,
            storeRevision: Number.isFinite(storeRevision) ? storeRevision : 0
        };
    }

    /**
     * Aligns a shared index token only when this operation's own expected counter increments account for every
     * committed mapping change since the index was loaded. If an external admin/raw writer advanced the store
     * revision in flight, the token stays at its stale baseline so the next ensureShadowIndex reloads all mappings
     * instead of trusting an incrementally updated index that never observed the external row.
     */
    _reconcileShadowIndexRevision(index, baselineRevision, writeTracker) {
        if (!index || !baselineRevision) return;
        const current = this._parseShadowMappingRevision(this.getShadowMappingRevision());
        const storeRevisionExposed = Number.isFinite(this._shadowStore?.shadowMappingRevision);
        const expectedMappingRevision = baselineRevision.mappingRevision + writeTracker.mappingMarks;
        const expectedStoreRevision = baselineRevision.storeRevision
            + (storeRevisionExposed ? writeTracker.storeTransactions : 0);
        if (current.mappingRevision === expectedMappingRevision && current.storeRevision === expectedStoreRevision) {
            index.mappingRevision = this.getShadowMappingRevision();
        }
    }

    /**
     * Reads only the direct children of a bookmark root. Session folder subtrees are read individually once per
     * imported folder by importInitialFromBookmarks/readSessionFolderSubtree, avoiding repeated whole-root scans.
     */
    async _readRootChildren(rootBookmarkId) {
        const children = await this._gateway.getChildren(rootBookmarkId);
        return Array.isArray(children) ? children : [];
    }

    /**
     * Reads one saved session folder subtree once through the gateway. Legacy migration pre-fetches each folder through
     * this method and passes the snapshot back for planning, keeping BookmarkImporter as the only bookmark reader.
     */
    async readSessionFolderSubtree(bookmarkFolderId) {
        if (typeof bookmarkFolderId !== 'string' || bookmarkFolderId.length === 0) {
            throw new TypeError('readSessionFolderSubtree requires a bookmarkFolderId');
        }
        const subtree = await this._gateway.getSubTree(bookmarkFolderId);
        if (Array.isArray(subtree)) {
            if (subtree.length !== 1) throw new RangeError('readSessionFolderSubtree expected exactly one bookmark folder node');
            return subtree[0];
        }
        return subtree;
    }

    /** Creates a reusable shadow index so batched imports read shadowContainers/shadowLinks once and update it incrementally. */
    createShadowIndex() {
        return {
            loaded: false,
            containersByBookmark: new Map(),
            containersByContainerId: new Map(),
            linksByBookmark: new Map()
        };
    }

    /**
     * Loads shadowContainers and shadowLinks into a shared index once per migration/import batch, and reloads it when
     * the mapping revision token changes (for example after an explicit restore or another admin writer commits).
     */
    async ensureShadowIndex(index = null) {
        const target = index ?? this.createShadowIndex();
        const revisionAtLoadStart = this.getShadowMappingRevision();
        if (target.loaded && target.mappingRevision === revisionAtLoadStart) return target;
        target.containersByBookmark.clear();
        target.containersByContainerId.clear();
        target.linksByBookmark.clear();
        target.loaded = false;
        const [containers, links] = await Promise.all([
            this._shadowStore.readAll('shadowContainers'),
            this._shadowStore.readAll('shadowLinks')
        ]);
        for (const container of Array.isArray(containers) ? containers : []) this._indexShadowContainer(target, container);
        for (const link of Array.isArray(links) ? links : []) this._indexShadowLink(target, link);
        // Record the token captured before reading; a concurrent mapping write during the reads leaves the index stale
        // and forces a fresh reload on the next ensureShadowIndex call.
        target.mappingRevision = revisionAtLoadStart;
        target.loaded = true;
        return target;
    }

    _indexShadowContainer(index, container) {
        if (!index || !container) return;
        if (container.containerId !== undefined && container.containerId !== null) {
            index.containersByContainerId.set(String(container.containerId), container);
        }
        if (container.bookmarkContainerId !== undefined && container.bookmarkContainerId !== null) {
            const key = String(container.bookmarkContainerId);
            const list = index.containersByBookmark.get(key) ?? [];
            const next = list.filter(row => String(row.containerId) !== String(container.containerId));
            next.push(container);
            index.containersByBookmark.set(key, next);
        }
    }

    _unindexShadowContainer(index, container) {
        if (!index || !container) return;
        const containerKey = String(container.containerId);
        if (index.containersByContainerId.get(containerKey) === container
            || String(index.containersByContainerId.get(containerKey)?.bookmarkContainerId) === String(container.bookmarkContainerId)) {
            index.containersByContainerId.delete(containerKey);
        }
        if (container.bookmarkContainerId !== undefined && container.bookmarkContainerId !== null) {
            const bookmarkKey = String(container.bookmarkContainerId);
            const list = index.containersByBookmark.get(bookmarkKey);
            if (list) {
                const next = list.filter(row => String(row.containerId) !== containerKey);
                if (next.length > 0) index.containersByBookmark.set(bookmarkKey, next);
                else index.containersByBookmark.delete(bookmarkKey);
            }
        }
    }

    _unindexShadowContainerById(index, containerId) {
        if (!index || containerId === undefined || containerId === null) return;
        const existing = index.containersByContainerId.get(String(containerId));
        if (existing) {
            this._unindexShadowContainer(index, existing);
            return;
        }
        for (const [bookmarkKey, list] of [...index.containersByBookmark.entries()]) {
            const next = list.filter(row => String(row.containerId) !== String(containerId));
            if (next.length !== list.length) {
                if (next.length > 0) index.containersByBookmark.set(bookmarkKey, next);
                else index.containersByBookmark.delete(bookmarkKey);
            }
        }
    }

    _indexShadowLink(index, link) {
        if (!index || !link || link.bookmarkId === undefined || link.bookmarkId === null) return;
        index.linksByBookmark.set(String(link.bookmarkId), link);
    }

    _unindexShadowLink(index, bookmarkId) {
        if (!index || bookmarkId === undefined || bookmarkId === null) return;
        index.linksByBookmark.delete(String(bookmarkId));
    }

    /**
     * Lists direct session subfolders under one bookmark root without reading every session subtree. Used by legacy
     * migration to enumerate all saved session folders, including ones not referenced by window/workspace storage.
     */
    async listSessionFolders({ rootBookmarkId } = {}) {
        if (typeof rootBookmarkId !== 'string' || rootBookmarkId.length === 0) {
            throw new TypeError('listSessionFolders requires a rootBookmarkId');
        }
        const children = await this._gateway.getChildren(rootBookmarkId);
        return (Array.isArray(children) ? children : [])
            .filter(child => child && child.url == null)
            .map(child => ({ id: child.id, title: child.title ?? '', parentId: child.parentId ?? rootBookmarkId }));
    }

    /**
     * Locates InfiniTabs Sessions bookmark roots under Chromium's top-level bookmark folders (including Other
     * Bookmarks, where legacy versions created the root by default), falling back to legacy LazyTabs Sessions title
     * only when no exact current title exists. Returns all candidates without merging duplicates.
     */
    async discoverRoot({ rootTitle = 'InfiniTabs Sessions', oldTitle = 'LazyTabs Sessions', rootBookmarkId = null } = {}) {
        if (rootBookmarkId !== null && rootBookmarkId !== undefined) {
            // Explicit rootBookmarkId: verify that exact folder via gateway.get without scanning top-level folders.
            let node = null;
            try {
                node = await this._gateway.get(rootBookmarkId);
            } catch {
                node = null;
            }
            if (!node || node.url != null) return { rootId: null, candidates: [] };
            return {
                rootId: node.id,
                candidates: [{ id: node.id, title: node.title, parentId: node.parentId ?? null }]
            };
        }
        return discoverBookmarkRootFolders(this._gateway, { rootTitle, oldTitle });
    }

    async _deriveContainerOrderHashes(plan) {
        const linkByLogical = new Map(plan.links.map(link => [link.logicalId, link.bookmarkId]));
        const childrenByContainer = new Map();
        for (const node of [...plan.groupNodes, ...plan.tabNodes]) {
            let list = childrenByContainer.get(node.containerId);
            if (!list) {
                list = [];
                childrenByContainer.set(node.containerId, list);
            }
            list.push(node);
        }
        const hashes = new Map();
        const containerIds = [plan.sessionPlan.sessionId, ...plan.groupNodes.map(group => group.logicalId)];
        for (const containerId of containerIds) {
            const children = childrenByContainer.get(containerId) ?? [];
            children.sort((left, right) => left.label - right.label);
            const bookmarkIds = children.map(node => linkByLogical.get(node.logicalId)).filter(Boolean);
            hashes.set(containerId, await computeBookmarkOrderHash(bookmarkIds));
        }
        return hashes;
    }

    async _putRecordsInBatches(storeName, records, batchSize = 200, writeTracker = null) {
        const touchesMapping = storeName === 'shadowLinks' || storeName === 'shadowContainers';
        for (let offset = 0; offset < records.length; offset += batchSize) {
            const slice = records.slice(offset, offset + batchSize);
            await this._shadowStore.runTransaction([storeName], 'readwrite', tx => {
                for (const record of slice) tx.put(storeName, record);
            });
            if (writeTracker && touchesMapping) writeTracker.storeTransactions += 1;
        }
    }

    async _writeSessionShadowMappings(plan, batchSize = 200, { shadowIndex = null, writeTracker = null } = {}) {
        const mapping = collectSessionLinksForShadowContainers(plan, { now: this._now(), validated: true });
        const orderHashes = await this._deriveContainerOrderHashes(plan);
        const containers = mapping.containers.map(container => ({
            ...container,
            baseOrderHash: orderHashes.get(container.containerId) ?? null
        }));
        await this._putRecordsInBatches('shadowLinks', mapping.links, batchSize, writeTracker);
        if (shadowIndex) for (const link of mapping.links) this._indexShadowLink(shadowIndex, link);
        await this._putRecordsInBatches('shadowContainers', containers, batchSize, writeTracker);
        if (shadowIndex) for (const container of containers) this._indexShadowContainer(shadowIndex, container);
        this._markShadowMappingsChanged(writeTracker);
        return { links: mapping.links, containers };
    }

    async _readNodesForSession(sessionId) {
        if (typeof this._shadowStore.getAllByIndex === 'function') {
            try {
                const rows = await this._shadowStore.getAllByIndex('nodes', 'bySessionId', sessionId);
                if (Array.isArray(rows)) return rows;
            } catch { /* fall through to readAll */ }
        }
        try {
            return (await this._shadowStore.readAll('nodes')).filter(node => node.sessionId === sessionId);
        } catch {
            return [];
        }
    }

    /**
     * Captures the target session's previous shadow mappings and outbox seqs so other sessions stay untouched.
     * For a confirmed takeover, conflictingSessionIds names the session(s) already bound to the target folder, so ALL
     * of their nested group containers and links are captured too (not just the top folder mapping) and cleaned only
     * after the domain import succeeds.
     */
    async _collectExistingSessionShadowState(sessionId, folderBookmarkId = null, conflictingSessionIds = [], shadowIndex = null) {
        const affectedSessionIds = new Set([sessionId, ...conflictingSessionIds].filter(Boolean));
        const oldSessionNodes = [];
        const seenNodeIds = new Set();
        for (const affectedSessionId of affectedSessionIds) {
            const nodes = await this._readNodesForSession(affectedSessionId);
            for (const node of nodes) {
                if (!node || seenNodeIds.has(node.logicalId)) continue;
                seenNodeIds.add(node.logicalId);
                oldSessionNodes.push(node);
            }
        }
        const oldLogicalIds = new Set(oldSessionNodes.map(node => node.logicalId));
        const oldGroupLogicalIds = new Set(oldSessionNodes.filter(node => node.kind === 'group').map(node => node.logicalId));
        const allContainers = shadowIndex
            ? [...shadowIndex.containersByContainerId.values()]
            : await this._shadowStore.readAll('shadowContainers');
        const oldContainers = allContainers.filter(container => affectedSessionIds.has(container.containerId)
            || oldGroupLogicalIds.has(container.containerId)
            || (folderBookmarkId !== null && container.bookmarkContainerId === folderBookmarkId));
        const oldContainerIds = new Set(oldContainers.map(container => container.containerId));
        const oldFolderBookmarkIds = new Set(oldContainers.map(container => container.bookmarkContainerId));
        const allLinks = shadowIndex
            ? [...shadowIndex.linksByBookmark.values()]
            : await this._shadowStore.readAll('shadowLinks');
        const oldLinks = allLinks.filter(link => oldLogicalIds.has(link.logicalId)
            || oldContainerIds.has(link.logicalId)
            || oldFolderBookmarkIds.has(link.baseParentBookmarkId));
        for (const link of oldLinks) oldLogicalIds.add(link.logicalId);
        for (const containerId of oldContainerIds) oldLogicalIds.add(containerId);
        const allOutbox = await this._shadowStore.readAll('exportOutbox');
        const outboxSeqByLogicalId = new Map();
        for (const row of allOutbox) {
            if (oldLogicalIds.has(row.logicalId) && Number.isFinite(row.seq)) outboxSeqByLogicalId.set(row.logicalId, row.seq);
        }
        return { oldLogicalIds, oldContainers, oldContainerIds, oldLinks, outboxSeqByLogicalId };
    }

    /**
     * C-INT defense: removes stale operation:'delete' outbox rows whose bookmarkId is contained in the freshly imported
     * plan's links. Called inside the domain exclusive gate after a successful import and
     * before the importer returns, so a flushNow immediately after import can never delete newly re-imported bookmarks.
     */
    async _clearStaleDeleteTombstonesForPlan(plan, { batchSize = 200 } = {}) {
        const reusedBookmarkIds = new Set();
        if (plan?.sessionPlan?.bookmarkContainerId) reusedBookmarkIds.add(plan.sessionPlan.bookmarkContainerId);
        for (const link of plan?.links ?? []) {
            if (link?.bookmarkId) reusedBookmarkIds.add(link.bookmarkId);
        }
        const cleanup = async () => {
            const outboxRows = await this._shadowStore.readAll('exportOutbox');
            const staleLogicalIds = [];
            for (const row of outboxRows) {
                if (!row || row.operation !== 'delete') continue;
                if (row.bookmarkId && reusedBookmarkIds.has(row.bookmarkId)) staleLogicalIds.push(row.logicalId);
            }
            for (let offset = 0; offset < staleLogicalIds.length; offset += batchSize) {
                const slice = staleLogicalIds.slice(offset, offset + batchSize);
                await this._shadowStore.runTransaction(['exportOutbox'], 'readwrite', tx => {
                    for (const logicalId of slice) tx.delete('exportOutbox', logicalId);
                });
            }
            return staleLogicalIds.length;
        };
        if (typeof this._domain.runExclusive === 'function') return this._domain.runExclusive(cleanup);
        return cleanup();
    }

    /** Removes stale target-session shadowLinks/shadowContainers and conditionally clears superseded old outbox rows. */
    async _replaceSessionShadowMappings(plan, previousState, { cleanupOutbox = true, batchSize = 200, shadowIndex = null, writeTracker = null } = {}) {
        const written = await this._writeSessionShadowMappings(plan, batchSize, { shadowIndex, writeTracker });
        const newLinkBookmarkIds = new Set(written.links.map(link => link.bookmarkId));
        const newContainerIds = new Set(written.containers.map(container => container.containerId));
        const staleLinkBookmarkIds = [...new Set(previousState.oldLinks.map(link => link.bookmarkId))]
            .filter(bookmarkId => !newLinkBookmarkIds.has(bookmarkId));
        const staleContainerIds = [...previousState.oldContainerIds].filter(containerId => !newContainerIds.has(containerId));
        const maxStale = Math.max(staleLinkBookmarkIds.length, staleContainerIds.length);
        for (let offset = 0; offset < maxStale; offset += batchSize) {
            const linkSlice = staleLinkBookmarkIds.slice(offset, offset + batchSize);
            const containerSlice = staleContainerIds.slice(offset, offset + batchSize);
            if (linkSlice.length === 0 && containerSlice.length === 0) continue;
            await this._shadowStore.runTransaction(['shadowLinks', 'shadowContainers'], 'readwrite', tx => {
                for (const bookmarkId of linkSlice) tx.delete('shadowLinks', bookmarkId);
                for (const containerId of containerSlice) tx.delete('shadowContainers', containerId);
            });
            if (writeTracker) writeTracker.storeTransactions += 1;
            if (shadowIndex) {
                for (const bookmarkId of linkSlice) this._unindexShadowLink(shadowIndex, bookmarkId);
                for (const containerId of containerSlice) this._unindexShadowContainerById(shadowIndex, containerId);
            }
            this._markShadowMappingsChanged(writeTracker);
        }
        if (cleanupOutbox) {
            const newLogicalIds = new Set([
                plan.sessionPlan.sessionId,
                ...plan.groupNodes.map(node => node.logicalId),
                ...plan.tabNodes.map(node => node.logicalId)
            ]);
            const candidates = [...previousState.oldLogicalIds].filter(logicalId => !newLogicalIds.has(logicalId));
            if (candidates.length > 0) {
                await this._domain.runExclusive(async () => {
                    const clearIds = [];
                    for (const logicalId of candidates) {
                        const current = await this._shadowStore.read('exportOutbox', logicalId);
                        const expectedSeq = previousState.outboxSeqByLogicalId.get(logicalId);
                        if (current && expectedSeq !== undefined && current.seq === expectedSeq) clearIds.push(logicalId);
                    }
                    for (let offset = 0; offset < clearIds.length; offset += batchSize) {
                        const slice = clearIds.slice(offset, offset + batchSize);
                        await this._shadowStore.runTransaction(['exportOutbox'], 'readwrite', tx => {
                            for (const logicalId of slice) tx.delete('exportOutbox', logicalId);
                        });
                    }
                });
            }
        }
        return written;
    }

    /** Preorder bookmark IDs in the exact order buildSessionImportPlan allocates UUIDs (session folder itself excluded). */
    collectBookmarkAllocationOrder(sessionFolder) {
        const ordered = [];
        const walk = folderNode => {
            const children = Array.isArray(folderNode.children) ? folderNode.children : [];
            for (const child of children) {
                ordered.push(child.id);
                if (child.url == null) walk(child);
            }
        };
        walk(sessionFolder);
        return ordered;
    }

    /**
     * Imports every selected session subfolder under rootBookmarkId (or all subfolders when sessionFolderIds is null).
     * Repeated calls for an already mapped bookmarkFolderId are idempotent by default: they reuse the session ID and
     * existing logical IDs mapped to each bookmark ID unless forceNewSession is true. forceNewSession over a folder
     * already bound in shadowContainers to an existing session requires explicit allowTakeover: true and replaces the
     * old session mapping/outbox rows without leaving two sessions bound to one folder.
     */
    async importInitialFromBookmarks(options = {}) {
        // Serialize complete admin imports/restores so mapping replacements never interleave with background migration.
        return this._runAdminExclusive(() => this._importInitialFromBookmarksCore(options));
    }

    async _importInitialFromBookmarksCore({
        rootBookmarkId,
        sessionFolderIds = null,
        forceNewSession = false,
        allowTakeover = false,
        sessionId = null,
        sessionFolderSubtrees = null,
        shadowIndex = null
    } = {}) {
        if (typeof rootBookmarkId !== 'string' || rootBookmarkId.length === 0) {
            throw new TypeError('importInitialFromBookmarks requires a rootBookmarkId');
        }
        if (sessionId !== null && (typeof sessionId !== 'string' || sessionId.length === 0)) {
            throw new TypeError('sessionId must be a non-empty string or null');
        }
        let selectedIds = null;
        if (sessionFolderIds !== null && sessionFolderIds !== undefined) {
            if (!Array.isArray(sessionFolderIds) && !(sessionFolderIds instanceof Set)) {
                throw new TypeError('sessionFolderIds must be an array, Set or null');
            }
            selectedIds = new Set(sessionFolderIds);
        }
        // One shared index makes shadowContainers/shadowLinks lookups O(1) across folders and across batches.
        const index = await this.ensureShadowIndex(shadowIndex ?? this.createShadowIndex());
        const indexBaselineRevision = index ? this._parseShadowMappingRevision(index.mappingRevision) : null;
        // Counts only this import operation's own mapping transactions/marks so end-of-import token alignment can
        // distinguish our incremental index updates from external writes committed while this operation was awaiting.
        const writeTracker = { mappingMarks: 0, storeTransactions: 0 };

        // Resolve the selected session folders and their subtrees exactly once. Callers that already read folder
        // subtrees (legacy migration) pass sessionFolderSubtrees to avoid a whole-root scan and duplicate reads.
        const selectedFolders = [];
        if (sessionFolderSubtrees !== null && sessionFolderSubtrees !== undefined) {
            const entries = sessionFolderSubtrees instanceof Map
                ? [...sessionFolderSubtrees.entries()]
                : Object.entries(sessionFolderSubtrees);
            for (const [rawFolderId, rawSubtree] of entries) {
                const subtreeNode = normalizeSessionFolderSubtreeNode(rawSubtree);
                if (!subtreeNode || subtreeNode.url != null) continue;
                const folderKey = String(subtreeNode.id ?? rawFolderId);
                if (selectedIds !== null && !selectedIds.has(folderKey) && !selectedIds.has(rawFolderId) && !selectedIds.has(subtreeNode.id)) continue;
                selectedFolders.push({ subtreeNode });
            }
        } else {
            const rootChildren = await this._readRootChildren(rootBookmarkId);
            for (const child of rootChildren) {
                if (!child || child.url != null) continue;
                if (selectedIds !== null && !selectedIds.has(child.id)) continue;
                let subtreeNode = child;
                if (!Array.isArray(subtreeNode.children)) {
                    subtreeNode = normalizeSessionFolderSubtreeNode(await this.readSessionFolderSubtree(child.id));
                }
                selectedFolders.push({ subtreeNode });
            }
        }

        const mappings = [];
        if (forceNewSession && selectedFolders.length > 0) {
            // Enforce explicit takeover for a folder already bound to an existing session BEFORE importing any folder so
            // a rejected call leaves both domain state and shadow mappings byte-identical (never two sessions on one folder).
            const conflicting = selectedFolders.find(({ subtreeNode }) => (index.containersByBookmark.get(String(subtreeNode.id)) ?? []).length > 0);
            if (conflicting && allowTakeover !== true) {
                const conflictingFolder = conflicting.subtreeNode;
                const owner = (index.containersByBookmark.get(String(conflictingFolder.id)) ?? [])[0];
                const error = new Error(`Bookmark folder ${conflictingFolder.id} is already bound to session ${owner.containerId}`);
                error.code = 'BOOKMARK_FOLDER_ALREADY_BOUND';
                throw error;
            }
        }
        for (const { subtreeNode } of selectedFolders) {
            const existingContainer = (index.containersByBookmark.get(String(subtreeNode.id)) ?? [])[0] ?? null;
            const reuseSession = existingContainer && !forceNewSession ? existingContainer.containerId : null;
            const previousState = existingContainer
                ? await this._collectExistingSessionShadowState(existingContainer.containerId, subtreeNode.id, [], index)
                : { oldLogicalIds: new Set(), oldContainers: [], oldContainerIds: new Set(), oldLinks: [], outboxSeqByLogicalId: new Map() };
            const resolvedSessionId = reuseSession ?? sessionId ?? this._createUuid();
            const allocationOrder = this.collectBookmarkAllocationOrder(subtreeNode);
            let allocatedSession = false;
            let allocationIndex = 0;
            const createUuid = () => {
                if (!allocatedSession) {
                    allocatedSession = true;
                    return resolvedSessionId;
                }
                const bookmarkId = allocationOrder[allocationIndex++];
                const existingLink = reuseSession && bookmarkId !== undefined && bookmarkId !== null
                    ? index.linksByBookmark.get(String(bookmarkId))
                    : null;
                if (existingLink?.logicalId) return existingLink.logicalId;
                return this._createUuid();
            };
            // buildSessionImportPlan validates the complete plan once; trusted internal callers pass validated:true through.
            const plan = buildSessionImportPlan(subtreeNode, {
                createUuid,
                now: this._now()
            });
            const result = await this._domain.importBookmarkPlan(plan, { validated: true });
            if (result && result.sessionId !== undefined && result.sessionId !== plan.sessionPlan.sessionId) {
                throw new Error(`Domain import returned unexpected sessionId ${result.sessionId}`);
            }
            // Defense in depth even when the domain implementation did not clear reused-bookmark tombstones inside its
            // own import fence: clear them before new shadow mappings/flush can observe them.
            await this._clearStaleDeleteTombstonesForPlan(plan);
            // Always clear superseded target/takeover-session outbox rows (conditionally on captured seq inside
            // domain.runExclusive): forceNewSession reassigns reused bookmarkIds to fresh logical nodes, so retaining the
            // old session's pending upsert rows could later export old nodes into bookmarks now owned by the new session.
            await this._replaceSessionShadowMappings(plan, previousState, { cleanupOutbox: true, shadowIndex: index, writeTracker });
            if (forceNewSession && existingContainer) {
                // Explicit forceNewSession takeover replaces the old folder binding record; old session nodes remain saved but detached.
                await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
                    if (existingContainer.containerId !== plan.sessionPlan.sessionId) {
                        tx.delete('shadowContainers', existingContainer.containerId);
                    }
                });
                writeTracker.storeTransactions += 1;
                if (existingContainer.containerId !== plan.sessionPlan.sessionId) {
                    this._unindexShadowContainer(index, existingContainer);
                    this._markShadowMappingsChanged(writeTracker);
                }
            }
            mappings.push({
                sessionId: plan.sessionPlan.sessionId,
                bookmarkFolderId: plan.sessionPlan.bookmarkContainerId,
                nodeCount: result?.nodeCount ?? (plan.groupNodes.length + plan.tabNodes.length)
            });
        }
        if (index) {
            // Shared index was updated incrementally for this operation's own writes. Align its token only when own
            // increments account for the committed revision; an external in-flight write leaves the token stale so
            // the next ensureShadowIndex reloads rather than hiding that writer and importing a duplicate folder.
            this._reconcileShadowIndexRevision(index, indexBaselineRevision, writeTracker);
        }
        return mappings;
    }

    /**
     * Explicit confirmed restore of one bookmark session folder. Replaces only the target sessionId's logical nodes
     * and shadow mappings, then conditionally clears exportOutbox rows for that session's previous logicalIds only.
     */
    async restoreSession(options = {}) {
        return this._runAdminExclusive(() => this._restoreSessionCore(options));
    }

    async _restoreSessionCore({ sessionId, bookmarkFolderId, confirmed = false, allowTakeover = false } = {}) {
        if (confirmed !== true) {
            const error = new Error('restoreSession requires confirmed: true before replacing a session');
            error.code = 'CONFIRMATION_REQUIRED';
            throw error;
        }
        if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('restoreSession requires a sessionId');
        if (typeof bookmarkFolderId !== 'string' || bookmarkFolderId.length === 0) throw new TypeError('restoreSession requires a bookmarkFolderId');
        const containersBefore = await this._shadowStore.readAll('shadowContainers');
        const conflictingContainers = containersBefore.filter(container => container.bookmarkContainerId === bookmarkFolderId && container.containerId !== sessionId);
        const conflictingContainer = conflictingContainers[0] ?? null;
        if (conflictingContainer && allowTakeover !== true) {
            const error = new Error(`Bookmark folder ${bookmarkFolderId} is already bound to session ${conflictingContainer.containerId}`);
            error.code = 'BOOKMARK_FOLDER_ALREADY_BOUND';
            throw error;
        }
        // Resolve every conflicting container (root or nested group) to its owning session so the takeover captures
        // ALL of that session's group containers and shadow links before domain import replaces its nodes.
        const conflictingSessionIds = new Set();
        for (const container of conflictingContainers) {
            let ownerSessionId = container.containerId;
            try {
                const containerNode = await this._shadowStore.read('nodes', container.containerId);
                if (containerNode?.sessionId) ownerSessionId = containerNode.sessionId;
            } catch { /* fall back to the container id itself */ }
            conflictingSessionIds.add(ownerSessionId);
        }
        // A confirmed takeover must NOT delete the conflicting session's container mapping before the subtree read,
        // plan validation and domain import all succeed. _collectExistingSessionShadowState captures the conflicting
        // session's containers/links in previousState, and _replaceSessionShadowMappings removes them only while
        // committing the final shadow mapping replacement after importBookmarkPlan succeeds. If getSubTree or
        // importBookmarkPlan fails, the other session's shadowContainers mapping stays intact and unchanged.
        const previousState = await this._collectExistingSessionShadowState(sessionId, bookmarkFolderId, [...conflictingSessionIds]);
        const subtree = await this._gateway.getSubTree(bookmarkFolderId);
        let uuidAllocated = false;
        const createUuid = () => {
            if (!uuidAllocated) {
                uuidAllocated = true;
                return sessionId;
            }
            return this._createUuid();
        };
        const plan = buildSessionImportPlan(subtree, {
            createUuid,
            now: this._now()
        });
        if (plan.sessionPlan.sessionId !== sessionId) {
            throw new Error('Restore plan did not reuse the requested sessionId');
        }
        // Do not wrap importBookmarkPlan in domain.runExclusive: it acquires the repository exclusive mutation lock internally.
        const result = await this._domain.importBookmarkPlan(plan, { validated: true });
        if (result && result.sessionId !== undefined && result.sessionId !== sessionId) {
            throw new Error(`Domain restore returned unexpected sessionId ${result.sessionId}`);
        }
        // Clear stale delete tombstones referencing reused bookmark IDs before returning from restore.
        await this._clearStaleDeleteTombstonesForPlan(plan);
        await this._replaceSessionShadowMappings(plan, previousState);
        return {
            sessionId,
            bookmarkFolderId: plan.sessionPlan.bookmarkContainerId,
            nodeCount: result?.nodeCount ?? (plan.groupNodes.length + plan.tabNodes.length)
        };
    }
}

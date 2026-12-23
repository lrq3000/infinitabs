// Smart Bookmark Shadow planners and the BookmarkShadowCoordinator service.
// The pure planner exports stay side-effect-free so conflict and ordering rules remain exhaustively testable without Chrome or IndexedDB.
// BookmarkShadowCoordinator composes those planners with an injected BookmarkGateway, ShadowDomainPort and shadow-table store; it never writes domain nodes/liveLinks directly.

import { formatGroupTitle, parseGroupTitle } from '../utils.js';

const OUTBOX_FLAG_KEYS = ['dirtyContent', 'dirtyPosition', 'dirtyGroupMeta'];

/** Section 10.1 bookmarkShadow settings; partial stored objects are always merged field-by-field over these defaults. */
export const DEFAULT_BOOKMARK_SHADOW_SETTINGS = Object.freeze({
    enabled: true,
    quietDelayMs: 120000,
    maxDelayMs: 600000,
    batchSize: 100,
    externalContentImport: 'unmounted-only',
    externalOrderImport: 'nonconflicting',
    externalDeletePolicy: 'confirm',
    externalLiveChangePolicy: 'never-auto-navigate',
    importManualBookmarksInManagedFolders: true
});

/** Inbox reconciliation quiet window (Section 10.3 recommends a short internally configurable delay). */
const DEFAULT_INBOX_QUIET_DELAY_MS = 2000;
const RETRY_BASE_DELAY_MS = 30000;
const RETRY_MAX_DELAY_MS = 1800000;
const SHADOW_ROOT_TITLE = 'InfiniTabs Sessions';
const LEGACY_SHADOW_ROOT_TITLE = 'LazyTabs Sessions';
const SHADOW_STATUS_META_KEY = 'bookmarkShadowStatus';
const SYNTHETIC_BOOKMARK_PREFIX = '\u0000unlinked-bookmark:';

/**
 * Merges a partial settings object field-by-field over Section 10.1 defaults so upgrading never drops defaults.
 * Only known setting keys are copied and undefined values never erase an existing setting.
 * @param {object} partial
 * @param {object} base
 * @returns {object}
 */
export function mergeBookmarkShadowSettings(partial = {}, base = DEFAULT_BOOKMARK_SHADOW_SETTINGS) {
    const merged = { ...DEFAULT_BOOKMARK_SHADOW_SETTINGS, ...(base ?? {}) };
    if (partial && typeof partial === 'object') {
        for (const key of Object.keys(DEFAULT_BOOKMARK_SHADOW_SETTINGS)) {
            if (partial[key] !== undefined) merged[key] = partial[key];
        }
    }
    return merged;
}

/**
 * Computes the SHA-256 hex digest of a bookmark child-ID sequence using Web Crypto (available in Chromium pages and Node).
 * shadowContainers.baseOrderHash uses this digest; callers re-read actual child IDs before making deletion decisions.
 * @param {string[]} childIds
 * @returns {Promise<string>}
 */
export async function computeBookmarkOrderHash(childIds) {
    if (!Array.isArray(childIds) || childIds.some(id => typeof id !== 'string')) {
        throw new TypeError('computeBookmarkOrderHash requires an array of string bookmark IDs');
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== 'function') {
        throw new Error('computeBookmarkOrderHash requires Web Crypto SHA-256 support');
    }
    const bytes = new TextEncoder().encode(JSON.stringify(childIds));
    const digest = await subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function hasOwnDefined(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined;
}

function cloneTombstone(tombstone) {
    if (tombstone === null || tombstone === undefined) return tombstone ?? null;
    return {
        title: tombstone.title ?? '',
        url: tombstone.url ?? null,
        parentBookmarkId: tombstone.parentBookmarkId ?? null
    };
}

function outboxStateFromEntry(entry) {
    // Normalize a single record into an accumulator without mutating the caller's object.
    const state = {
        logicalId: entry.logicalId,
        seq: entry.seq,
        operation: entry.operation === 'delete' ? 'delete' : 'upsert',
        nodeKind: entry.nodeKind,
        bookmarkId: entry.bookmarkId ?? null,
        dirtyContent: Boolean(entry.dirtyContent),
        dirtyPosition: Boolean(entry.dirtyPosition),
        dirtyGroupMeta: Boolean(entry.dirtyGroupMeta),
        hasAnchorLogicalId: hasOwnDefined(entry, 'anchorLogicalId'),
        anchorLogicalId: entry.anchorLogicalId,
        hasPositionRelation: hasOwnDefined(entry, 'positionRelation'),
        positionRelation: entry.positionRelation,
        tombstone: entry.operation === 'delete' ? cloneTombstone(entry.tombstone) : null,
        revision: entry.revision
    };
    return state;
}

function mergeExplicitIntent(state, entry) {
    // A newer record's explicit anchor/relation replaces the older intent; omitting the field preserves the older pending intent while unrelated flags merge.
    if (hasOwnDefined(entry, 'anchorLogicalId')) {
        state.hasAnchorLogicalId = true;
        state.anchorLogicalId = entry.anchorLogicalId;
    }
    if (hasOwnDefined(entry, 'positionRelation')) {
        state.hasPositionRelation = true;
        state.positionRelation = entry.positionRelation;
    }
}

function mergeOutboxFlag(state, entry) {
    for (const key of OUTBOX_FLAG_KEYS) state[key] = state[key] || Boolean(entry[key]);
}

function absorbBookmarkId(state, entry) {
    // Preserve the last mapped bookmarkId; an unlinked upsert/delete record with null does not erase an earlier mapping.
    if (entry.bookmarkId !== undefined && entry.bookmarkId !== null) state.bookmarkId = entry.bookmarkId;
}

function finalizeOutboxState(state) {
    const entry = {
        logicalId: state.logicalId,
        seq: state.seq,
        operation: state.operation,
        nodeKind: state.nodeKind,
        bookmarkId: state.bookmarkId,
        dirtyContent: state.dirtyContent,
        dirtyPosition: state.dirtyPosition,
        dirtyGroupMeta: state.dirtyGroupMeta
    };
    if (state.hasAnchorLogicalId) entry.anchorLogicalId = state.anchorLogicalId;
    if (state.hasPositionRelation) entry.positionRelation = state.positionRelation;
    entry.tombstone = state.tombstone ?? null;
    entry.revision = state.revision;
    return entry;
}

/**
 * Coalesces outbox records into one latest-effect record per logicalId sorted by latest seq ascending.
 * A never-mapped create (`bookmarkId === null`) followed by delete cancels entirely; an upsert with a mapped bookmark followed by delete converts to `operation: 'delete'` retaining the mapped bookmarkId, tombstone snapshot, merged dirty flags and latest explicit anchor intent. Input is never mutated.
 * @param {Array<object>} entries
 * @returns {Array<object>}
 */
export function coalesceOutboxEntries(entries) {
    if (!Array.isArray(entries)) throw new TypeError('coalesceOutboxEntries requires an array');
    const grouped = new Map();
    entries.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object') throw new TypeError('Outbox entry must be an object');
        if (typeof entry.logicalId !== 'string' || entry.logicalId.length === 0) throw new TypeError('Outbox entry requires a non-empty logicalId');
        if (typeof entry.seq !== 'number' || !Number.isFinite(entry.seq)) throw new TypeError('Outbox entry requires a finite numeric seq');
        if (entry.operation !== 'upsert' && entry.operation !== 'delete') throw new TypeError(`Outbox entry has unsupported operation: ${entry.operation}`);
        let bucket = grouped.get(entry.logicalId);
        if (!bucket) {
            bucket = [];
            grouped.set(entry.logicalId, bucket);
        }
        bucket.push({ entry, index });
    });
    const folded = [];
    for (const bucket of grouped.values()) {
        bucket.sort((left, right) => left.entry.seq - right.entry.seq || left.index - right.index);
        let state = null;
        for (const { entry } of bucket) {
            if (!state) {
                state = outboxStateFromEntry(entry);
                // A delete without a mapped bookmark has nothing to delete.
                if (state.operation === 'delete' && state.bookmarkId === null) state = null;
                continue;
            }
            if (entry.operation === 'upsert') {
                if (state.operation === 'delete') {
                    // Re-creation after a queued delete is a fresh upsert effect; the old tombstone no longer describes the item.
                    state = outboxStateFromEntry(entry);
                    continue;
                }
                state.operation = 'upsert';
                state.seq = entry.seq;
                if (entry.nodeKind !== undefined) state.nodeKind = entry.nodeKind;
                absorbBookmarkId(state, entry);
                mergeOutboxFlag(state, entry);
                mergeExplicitIntent(state, entry);
                state.tombstone = entry.tombstone ? cloneTombstone(entry.tombstone) : null;
                if (entry.revision !== undefined) state.revision = entry.revision;
                continue;
            }
            // Delete after upsert (or another delete).
            state.seq = entry.seq;
            state.operation = 'delete';
            if (entry.nodeKind !== undefined) state.nodeKind = entry.nodeKind;
            absorbBookmarkId(state, entry);
            mergeOutboxFlag(state, entry);
            mergeExplicitIntent(state, entry);
            if (entry.tombstone !== undefined && entry.tombstone !== null) state.tombstone = cloneTombstone(entry.tombstone);
            if (entry.revision !== undefined) state.revision = entry.revision;
            if (state.bookmarkId === null) {
                // Never-mapped create followed by delete: nothing was ever created in bookmarks, so no tombstone row is needed.
                state = null;
            }
        }
        if (state) folded.push(finalizeOutboxState(state));
    }
    folded.sort((left, right) => {
        if (left.seq !== right.seq) return left.seq - right.seq;
        if (left.logicalId < right.logicalId) return -1;
        if (left.logicalId > right.logicalId) return 1;
        return 0;
    });
    return folded;
}

function assertUniqueIdArray(ids, name) {
    if (!Array.isArray(ids)) throw new TypeError(`${name} must be an array`);
    const seen = new Set();
    for (const id of ids) {
        if (typeof id !== 'string' || id.length === 0) throw new TypeError(`${name} must contain non-empty string IDs`);
        if (seen.has(id)) throw new RangeError(`${name} contains duplicate id: ${id}`);
        seen.add(id);
    }
    return seen;
}

function assertSameMembership(leftIds, rightIds, leftName, rightName) {
    const leftSet = assertUniqueIdArray(leftIds, leftName);
    const rightSet = assertUniqueIdArray(rightIds, rightName);
    if (leftSet.size !== rightSet.size) throw new RangeError(`${leftName} and ${rightName} must contain the same IDs`);
    for (const id of leftSet) {
        if (!rightSet.has(id)) throw new RangeError(`${leftName} and ${rightName} must contain the same IDs; missing ${id} from ${rightName}`);
    }
}

function lowerBound(sortedValues, value) {
    // Patience-sorting lower bound: first index with sortedValues[index] >= value, O(log n).
    let low = 0;
    let high = sortedValues.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (sortedValues[middle] < value) low = middle + 1;
        else high = middle;
    }
    return low;
}

/**
 * Computes the minimal set of bookmark moves needed to turn `currentBookmarkIds` into `desiredBookmarkIds`.
 * Both arrays must contain the same IDs (creates/deletes are handled separately). The LIS of current IDs' positions in desired order is kept; all remaining IDs are returned in current order as `moveIds`. Complexity O(n log n) time and O(n) space.
 * @param {string[]} currentBookmarkIds
 * @param {string[]} desiredBookmarkIds
 * @returns {{ keepIds: Set<string>, moveIds: string[] }}
 */
export function computeMinimalOrderDiff(currentBookmarkIds, desiredBookmarkIds) {
    assertSameMembership(currentBookmarkIds, desiredBookmarkIds, 'currentBookmarkIds', 'desiredBookmarkIds');
    const desiredIndex = new Map();
    desiredBookmarkIds.forEach((id, index) => desiredIndex.set(id, index));
    const positions = currentBookmarkIds.map(id => desiredIndex.get(id));
    const tails = [];
    const tailIndices = [];
    const previous = new Array(positions.length).fill(-1);
    for (let index = 0; index < positions.length; index++) {
        const position = positions[index];
        const slot = lowerBound(tails, position);
        if (slot > 0) previous[index] = tailIndices[slot - 1];
        tails[slot] = position;
        tailIndices[slot] = index;
    }
    const keepIds = new Set();
    if (tailIndices.length > 0) {
        const lisIndices = [];
        let cursor = tailIndices[tailIndices.length - 1];
        while (cursor !== -1) {
            lisIndices.push(cursor);
            cursor = previous[cursor];
        }
        lisIndices.reverse();
        for (const index of lisIndices) keepIds.add(currentBookmarkIds[index]);
    }
    const moveIds = currentBookmarkIds.filter(id => !keepIds.has(id));
    return { keepIds, moveIds };
}

/**
 * Pure simulation and operation planner for applying an order diff with Chromium pre-removal move-index semantics.
 * Moves are generated for non-keep IDs in desired order; each move carries `id`, `index` (the pre-removal index to pass to chrome.bookmarks.move for the same parent), `beforeId` (anchor ID in the resulting order, null for append), `fromIndex` (pre-move index) and `resultIndex` (post-move index returned by Chromium). Returns `{ finalIds, moves }`; the simulated final order is verified against `desiredIds`.
 * @param {{ currentIds: string[], keepIds: Set<string>|Iterable<string>, moveIds?: string[], desiredIds: string[] }} input
 * @returns {{ finalIds: string[], moves: Array<{ id: string, index: number, beforeId: string|null, fromIndex: number, resultIndex: number }> }}
 */
export function applyOrderDiff({ currentIds, keepIds, moveIds, desiredIds } = {}) {
    assertSameMembership(currentIds, desiredIds, 'currentIds', 'desiredIds');
    if (!keepIds || typeof keepIds[Symbol.iterator] !== 'function') throw new TypeError('keepIds must be a Set or iterable of IDs');
    const keepSet = new Set(keepIds);
    const currentSet = new Set(currentIds);
    for (const id of keepSet) {
        if (!currentSet.has(id)) throw new RangeError(`keepIds contains id not present in currentIds: ${id}`);
    }
    const derivedMoveIds = moveIds === undefined ? currentIds.filter(id => !keepSet.has(id)) : [...moveIds];
    const moveSet = new Set(derivedMoveIds);
    if (moveSet.size !== derivedMoveIds.length) throw new RangeError('moveIds contains duplicate ids');
    for (const id of moveSet) {
        if (!currentSet.has(id)) throw new RangeError(`moveIds contains id not present in currentIds: ${id}`);
        if (keepSet.has(id)) throw new RangeError(`moveIds and keepIds overlap on id: ${id}`);
    }
    for (const id of currentSet) {
        if (!keepSet.has(id) && !moveSet.has(id)) throw new RangeError(`currentIds id is missing from both keepIds and moveIds: ${id}`);
    }
    // Kept items must already appear in the same relative order on both sides, otherwise a non-LIS keep set cannot be fixed by moving only non-kept IDs.
    const currentKeepOrder = currentIds.filter(id => keepSet.has(id));
    const desiredKeepOrder = desiredIds.filter(id => keepSet.has(id));
    if (currentKeepOrder.length !== desiredKeepOrder.length || currentKeepOrder.some((id, index) => id !== desiredKeepOrder[index])) {
        throw new RangeError('keepIds must preserve the same relative order in currentIds and desiredIds');
    }
    const workingFull = [...currentIds];
    const indexMap = new Map();
    workingFull.forEach((id, index) => indexMap.set(id, index));
    // Because non-keep IDs are processed in increasing desired order, an ID already placed later than the current one can only be a kept ID; precomputing the next kept ID makes anchor lookup O(1) instead of an O(k) scan per move.
    const nextKeepAfter = new Map();
    let nextKeepId = null;
    for (let index = desiredIds.length - 1; index >= 0; index--) {
        const id = desiredIds[index];
        nextKeepAfter.set(index, nextKeepId);
        if (keepSet.has(id)) nextKeepId = id;
    }
    const placedIds = new Set(keepSet);
    const moves = [];
    for (let desiredIndex = 0; desiredIndex < desiredIds.length; desiredIndex++) {
        const id = desiredIds[desiredIndex];
        if (keepSet.has(id)) continue;
        const fromIndex = indexMap.get(id);
        const anchorId = nextKeepAfter.get(desiredIndex) ?? null;
        // Remove the moving ID first and refresh the index map only from the splice point onward: O(k) worst case per move, no stale index arithmetic.
        workingFull.splice(fromIndex, 1);
        for (let index = fromIndex; index < workingFull.length; index++) indexMap.set(workingFull[index], index);
        indexMap.delete(id);
        const afterRemovalIndex = anchorId === null ? workingFull.length : indexMap.get(anchorId);
        if (afterRemovalIndex === undefined) throw new Error(`Internal order-diff error: anchor ${anchorId} is not in working order`);
        workingFull.splice(afterRemovalIndex, 0, id);
        for (let index = afterRemovalIndex; index < workingFull.length; index++) indexMap.set(workingFull[index], index);
        // Convert the post-removal insertion index into Chromium's pre-removal destination index: a forward move needs one extra slot because Chromium measures the destination before removing the source and then subtracts one.
        const preRemovalIndex = fromIndex < afterRemovalIndex ? afterRemovalIndex + 1 : afterRemovalIndex;
        moves.push({ id, index: preRemovalIndex, beforeId: anchorId, fromIndex, resultIndex: afterRemovalIndex });
        placedIds.add(id);
    }
    if (workingFull.length !== desiredIds.length || workingFull.some((id, index) => id !== desiredIds[index])) {
        throw new Error('Internal order-diff error: simulated final order does not match desired order');
    }
    return { finalIds: workingFull, moves };
}

function toIdSet(value, name) {
    if (value === undefined || value === null) return new Set();
    if (typeof value === 'string') return new Set([value]);
    if (typeof value[Symbol.iterator] !== 'function') throw new TypeError(`${name} must be a Set, array or iterable of IDs`);
    const result = new Set();
    for (const id of value) {
        if (typeof id !== 'string' || id.length === 0) throw new TypeError(`${name} must contain non-empty string IDs`);
        result.add(id);
    }
    return result;
}

function bumpCounter(workCounter, amount = 1) {
    if (workCounter && typeof workCounter === 'object') {
        if (typeof workCounter.operations !== 'number') workCounter.operations = 0;
        workCounter.operations += amount;
    }
}

/**
 * Deterministically merges current bookmark order for clean items with local IDB position intents for dirty items.
 * Clean items are bookmark items not listed in `localPositionDirtyIds` and not in `localDeletedIds`; they keep current bookmark order. Dirty items (explicit dirty IDs plus non-deleted IDB-only items missing from bookmark order) are inserted in current IDB order after the nearest preceding already-present item (clean or previously placed dirty), else before the nearest following present clean item, else appended. A temporary Map plus doubly linked list gives O(k + K) work with no repeated array indexOf/splice scans. Deleted IDs are excluded. `workCounter` (optional `{ operations: number }`) receives a deterministic count of algorithmic steps for complexity proofs.
 * @param {{ bookmarkOrderLogicalIds: string[], idbOrderLogicalIds: string[], localPositionDirtyIds?: Iterable<string>|string, localDeletedIds?: Iterable<string>|string, workCounter?: { operations: number } }} input
 * @returns {string[]}
 */
export function mergeOrderWithLocalIntents({
    bookmarkOrderLogicalIds,
    idbOrderLogicalIds,
    localPositionDirtyIds,
    localDeletedIds,
    workCounter
} = {}) {
    if (!Array.isArray(bookmarkOrderLogicalIds)) throw new TypeError('bookmarkOrderLogicalIds must be an array');
    if (!Array.isArray(idbOrderLogicalIds)) throw new TypeError('idbOrderLogicalIds must be an array');
    assertUniqueIdArray(bookmarkOrderLogicalIds, 'bookmarkOrderLogicalIds');
    assertUniqueIdArray(idbOrderLogicalIds, 'idbOrderLogicalIds');
    const deletedIds = toIdSet(localDeletedIds, 'localDeletedIds');
    const dirtyIds = toIdSet(localPositionDirtyIds, 'localPositionDirtyIds');
    const bookmarkSet = new Set(bookmarkOrderLogicalIds);
    const idbSet = new Set(idbOrderLogicalIds);
    for (const id of dirtyIds) {
        if (!idbSet.has(id) && !deletedIds.has(id)) throw new RangeError(`localPositionDirtyIds contains id missing from idbOrderLogicalIds: ${id}`);
    }
    // Non-deleted IDB items that were never in bookmark order (for example never-exported local tabs) are local insertions and therefore behave as dirty items.
    for (const id of idbOrderLogicalIds) {
        if (!bookmarkSet.has(id) && !deletedIds.has(id)) dirtyIds.add(id);
    }
    // Build the base doubly linked list from clean bookmark items only; head/tail sentinels remove all boundary conditionals from insertion.
    const head = { id: null, previous: null, next: null };
    const tail = { id: null, previous: head, next: null };
    head.next = tail;
    const nodeById = new Map();
    for (const id of bookmarkOrderLogicalIds) {
        bumpCounter(workCounter, 2);
        if (deletedIds.has(id) || dirtyIds.has(id)) continue;
        const node = { id, previous: tail.previous, next: tail };
        tail.previous.next = node;
        tail.previous = node;
        nodeById.set(id, node);
    }
    const insertAfter = (anchor, node) => {
        bumpCounter(workCounter, 1);
        node.previous = anchor;
        node.next = anchor.next;
        anchor.next.previous = node;
        anchor.next = node;
    };
    const insertBefore = (anchor, node) => {
        bumpCounter(workCounter, 1);
        node.previous = anchor.previous;
        node.next = anchor;
        anchor.previous.next = node;
        anchor.previous = node;
    };
    const append = node => {
        bumpCounter(workCounter, 1);
        node.previous = tail.previous;
        node.next = tail;
        tail.previous.next = node;
        tail.previous = node;
    };
    // For every IDB index precompute the nearest following clean bookmark item that is present in the base list; future dirty items are not present yet because dirty items are placed in IDB order as the scan proceeds.
    const nextCleanIdAfter = new Array(idbOrderLogicalIds.length).fill(null);
    let upcomingCleanId = null;
    for (let index = idbOrderLogicalIds.length - 1; index >= 0; index--) {
        bumpCounter(workCounter, 1);
        nextCleanIdAfter[index] = upcomingCleanId;
        const id = idbOrderLogicalIds[index];
        if (!deletedIds.has(id) && !dirtyIds.has(id) && nodeById.has(id)) upcomingCleanId = id;
    }
    let lastPresentNode = null;
    for (let index = 0; index < idbOrderLogicalIds.length; index++) {
        bumpCounter(workCounter, 1);
        const id = idbOrderLogicalIds[index];
        if (deletedIds.has(id)) continue;
        if (!dirtyIds.has(id)) {
            // Clean item: it is already in the base linked list; remember it as the nearest preceding present item for subsequent dirty insertions.
            const cleanNode = nodeById.get(id);
            if (cleanNode) lastPresentNode = cleanNode;
            continue;
        }
        const node = { id, previous: null, next: null };
        if (lastPresentNode) {
            insertAfter(lastPresentNode, node);
        } else if (nextCleanIdAfter[index] !== null) {
            insertBefore(nodeById.get(nextCleanIdAfter[index]), node);
        } else {
            append(node);
        }
        nodeById.set(id, node);
        lastPresentNode = node;
    }
    // Traverse the linked list once: O(number of output nodes), avoiding sparse arrays or sorting.
    const merged = [];
    for (let node = head.next; node !== tail; node = node.next) {
        bumpCounter(workCounter, 1);
        merged.push(node.id);
    }
    return merged;
}

function normalizeContentSnapshot(value, name) {
    if (!value || typeof value !== 'object') throw new TypeError(`threeWayContentDecision ${name} must be a content snapshot object`);
    let title = value.title;
    let url = value.url;
    // Accept shadowLinks base records directly as the base snapshot while still preferring plain {title, url} content objects.
    if (title === undefined && hasOwnDefined(value, 'baseTitle')) title = value.baseTitle;
    if (url === undefined && hasOwnDefined(value, 'baseUrl')) url = value.baseUrl;
    if (title === undefined) title = '';
    if (url === undefined) url = null;
    if (typeof title !== 'string') throw new TypeError(`threeWayContentDecision ${name}.title must be a string`);
    if (url !== null && typeof url !== 'string') throw new TypeError(`threeWayContentDecision ${name}.url must be a string or null`);
    return { title, url };
}

function sameContent(left, right) {
    return left.title === right.title && left.url === right.url;
}

/**
 * Classifies a three-way bookmark content comparison between shadow base, IndexedDB logical node and current bookmark.
 * Returns `'none'` (all equal), `'import-external'` (only bookmark differs from base), `'export-local'` (only IndexedDB differs), `'converged'` (IndexedDB and bookmark changed to the same values) or `'conflict'` (both changed differently). Live/unmounted attachment policy is intentionally handled separately by the caller/classifier, never inside this pure content decision.
 * @param {{ base: object, idb: object, bookmark: object }} input
 * @returns {'none'|'export-local'|'import-external'|'converged'|'conflict'}
 */
export function threeWayContentDecision({ base, idb, bookmark } = {}) {
    const baseContent = normalizeContentSnapshot(base, 'base');
    const idbContent = normalizeContentSnapshot(idb, 'idb');
    const bookmarkContent = normalizeContentSnapshot(bookmark, 'bookmark');
    const idbDiffers = !sameContent(idbContent, baseContent);
    const bookmarkDiffers = !sameContent(bookmarkContent, baseContent);
    if (!idbDiffers && !bookmarkDiffers) return 'none';
    if (!idbDiffers && bookmarkDiffers) return 'import-external';
    if (idbDiffers && !bookmarkDiffers) return 'export-local';
    return sameContent(idbContent, bookmarkContent) ? 'converged' : 'conflict';
}

function normalizeEventType(eventType) {
    if (typeof eventType !== 'string' || eventType.length === 0) throw new TypeError('eventType must be a non-empty string');
    const stripped = eventType.startsWith('on') && eventType.length > 2 ? eventType[2].toLowerCase() + eventType.slice(3) : eventType;
    switch (stripped.toLowerCase()) {
        case 'created': return 'created';
        case 'changed': return 'changed';
        case 'moved': return 'moved';
        case 'removed': return 'removed';
        case 'childrenreordered':
        case 'reordered':
        case 'reorder': return 'reordered';
        default: throw new RangeError(`Unsupported bookmark event type: ${eventType}`);
    }
}

function managedContainerSet(value) {
    if (value === undefined || value === null) return new Set();
    if (typeof value === 'string') return new Set([value]);
    if (typeof value[Symbol.iterator] !== 'function') throw new TypeError('managedContainerIds must be a Set, array or iterable of container IDs');
    return new Set(value);
}

function isIgnoreContentPolicy(policy) {
    return policy === 'ignore' || policy === 'never' || policy === 'disabled' || policy === 'manual';
}

function isIgnoreDeletePolicy(policy) {
    return policy === 'ignore' || policy === 'retain' || policy === 'never';
}

/**
 * Classifies one bookmark event into a deterministic reconciliation action tag without touching Chrome or IndexedDB.
 * Managed container facts determine whether a created/moved/reordered bookmark belongs to an InfiniTabs session/group folder; unlinked bookmarks outside managed containers are ignored. Linked content changes with live attachments always return `'defer-live-content'` (never auto-navigate); unmounted changes return `'import-external-content-if-unmounted'` under the default `'unmounted-only'` policy. Linked deletions default to `'confirm-external-delete'` through `externalDeletePolicy: 'confirm'` (optional, defaulted conservatively); only an explicit ignore/retain policy returns `'ignore-own-or-equal'`. Optional facts `oldParentId`, `isOwnEvent`/`isSelfInduced`/`isOwnExport` and `contentEqualsBase` refine decisions when supplied.
 * @param {{ eventType: string, bookmarkId?: string|null, parentId?: string|null, oldParentId?: string|null, managedContainerIds: Iterable<string>|Set<string>|string, hasShadowLink?: boolean, hasPendingLocalPosition?: boolean, externalContentPolicy?: string, externalDeletePolicy?: string, hasLiveAttachments?: boolean, isOwnEvent?: boolean, isSelfInduced?: boolean, isOwnExport?: boolean, contentEqualsBase?: boolean }} facts
 * @returns {'ignore-unmanaged'|'import-external-create'|'import-external-content-if-unmounted'|'defer-live-content'|'reconcile-move'|'reconcile-order'|'confirm-external-delete'|'ignore-own-or-equal'}
 */
export function classifyBookmarkEventForReconciliation({
    eventType,
    bookmarkId = null,
    parentId = null,
    oldParentId = null,
    managedContainerIds,
    hasShadowLink = false,
    hasPendingLocalPosition = false,
    externalContentPolicy = 'unmounted-only',
    externalDeletePolicy = 'confirm',
    hasLiveAttachments = false,
    isOwnEvent = false,
    isSelfInduced = false,
    isOwnExport = false,
    contentEqualsBase = false
} = {}) {
    const type = normalizeEventType(eventType);
    const managed = managedContainerSet(managedContainerIds);
    // Own export echoes and self-induced events are decidable ignores for every event type.
    if (isOwnEvent || isSelfInduced || isOwnExport) return 'ignore-own-or-equal';
    const parentManaged = parentId !== null && parentId !== undefined && managed.has(parentId);
    const bookmarkIdManaged = bookmarkId !== null && bookmarkId !== undefined && managed.has(bookmarkId);
    const contentPolicy = externalContentPolicy ?? 'unmounted-only';
    const deletePolicy = externalDeletePolicy ?? 'confirm';
    if (type === 'created') {
        if (!parentManaged) return 'ignore-unmanaged';
        if (hasShadowLink) return 'ignore-own-or-equal';
        return 'import-external-create';
    }
    if (type === 'changed') {
        if (!hasShadowLink) {
            return parentManaged ? 'import-external-create' : 'ignore-unmanaged';
        }
        // A linked bookmark whose current parent is outside every managed container is an external detachment/move requiring coordinator policy, not a content import.
        if (parentId !== null && parentId !== undefined && !parentManaged) return 'reconcile-move';
        if (contentEqualsBase) return 'ignore-own-or-equal';
        if (hasLiveAttachments) return 'defer-live-content';
        if (isIgnoreContentPolicy(contentPolicy)) return 'ignore-own-or-equal';
        return 'import-external-content-if-unmounted';
    }
    if (type === 'moved') {
        if (!hasShadowLink) {
            return parentManaged ? 'import-external-create' : 'ignore-unmanaged';
        }
        if (!parentManaged) return 'reconcile-move';
        // Same-parent moves are order reconciliations (including the merge path when hasPendingLocalPosition is true); cross-parent and unknown-old-parent moves need full move reconciliation.
        if (oldParentId !== null && oldParentId !== undefined && oldParentId === parentId) return 'reconcile-order';
        return 'reconcile-move';
    }
    if (type === 'reordered') {
        if (!parentManaged) return 'ignore-unmanaged';
        return 'reconcile-order';
    }
    // Removed: a shadow-linked bookmark or removal of a managed container itself follows the conservative delete policy; unlinked external removals need no state change.
    if (hasShadowLink || bookmarkIdManaged) {
        if (isIgnoreDeletePolicy(deletePolicy)) return 'ignore-own-or-equal';
        return 'confirm-external-delete';
    }
    if (parentId !== null && parentId !== undefined && !parentManaged) return 'ignore-unmanaged';
    return 'ignore-own-or-equal';
}

function makeServiceError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function cloneJson(value) {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== 'object') return value;
    return structuredClone(value);
}

function isIgnoredDeletePolicy(policy) {
    return policy === 'ignore' || policy === 'retain' || policy === 'never';
}

/**
 * Complete Smart Bookmark Shadow coordinator: manages coalesced outbox export, bookmark inbox reconciliation,
 * settings/disable lifecycle, safe deletion confirmations and shadow-table bookkeeping over the exact Part X ShadowDomainPort.
 * Serialization protocol: every public operation runs on one promise queue, and bookmark API calls never overlap IndexedDB
 * transactions. Outbox rows are only conditionally deleted after re-reading their seq inside the serial outbox-delete lock.
 */
export class BookmarkShadowCoordinator {
    constructor({
        gateway,
        domain,
        shadowStore = domain?.store,
        settings = {},
        timers = {
            setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay),
            clearTimeout: handle => globalThis.clearTimeout(handle)
        },
        clock = () => Date.now(),
        planners = {}
    } = {}) {
        if (!gateway || typeof gateway !== 'object') throw new TypeError('BookmarkShadowCoordinator requires a gateway');
        if (!domain || typeof domain !== 'object') throw new TypeError('BookmarkShadowCoordinator requires a domain port');
        if (!shadowStore || typeof shadowStore.read !== 'function' || typeof shadowStore.runTransaction !== 'function') {
            throw new TypeError('BookmarkShadowCoordinator requires a shadowStore implementing LogicalStore methods');
        }
        if (!timers || typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') {
            throw new TypeError('BookmarkShadowCoordinator timers must provide setTimeout and clearTimeout');
        }
        this._gateway = gateway;
        this._domain = domain;
        this._shadowStore = shadowStore;
        this._settings = mergeBookmarkShadowSettings(settings);
        this._enabled = Boolean(this._settings.enabled);
        this._timers = timers;
        this._clock = typeof clock === 'function' ? clock : () => Date.now();
        // Injectable planners exist purely so tests can count LIS/merge invocations while production uses the pure exports directly.
        this._planners = {
            mergeOrderWithLocalIntents,
            computeMinimalOrderDiff,
            applyOrderDiff,
            ...(planners ?? {})
        };
        this._unsubscribers = [];
        this._initialized = false;
        this._disposed = false;
        this._importInProgress = false;
        this._inboxSeq = 0;
        this._inboxQueue = Promise.resolve();
        this._operationTail = Promise.resolve();
        this._quietTimer = null;
        this._maxTimer = null;
        this._inboxTimer = null;
        this._retryTimer = null;
        this._retryAttempt = 0;
        this._lastSuccessfulExportAt = null;
        this._lastError = null;
        this._rootFolderId = null;
        this._conflictCounter = 0;
        this._statusCache = {
            pendingOutboxCount: 0,
            pendingInboxCount: 0,
            unresolvedConflictCount: 0,
            missingFolderCount: 0
        };
    }

    _newUuid() {
        if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
        this._conflictCounter++;
        return `conflict-${this._clock()}-${this._conflictCounter}`;
    }

    _runExclusive(task) {
        const run = this._operationTail.then(task, task);
        this._operationTail = run.catch(() => {});
        return run;
    }

    _clearFlushTimers() {
        if (this._quietTimer !== null) {
            this._timers.clearTimeout(this._quietTimer);
            this._quietTimer = null;
        }
        if (this._maxTimer !== null) {
            this._timers.clearTimeout(this._maxTimer);
            this._maxTimer = null;
        }
    }

    _clearInboxTimer() {
        if (this._inboxTimer !== null) {
            this._timers.clearTimeout(this._inboxTimer);
            this._inboxTimer = null;
        }
    }

    _clearRetryTimer() {
        if (this._retryTimer !== null) {
            this._timers.clearTimeout(this._retryTimer);
            this._retryTimer = null;
        }
    }

    _clearAllTimers() {
        this._clearFlushTimers();
        this._clearInboxTimer();
        this._clearRetryTimer();
    }

    _resetBackoff() {
        this._retryAttempt = 0;
        this._clearRetryTimer();
    }

    _scheduleRetry() {
        if (!this._enabled || this._disposed) return;
        this._clearRetryTimer();
        const delay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * (2 ** this._retryAttempt));
        this._retryAttempt = Math.min(this._retryAttempt + 1, 10);
        this._retryTimer = this._timers.setTimeout(() => {
            this._retryTimer = null;
            this.flushNow().catch(() => { /* flushNow records its own lastError */ });
        }, delay);
    }

    _scheduleInboxReconcile() {
        if (!this._enabled || this._disposed || this._importInProgress) return;
        this._clearInboxTimer();
        this._inboxTimer = this._timers.setTimeout(() => {
            this._inboxTimer = null;
            this.flushNow().catch(() => { /* flushNow records its own lastError */ });
        }, DEFAULT_INBOX_QUIET_DELAY_MS);
    }

    async _loadStoredStatus() {
        let meta = null;
        let rootMeta = null;
        try {
            meta = await this._shadowStore.read('meta', SHADOW_STATUS_META_KEY);
        } catch { /* meta store is optional for injected test doubles */ }
        try {
            rootMeta = await this._shadowStore.read('meta', 'rootBookmarkFolderId');
        } catch { /* optional */ }
        if (meta?.value && typeof meta.value === 'object') {
            this._lastSuccessfulExportAt = meta.value.lastSuccessfulExportAt ?? null;
            this._lastError = meta.value.lastError ?? null;
        }
        if (rootMeta?.value && typeof rootMeta.value === 'string') this._rootFolderId = rootMeta.value;
    }

    async _persistStatusMeta() {
        try {
            await this._shadowStore.runTransaction(['meta'], 'readwrite', tx => {
                tx.put('meta', {
                    key: SHADOW_STATUS_META_KEY,
                    value: {
                        lastSuccessfulExportAt: this._lastSuccessfulExportAt,
                        lastError: this._lastError
                    }
                });
            });
        } catch { /* status persistence is diagnostic only; never fail a flush for it */ }
    }

    async _refreshStatusCache() {
        const [outbox, inbox, conflicts, containers] = await Promise.all([
            this._shadowStore.readAll('exportOutbox'),
            this._shadowStore.readAll('bookmarkInbox'),
            this._shadowStore.readAll('shadowConflicts'),
            this._shadowStore.readAll('shadowContainers')
        ]);
        this._statusCache = {
            pendingOutboxCount: outbox.length,
            pendingInboxCount: inbox.length,
            unresolvedConflictCount: conflicts.filter(conflict => conflict.status === 'pending').length,
            missingFolderCount: containers.filter(container => container.status === 'missing-folder').length
        };
        return this._statusCache;
    }

    _statusObjectFromCache() {
        return {
            enabled: this._enabled,
            pendingOutboxCount: this._statusCache.pendingOutboxCount,
            pendingInboxCount: this._statusCache.pendingInboxCount,
            unresolvedConflictCount: this._statusCache.unresolvedConflictCount,
            lastSuccessfulExportAt: this._lastSuccessfulExportAt,
            lastError: this._lastError,
            missingFolderCount: this._statusCache.missingFolderCount
        };
    }

    async _computeStatusObject() {
        await this._refreshStatusCache();
        return this._statusObjectFromCache();
    }

    /**
     * Returns a synchronous status snapshot from the last refreshed shadow-table counters; awaiting it also
     * refreshes counts from the shadow tables so both `coordinator.getStatus().field` and `await coordinator.getStatus()` work.
     */
    getStatus() {
        const status = this._statusObjectFromCache();
        Object.defineProperty(status, 'then', {
            enumerable: false,
            configurable: true,
            value: (resolve, reject) => this._computeStatusObject().then(resolve, reject)
        });
        return status;
    }

    _subscribeAll() {
        const handlers = [
            ['onCreated', (bookmarkId, bookmark) => this._handleBookmarkEvent('created', bookmarkId, { bookmark })],
            ['onChanged', (bookmarkId, changeInfo) => this._handleBookmarkEvent('changed', bookmarkId, { changeInfo })],
            ['onMoved', (bookmarkId, moveInfo) => this._handleBookmarkEvent('moved', bookmarkId, { moveInfo })],
            ['onRemoved', (bookmarkId, removeInfo) => this._handleBookmarkEvent('removed', bookmarkId, { removeInfo })],
            ['onChildrenReordered', (parentId, reorderInfo) => this._handleBookmarkEvent('reordered', parentId, { reorderInfo })],
            ['onImportBegan', () => { this._importInProgress = true; this._clearInboxTimer(); }],
            ['onImportEnded', () => { this._importInProgress = false; this._scheduleInboxReconcile(); }]
        ];
        for (const [eventName, listener] of handlers) {
            const subscribe = this._gateway[eventName];
            if (typeof subscribe !== 'function') continue;
            try {
                const unsubscribe = subscribe.call(this._gateway, listener);
                if (typeof unsubscribe === 'function') this._unsubscribers.push(unsubscribe);
            } catch {
                // Some embedded/test bookmark shims omit optional events such as onImportBegan; core export/export events still subscribe independently.
            }
        }
    }

    _handleBookmarkEvent(type, primaryId, payload) {
        if (!this._enabled || this._disposed) return;
        const now = this._clock();
        const rows = [];
        const nextSeq = () => {
            this._inboxSeq += 1;
            return this._inboxSeq;
        };
        if (type === 'reordered') {
            rows.push({
                key: `container:${primaryId}`,
                kind: 'container',
                bookmarkContainerId: primaryId,
                dirtyReorder: true,
                lastChildIds: Array.isArray(payload?.reorderInfo?.childIds) ? [...payload.reorderInfo.childIds] : undefined,
                lastSeq: nextSeq(),
                receivedAt: now
            });
        } else if (type === 'moved') {
            const moveInfo = payload?.moveInfo ?? null;
            rows.push({
                key: `node:${primaryId}`,
                kind: 'node',
                bookmarkId: primaryId,
                latestEventType: 'moved',
                latestPayload: { moveInfo: cloneJson(moveInfo) ?? null },
                dirtyContent: false,
                dirtyParent: true,
                dirtyRemove: false,
                lastSeq: nextSeq(),
                receivedAt: now
            });
            if (moveInfo?.parentId) {
                rows.push({
                    key: `container:${moveInfo.parentId}`,
                    kind: 'container',
                    bookmarkContainerId: moveInfo.parentId,
                    dirtyReorder: true,
                    lastSeq: nextSeq(),
                    receivedAt: now
                });
            }
            if (moveInfo?.oldParentId && moveInfo.oldParentId !== moveInfo.parentId) {
                rows.push({
                    key: `container:${moveInfo.oldParentId}`,
                    kind: 'container',
                    bookmarkContainerId: moveInfo.oldParentId,
                    dirtyReorder: true,
                    lastSeq: nextSeq(),
                    receivedAt: now
                });
            }
        } else if (type === 'removed') {
            rows.push({
                key: `node:${primaryId}`,
                kind: 'node',
                bookmarkId: primaryId,
                latestEventType: 'removed',
                latestPayload: { removeInfo: cloneJson(payload?.removeInfo) ?? null },
                dirtyContent: false,
                dirtyParent: true,
                dirtyRemove: true,
                lastSeq: nextSeq(),
                receivedAt: now
            });
        } else if (type === 'created') {
            rows.push({
                key: `node:${primaryId}`,
                kind: 'node',
                bookmarkId: primaryId,
                latestEventType: 'created',
                latestPayload: { bookmark: cloneJson(payload?.bookmark) ?? null },
                dirtyContent: false,
                dirtyParent: true,
                dirtyRemove: false,
                lastSeq: nextSeq(),
                receivedAt: now
            });
        } else if (type === 'changed') {
            rows.push({
                key: `node:${primaryId}`,
                kind: 'node',
                bookmarkId: primaryId,
                latestEventType: 'changed',
                latestPayload: { changeInfo: cloneJson(payload?.changeInfo) ?? null },
                dirtyContent: true,
                dirtyParent: false,
                dirtyRemove: false,
                lastSeq: nextSeq(),
                receivedAt: now
            });
        } else {
            return;
        }
        this._inboxQueue = this._inboxQueue.then(() => this._persistInboxEntries(rows)).catch(error => {
            this._lastError = error instanceof Error ? error.message : String(error);
        });
        this._scheduleInboxReconcile();
    }

    async _persistInboxEntries(rows) {
        for (const incoming of rows) {
            if (this._disposed) return;
            const existing = await this._shadowStore.read('bookmarkInbox', incoming.key);
            let merged;
            if (!existing) {
                merged = { ...incoming };
                if (merged.lastChildIds === undefined) delete merged.lastChildIds;
            } else if (incoming.kind === 'container') {
                merged = {
                    ...existing,
                    kind: 'container',
                    bookmarkContainerId: incoming.bookmarkContainerId,
                    dirtyReorder: true,
                    lastSeq: incoming.lastSeq,
                    receivedAt: incoming.receivedAt
                };
                if (incoming.lastChildIds !== undefined) merged.lastChildIds = incoming.lastChildIds;
                else if (existing.lastChildIds === undefined) delete merged.lastChildIds;
            } else {
                merged = {
                    ...existing,
                    kind: 'node',
                    bookmarkId: incoming.bookmarkId,
                    latestEventType: incoming.latestEventType,
                    latestPayload: incoming.latestPayload,
                    dirtyContent: Boolean(existing.dirtyContent) || Boolean(incoming.dirtyContent),
                    dirtyParent: Boolean(existing.dirtyParent) || Boolean(incoming.dirtyParent),
                    dirtyRemove: Boolean(existing.dirtyRemove) || Boolean(incoming.dirtyRemove),
                    lastSeq: incoming.lastSeq,
                    receivedAt: incoming.receivedAt
                };
            }
            await this._shadowStore.runTransaction(['bookmarkInbox'], 'readwrite', tx => {
                tx.put('bookmarkInbox', merged);
            });
        }
    }

    async init() {
        if (this._initialized) return;
        if (this._disposed) throw makeServiceError('BookmarkShadowCoordinator has been disposed', 'DISPOSED');
        this._enabled = Boolean(this._settings.enabled);
        await this._loadStoredStatus();
        try {
            const inboxRows = await this._shadowStore.readAll('bookmarkInbox');
            let maxSeq = 0;
            for (const row of inboxRows) {
                if (Number.isFinite(row.lastSeq) && row.lastSeq > maxSeq) maxSeq = row.lastSeq;
            }
            this._inboxSeq = maxSeq;
        } catch { /* empty inbox */ }
        this._subscribeAll();
        this._initialized = true;
        await this._refreshStatusCache();
        if (this._enabled && (this._statusCache.pendingOutboxCount > 0 || this._statusCache.pendingInboxCount > 0)) {
            this.scheduleFlush();
        }
    }

    setSettings(partial = {}) {
        const wasEnabled = this._enabled;
        this._settings = mergeBookmarkShadowSettings(partial, this._settings);
        this._enabled = Boolean(this._settings.enabled);
        if (!this._enabled) {
            this._clearAllTimers();
        } else if (!wasEnabled) {
            this.scheduleFlush();
        }
    }

    getSettings() {
        return { ...this._settings };
    }

    async setEnabled(enabled) {
        const next = Boolean(enabled);
        this._settings.enabled = next;
        if (next === this._enabled) {
            if (!next) this._clearAllTimers();
            return;
        }
        this._enabled = next;
        if (!next) {
            this._clearAllTimers();
            return;
        }
        await this._runExclusive(async () => {
            await this._flushCore({ reconcileInbox: true });
        });
    }

    scheduleFlush() {
        if (!this._enabled || this._disposed) return;
        // Every new dirty event restarts the quiet debounce, while the max-delay ceiling from the first event stays armed.
        if (this._quietTimer !== null) {
            this._timers.clearTimeout(this._quietTimer);
            this._quietTimer = null;
        }
        const quietDelayMs = Number.isFinite(this._settings.quietDelayMs) ? Math.max(0, this._settings.quietDelayMs) : 120000;
        const maxDelayMs = Number.isFinite(this._settings.maxDelayMs) ? Math.max(0, this._settings.maxDelayMs) : 600000;
        this._quietTimer = this._timers.setTimeout(() => {
            this._quietTimer = null;
            this.flushNow().catch(() => { /* flushNow records its own lastError */ });
        }, quietDelayMs);
        if (this._maxTimer === null) {
            this._maxTimer = this._timers.setTimeout(() => {
                this._maxTimer = null;
                this.flushNow().catch(() => { /* flushNow records its own lastError */ });
            }, maxDelayMs);
        }
    }

    async flushNow() {
        return this._runExclusive(() => this._flushCore({ reconcileInbox: true }));
    }

    async reconcileInboxNow() {
        return this._runExclusive(async () => {
            if (!this._enabled || this._disposed) {
                await this._refreshStatusCache();
                return;
            }
            try {
                await this._reconcileInboxCore();
                await this._refreshStatusCache();
            } catch (error) {
                this._lastError = error instanceof Error ? error.message : String(error);
                this._scheduleRetry();
                await this._refreshStatusCache();
            }
        });
    }

    async _flushCore({ reconcileInbox = true } = {}) {
        if (!this._enabled || this._disposed) {
            return this._computeStatusObject();
        }
        this._clearFlushTimers();
        this._clearInboxTimer();
        try {
            await this._exportOutboxCore();
            if (reconcileInbox && !this._importInProgress) await this._reconcileInboxCore();
            this._lastSuccessfulExportAt = this._clock();
            this._lastError = null;
            this._resetBackoff();
            await this._persistStatusMeta();
        } catch (error) {
            this._lastError = error instanceof Error ? error.message : String(error);
            this._scheduleRetry();
            await this._persistStatusMeta();
        }
        await this._refreshStatusCache();
        return this._statusObjectFromCache();
    }

    _yieldToEventLoop() {
        return new Promise(resolve => {
            this._timers.setTimeout(resolve, 0);
        });
    }

    async _afterWrite(ctx) {
        ctx.writeCalls = (ctx.writeCalls ?? 0) + 1;
        const batchSize = ctx.batchSize && ctx.batchSize > 0 ? ctx.batchSize : 100;
        if (ctx.writeCalls >= batchSize) {
            if (ctx.completions && ctx.completions.length > 0) {
                await this._commitCompletions(ctx.completions.splice(0));
            }
            ctx.writeCalls = 0;
            await this._yieldToEventLoop();
        }
    }

    _makeContext() {
        return {
            writeCalls: 0,
            batchSize: Number.isFinite(this._settings.batchSize) && this._settings.batchSize > 0 ? Math.floor(this._settings.batchSize) : 100,
            completions: [],
            containerFolderCache: new Map(),
            missingContainers: new Set(),
            touched: new Set(),
            skipBaseHash: new Set(),
            rootFolderId: null
        };
    }

    _formatSessionTitle(session) {
        const rawName = typeof session?.name === 'string' && session.name.length > 0
            ? session.name
            : (typeof session?.title === 'string' && session.title.length > 0 ? session.title : (session?.sessionId ?? 'Session'));
        const windowId = session?.windowId ?? null;
        if (windowId) {
            const cleanName = String(rawName).replace(/ \[windowId:\d+\]$/, '');
            return `${cleanName} [windowId:${windowId}]`;
        }
        return String(rawName);
    }

    async _getRootFolder(ctx) {
        if (ctx.rootFolderId) return ctx.rootFolderId;
        if (this._rootFolderId) {
            try {
                const existing = await this._gateway.get(this._rootFolderId);
                if (existing && existing.url === undefined) {
                    ctx.rootFolderId = this._rootFolderId;
                    return ctx.rootFolderId;
                }
            } catch { /* stale cached root; rediscover below */ }
            this._rootFolderId = null;
        }
        const barChildren = await this._gateway.getChildren('1');
        let found = barChildren.find(child => child.url === undefined && child.title === SHADOW_ROOT_TITLE)
            ?? barChildren.find(child => child.url === undefined && child.title === LEGACY_SHADOW_ROOT_TITLE);
        if (!found) {
            found = await this._gateway.create({ parentId: '1', title: SHADOW_ROOT_TITLE });
            await this._afterWrite(ctx);
        }
        this._rootFolderId = found.id;
        ctx.rootFolderId = found.id;
        try {
            await this._shadowStore.runTransaction(['meta'], 'readwrite', tx => {
                tx.put('meta', { key: 'rootBookmarkFolderId', value: found.id });
            });
        } catch { /* meta is diagnostic for injected stores */ }
        return found.id;
    }

    async _ensureContainerFolder(containerId, ctx) {
        if (ctx.containerFolderCache.has(containerId)) return ctx.containerFolderCache.get(containerId);
        if (ctx.missingContainers.has(containerId)) return null;
        const existing = await this._shadowStore.read('shadowContainers', containerId);
        if (existing) {
            if (existing.status === 'missing-folder') {
                ctx.missingContainers.add(containerId);
                return null;
            }
            ctx.containerFolderCache.set(containerId, existing.bookmarkContainerId);
            return existing.bookmarkContainerId;
        }
        const groupNode = await this._domain.getNode(containerId);
        if (groupNode && groupNode.kind === 'group') {
            const existingLink = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', containerId);
            if (existingLink) {
                const children = await this._gateway.getChildren(existingLink.bookmarkId);
                const containerRecord = {
                    containerId,
                    bookmarkContainerId: existingLink.bookmarkId,
                    baseOrderHash: await computeBookmarkOrderHash(children.map(child => child.id)),
                    status: 'ok',
                    updatedAt: this._clock()
                };
                await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
                    tx.put('shadowContainers', containerRecord);
                });
                ctx.containerFolderCache.set(containerId, existingLink.bookmarkId);
                ctx.touched.add(containerId);
                return existingLink.bookmarkId;
            }
            const parentFolderId = await this._ensureContainerFolder(groupNode.containerId, ctx);
            if (!parentFolderId) return null;
            const title = formatGroupTitle(groupNode.name, groupNode.color);
            const created = await this._gateway.create({ parentId: parentFolderId, title });
            await this._afterWrite(ctx);
            const now = this._clock();
            const link = {
                bookmarkId: created.id,
                logicalId: groupNode.logicalId,
                kind: 'group',
                baseTitle: created.title ?? title,
                baseUrl: null,
                baseParentBookmarkId: created.parentId ?? parentFolderId,
                lastExportedRevision: groupNode.revision ?? 0,
                updatedAt: now
            };
            const containerRecord = {
                containerId,
                bookmarkContainerId: created.id,
                baseOrderHash: await computeBookmarkOrderHash([]),
                status: 'ok',
                updatedAt: now
            };
            await this._shadowStore.runTransaction(['shadowLinks', 'shadowContainers'], 'readwrite', tx => {
                tx.put('shadowLinks', link);
                tx.put('shadowContainers', containerRecord);
            });
            ctx.containerFolderCache.set(containerId, created.id);
            ctx.touched.add(containerId);
            return created.id;
        }
        // A container without a group node is a session root folder mapped through shadowContainers.
        const session = await this._shadowStore.read('sessions', containerId);
        if (!session) {
            ctx.missingContainers.add(containerId);
            return null;
        }
        const rootId = await this._getRootFolder(ctx);
        const title = this._formatSessionTitle(session);
        const created = await this._gateway.create({ parentId: rootId, title });
        await this._afterWrite(ctx);
        const now = this._clock();
        const containerRecord = {
            containerId,
            bookmarkContainerId: created.id,
            baseOrderHash: await computeBookmarkOrderHash([]),
            status: 'ok',
            updatedAt: now
        };
        await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
            tx.put('shadowContainers', containerRecord);
        });
        ctx.containerFolderCache.set(containerId, created.id);
        ctx.touched.add(containerId);
        return created.id;
    }

    async _persistNewShadowLink(node, bookmark, { replaceBookmarkId = null } = {}) {
        const previous = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', node.logicalId);
        const now = this._clock();
        const link = {
            bookmarkId: bookmark.id,
            logicalId: node.logicalId,
            kind: node.kind,
            baseTitle: bookmark.title ?? (node.kind === 'group' ? formatGroupTitle(node.name, node.color) : (node.title ?? '')),
            baseUrl: node.kind === 'group' ? null : (bookmark.url ?? node.url ?? null),
            baseParentBookmarkId: bookmark.parentId ?? '',
            lastExportedRevision: node.revision ?? 0,
            updatedAt: now
        };
        await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => {
            if (replaceBookmarkId && replaceBookmarkId !== bookmark.id) tx.delete('shadowLinks', replaceBookmarkId);
            if (previous && previous.bookmarkId !== bookmark.id) tx.delete('shadowLinks', previous.bookmarkId);
            tx.put('shadowLinks', link);
        });
        return link;
    }

    async _loadItemState(item) {
        const { row, logicalId } = item;
        let link = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', logicalId);
        let bookmarkId = link?.bookmarkId ?? row.bookmarkId ?? null;
        let currentBookmark = null;
        if (bookmarkId) {
            try {
                currentBookmark = await this._gateway.get(bookmarkId);
            } catch {
                currentBookmark = null;
            }
        }
        let oldBookmarkIdForCleanup = null;
        if (!currentBookmark) {
            if (link?.bookmarkId) oldBookmarkIdForCleanup = link.bookmarkId;
            link = null;
            bookmarkId = null;
        }
        return { link, bookmarkId, currentBookmark, oldBookmarkIdForCleanup };
    }

    _desiredContent(node) {
        if (node.kind === 'group') {
            return { title: formatGroupTitle(node.name, node.color), url: null };
        }
        return { title: node.title ?? '', url: node.url ?? null };
    }

    async _applyContentToExistingItem(item, state, ctx) {
        if (!state.bookmarkId || !state.currentBookmark) return state.currentBookmark;
        const { node } = item;
        const desired = this._desiredContent(node);
        const changes = {};
        if ((state.currentBookmark.title ?? '') !== desired.title) changes.title = desired.title;
        if (node.kind === 'tab' && desired.url !== null && (state.currentBookmark.url ?? null) !== desired.url) changes.url = desired.url;
        if (Object.keys(changes).length === 0) return state.currentBookmark;
        const updated = await this._gateway.update(state.bookmarkId, changes);
        await this._afterWrite(ctx);
        return updated;
    }

    async _claimRecoveredBookmark(node, folderId) {
        let children;
        try {
            children = await this._gateway.getChildren(folderId);
        } catch {
            return null;
        }
        const desired = this._desiredContent(node);
        const matches = [];
        for (const child of children) {
            if (node.kind === 'group') {
                if (child.url !== undefined || (child.title ?? '') !== desired.title) continue;
            } else {
                if (child.url !== desired.url || (child.title ?? '') !== desired.title) continue;
            }
            const existingLink = await this._shadowStore.read('shadowLinks', child.id);
            if (!existingLink) matches.push(child);
        }
        return matches.length === 1 ? matches[0] : null;
    }

    async _createItemBookmark(item, ctx, { index = undefined, skipClaim = false } = {}) {
        const { node, logicalId, folderId } = item;
        let state = await this._loadItemState(item);
        if (state.bookmarkId && state.currentBookmark) return state;
        if (node.kind === 'group') {
            const groupFolderId = await this._ensureContainerFolder(logicalId, ctx);
            if (!groupFolderId) return null;
            const link = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', logicalId);
            if (link) {
                let bookmark = null;
                try {
                    bookmark = await this._gateway.get(link.bookmarkId);
                } catch {
                    bookmark = null;
                }
                if (bookmark) return { bookmarkId: bookmark.id, currentBookmark: bookmark, link, oldBookmarkIdForCleanup: state.oldBookmarkIdForCleanup };
            }
        }
        if (!skipClaim) {
            const claimed = await this._claimRecoveredBookmark(node, folderId);
            if (claimed) {
                const link = await this._persistNewShadowLink(node, claimed, { replaceBookmarkId: state.oldBookmarkIdForCleanup });
                return { bookmarkId: claimed.id, currentBookmark: claimed, link, oldBookmarkIdForCleanup: state.oldBookmarkIdForCleanup };
            }
        }
        const desired = this._desiredContent(node);
        const details = { parentId: folderId, title: desired.title };
        if (node.kind === 'tab') details.url = desired.url ?? node.url ?? '';
        if (index !== undefined && index !== null) details.index = index;
        const created = await this._gateway.create(details);
        await this._afterWrite(ctx);
        const link = await this._persistNewShadowLink(node, created, { replaceBookmarkId: state.oldBookmarkIdForCleanup });
        return { bookmarkId: created.id, currentBookmark: created, link, oldBookmarkIdForCleanup: state.oldBookmarkIdForCleanup };
    }

    async _anchorBookmarkInFolder(logicalId, folderId, excludeBookmarkId = null) {
        let link;
        try {
            link = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', logicalId);
        } catch {
            return { ok: false };
        }
        if (!link || !link.bookmarkId || link.bookmarkId === excludeBookmarkId) return { ok: false };
        let bookmark;
        try {
            bookmark = await this._gateway.get(link.bookmarkId);
        } catch {
            return { ok: false, missing: true };
        }
        if (bookmark.parentId !== folderId) return { ok: false, existsButWrongParent: true };
        return { ok: true, bookmarkId: bookmark.id, bookmark };
    }

    async _resolveFastAnchor(item, ctx) {
        const { row, node, logicalId, folderId, containerId, bookmarkId = null } = item;
        const explicitLogicalId = row.anchorLogicalId ?? null;
        const relation = row.positionRelation === 'before' ? 'before' : (row.positionRelation === 'after' ? 'after' : null);
        if (explicitLogicalId && relation) {
            const resolved = await this._anchorBookmarkInFolder(explicitLogicalId, folderId, bookmarkId);
            if (resolved.ok) return { anchorBookmarkId: resolved.bookmarkId, relation, anchorBookmark: resolved.bookmark };
            if (resolved.existsButWrongParent) ctx.divergedContainers?.add(containerId);
        }
        const direction = relation === 'before' ? 'next' : 'prev';
        const exclude = new Set([logicalId]);
        let neighbor = await this._domain.getAdjacentInContainer(containerId, node.label, direction, exclude);
        let hops = 0;
        while (neighbor && hops < 16) {
            const resolved = await this._anchorBookmarkInFolder(neighbor.logicalId, folderId, bookmarkId);
            if (resolved.ok) {
                return {
                    anchorBookmarkId: resolved.bookmarkId,
                    relation: direction === 'next' ? 'before' : 'after',
                    anchorBookmark: resolved.bookmark
                };
            }
            if (resolved.existsButWrongParent) ctx.divergedContainers?.add(containerId);
            exclude.add(neighbor.logicalId);
            neighbor = await this._domain.getAdjacentInContainer(containerId, neighbor.label, direction, exclude);
            hops++;
        }
        return { anchorBookmarkId: null, relation: relation === 'before' ? 'before' : 'after' };
    }

    async _computeRequestedIndex(currentBookmark, anchor, folderId) {
        const targetChildren = await this._gateway.getChildren(folderId);
        const destLength = targetChildren.length;
        const sameParent = currentBookmark.parentId === folderId;
        const oldIndex = currentBookmark.index;
        const toRequested = desiredFinal => {
            if (!sameParent) return Math.max(0, Math.min(desiredFinal, destLength));
            const requested = oldIndex <= desiredFinal ? desiredFinal + 1 : desiredFinal;
            return Math.max(0, Math.min(requested, destLength));
        };
        if (!anchor.anchorBookmarkId) {
            if (anchor.relation === 'before') return toRequested(0);
            return toRequested(sameParent ? Math.max(0, destLength - 1) : destLength);
        }
        const anchorBookmark = anchor.anchorBookmark ?? await this._gateway.get(anchor.anchorBookmarkId);
        if (anchorBookmark.parentId !== folderId) {
            throw new Error(`Anchor bookmark ${anchor.anchorBookmarkId} is not inside target folder ${folderId}`);
        }
        if (!sameParent) {
            const desiredFinal = anchor.relation === 'after' ? anchorBookmark.index + 1 : anchorBookmark.index;
            return Math.max(0, Math.min(desiredFinal, destLength));
        }
        const anchorPosWithoutMover = anchorBookmark.index - (oldIndex < anchorBookmark.index ? 1 : 0);
        const desiredFinal = anchor.relation === 'after' ? anchorPosWithoutMover + 1 : anchorPosWithoutMover;
        return toRequested(desiredFinal);
    }

    async _positionExistingItem(item, state, anchor, ctx) {
        const requestedIndex = await this._computeRequestedIndex(state.currentBookmark, anchor, item.folderId);
        const moved = await this._gateway.move(state.bookmarkId, { parentId: item.folderId, index: requestedIndex });
        await this._afterWrite(ctx);
        return moved;
    }

    async _processFastItem(item, ctx) {
        const { row, node, containerId, folderId } = item;
        ctx.touched.add(containerId);
        const needsPosition = Boolean(row.dirtyPosition) || row.bookmarkId === null;
        let state = await this._loadItemState(item);
        if (state.bookmarkId && state.currentBookmark && (row.dirtyContent || row.dirtyGroupMeta || row.bookmarkId === null)) {
            state.currentBookmark = await this._applyContentToExistingItem(item, state, ctx);
        }
        if (!state.bookmarkId || !state.currentBookmark) {
            const anchor = await this._resolveFastAnchor(item, ctx);
            if (node.kind === 'group') {
                state = await this._createItemBookmark(item, ctx, {});
                if (!state) return;
                state.currentBookmark = await this._positionExistingItem(item, state, anchor, ctx);
            } else {
                const claimed = await this._claimRecoveredBookmark(node, folderId);
                if (claimed) {
                    const link = await this._persistNewShadowLink(node, claimed, { replaceBookmarkId: state.oldBookmarkIdForCleanup });
                    state = { bookmarkId: claimed.id, currentBookmark: claimed, link, oldBookmarkIdForCleanup: state.oldBookmarkIdForCleanup };
                    state.currentBookmark = await this._positionExistingItem(item, state, anchor, ctx);
                } else {
                    let index;
                    if (anchor.anchorBookmarkId) {
                        const anchorNode = anchor.anchorBookmark ?? await this._gateway.get(anchor.anchorBookmarkId);
                        if (anchorNode.parentId !== folderId) throw new Error(`Anchor bookmark ${anchor.anchorBookmarkId} left target folder ${folderId}`);
                        index = anchor.relation === 'before' ? anchorNode.index : anchorNode.index + 1;
                    } else if (anchor.relation === 'before') {
                        index = 0;
                    }
                    state = await this._createItemBookmark(item, ctx, { index, skipClaim: true });
                    if (!state) return;
                }
            }
        } else if (needsPosition) {
            const anchor = await this._resolveFastAnchor(item, ctx);
            state.currentBookmark = await this._positionExistingItem(item, state, anchor, ctx);
        }
        const desired = this._desiredContent(node);
        const bookmark = state.currentBookmark;
        ctx.completions.push({
            row,
            logicalId: row.logicalId,
            bookmarkId: state.bookmarkId,
            kind: node.kind,
            baseTitle: bookmark?.title ?? desired.title,
            baseUrl: node.kind === 'group' ? null : (bookmark?.url ?? desired.url ?? null),
            baseParentBookmarkId: bookmark?.parentId ?? folderId,
            lastExportedRevision: node.revision ?? row.revision ?? 0
        });
    }

    async _readContainerLogicalOrder(containerId) {
        const ids = [];
        let afterLabel = null;
        for (let guard = 0; guard < 100000; guard++) {
            const page = await this._domain.getContainerPage(containerId, { afterLabel, limit: 200 });
            const items = Array.isArray(page?.items) ? page.items : [];
            for (const item of items) ids.push(item.logicalId);
            if (!page?.hasMoreAfter || items.length === 0) break;
            afterLabel = items[items.length - 1].label;
        }
        return ids;
    }

    async _recordResolvedOrderMerge({ containerId, bookmarkId, mergedLogicalIds, externalBookmarkIds }) {
        const now = this._clock();
        const record = {
            conflictId: this._newUuid(),
            type: 'folder',
            logicalId: containerId,
            bookmarkId,
            localSnapshot: { mergedLogicalIds: [...mergedLogicalIds] },
            externalSnapshot: { bookmarkIds: [...externalBookmarkIds] },
            baseSnapshot: null,
            createdAt: now,
            status: 'resolved',
            resolution: 'order-merge',
            resolvedAt: now
        };
        await this._shadowStore.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', record);
        });
    }

    async _processContainerConflict(containerInfo, ctx) {
        const { containerId, folderId, containerBookmarkId, items, deleteRows = [] } = containerInfo;
        ctx.touched.add(containerId);
        const states = new Map();
        for (const item of items) {
            if (!this._enabled) break;
            let state = await this._loadItemState(item);
            if (state.bookmarkId && state.currentBookmark) {
                if (item.row.dirtyContent || item.row.dirtyGroupMeta || item.row.bookmarkId === null) {
                    state.currentBookmark = await this._applyContentToExistingItem(item, state, ctx);
                }
            } else {
                state = await this._createItemBookmark(item, ctx, {});
                if (!state) continue;
            }
            states.set(item.logicalId, state);
        }
        if (!this._enabled) return;
        const children = await this._gateway.getChildren(folderId);
        const currentBookmarkIds = children.map(child => child.id);
        const currentSet = new Set(currentBookmarkIds);
        const bookmarkOrderLogicalIds = [];
        for (const child of children) {
            const link = await this._shadowStore.read('shadowLinks', child.id);
            if (link && link.logicalId) bookmarkOrderLogicalIds.push(link.logicalId);
            else bookmarkOrderLogicalIds.push(`${SYNTHETIC_BOOKMARK_PREFIX}${child.id}`);
        }
        const idbOrderLogicalIds = await this._readContainerLogicalOrder(containerId);
        const idbSet = new Set(idbOrderLogicalIds);
        const dirtyPositionIds = new Set();
        for (const item of items) {
            if ((item.row.dirtyPosition || item.row.bookmarkId === null) && idbSet.has(item.logicalId)) dirtyPositionIds.add(item.logicalId);
        }
        const deletedIds = new Set();
        for (const del of deleteRows) {
            if (del.operation !== 'delete') continue;
            if (del.tombstone?.parentBookmarkId === containerBookmarkId || del.tombstone?.parentBookmarkId === folderId) {
                deletedIds.add(del.logicalId);
                dirtyPositionIds.delete(del.logicalId);
            }
        }
        const merged = this._planners.mergeOrderWithLocalIntents({
            bookmarkOrderLogicalIds,
            idbOrderLogicalIds,
            localPositionDirtyIds: dirtyPositionIds,
            localDeletedIds: deletedIds
        });
        const realMerged = [];
        const seenReal = new Set();
        for (const token of merged) {
            if (token.startsWith(SYNTHETIC_BOOKMARK_PREFIX)) continue;
            if (!idbSet.has(token) || deletedIds.has(token) || seenReal.has(token)) continue;
            seenReal.add(token);
            realMerged.push(token);
        }
        if (realMerged.length > 0 && typeof this._domain.applyExternalContainerOrder === 'function') {
            // Internal conflict-merge use: applyExternalContainerOrder updates only node labels and preserves all outbox flags.
            await this._domain.applyExternalContainerOrder(containerId, realMerged);
        }
        await this._recordResolvedOrderMerge({
            containerId,
            bookmarkId: containerBookmarkId,
            mergedLogicalIds: realMerged,
            externalBookmarkIds: currentBookmarkIds
        });
        const linkByLogicalId = new Map();
        for (const token of merged) {
            if (token.startsWith(SYNTHETIC_BOOKMARK_PREFIX)) continue;
            const link = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', token);
            if (link?.bookmarkId) linkByLogicalId.set(token, link.bookmarkId);
        }
        const desired = [];
        const desiredSet = new Set();
        for (const token of merged) {
            let bookmarkId = null;
            if (token.startsWith(SYNTHETIC_BOOKMARK_PREFIX)) bookmarkId = token.slice(SYNTHETIC_BOOKMARK_PREFIX.length);
            else bookmarkId = linkByLogicalId.get(token) ?? null;
            if (bookmarkId && currentSet.has(bookmarkId) && !desiredSet.has(bookmarkId)) {
                desired.push(bookmarkId);
                desiredSet.add(bookmarkId);
            }
        }
        for (const bookmarkId of currentBookmarkIds) {
            if (!desiredSet.has(bookmarkId)) {
                desired.push(bookmarkId);
                desiredSet.add(bookmarkId);
            }
        }
        const diff = this._planners.computeMinimalOrderDiff(currentBookmarkIds, desired);
        const applied = this._planners.applyOrderDiff({
            currentIds: currentBookmarkIds,
            keepIds: diff.keepIds,
            moveIds: diff.moveIds,
            desiredIds: desired
        });
        for (const move of applied.moves) {
            if (!this._enabled) break;
            await this._gateway.move(move.id, { parentId: folderId, index: move.index });
            await this._afterWrite(ctx);
        }
        for (const item of items) {
            const state = states.get(item.logicalId);
            if (!state || !state.bookmarkId) continue;
            const desiredContent = this._desiredContent(item.node);
            ctx.completions.push({
                row: item.row,
                logicalId: item.logicalId,
                bookmarkId: state.bookmarkId,
                kind: item.node.kind,
                baseTitle: desiredContent.title,
                baseUrl: item.node.kind === 'group' ? null : (desiredContent.url ?? null),
                baseParentBookmarkId: folderId,
                lastExportedRevision: item.node.revision ?? item.row.revision ?? 0
            });
        }
    }

    async _hasExternalReorderFlag(containerBookmarkId) {
        const row = await this._shadowStore.read('bookmarkInbox', `container:${containerBookmarkId}`);
        if (row && row.kind === 'container' && row.dirtyReorder) return true;
        const conflicts = await this._shadowStore.readAll('shadowConflicts');
        return conflicts.some(conflict => conflict.status === 'pending' && conflict.type === 'folder' && conflict.bookmarkId === containerBookmarkId);
    }

    async _markTouchedByFolder(folderBookmarkId, ctx) {
        if (!folderBookmarkId) return;
        const containers = await this._shadowStore.readAll('shadowContainers');
        for (const container of containers) {
            if (container.bookmarkContainerId === folderBookmarkId) ctx.touched.add(container.containerId);
        }
    }

    async _processDeleteRow(row, ctx) {
        const logicalId = row.logicalId;
        let link = row.bookmarkId ? await this._shadowStore.read('shadowLinks', row.bookmarkId) : null;
        if (!link) link = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', logicalId);
        const bookmarkId = link?.bookmarkId ?? row.bookmarkId ?? null;
        if (!bookmarkId) {
            ctx.completions.push({ row, logicalId, bookmarkId: null, deleteLink: true, deleteContainerId: null });
            return;
        }
        let bookmark = null;
        try {
            bookmark = await this._gateway.get(bookmarkId);
        } catch {
            bookmark = null;
        }
        if (!bookmark) {
            const containerId = link?.kind === 'group' ? link.logicalId : null;
            ctx.completions.push({ row, logicalId, bookmarkId, deleteLink: true, deleteContainerId: containerId });
            return;
        }
        const isGroup = bookmark.url === undefined || link?.kind === 'group' || row.nodeKind === 'group';
        if (isGroup) {
            const parentId = bookmark.parentId ?? row.tombstone?.parentBookmarkId ?? null;
            try {
                if (!parentId) throw new Error(`Group folder ${bookmarkId} has no surviving parent folder`);
                const children = await this._gateway.getChildren(bookmarkId);
                if (children.length > 0) {
                    const parentChildren = await this._gateway.getChildren(parentId);
                    let insertIndex = parentChildren.length;
                    for (const child of children) {
                        await this._gateway.move(child.id, { parentId, index: insertIndex });
                        await this._afterWrite(ctx);
                        insertIndex++;
                    }
                }
                const remaining = await this._gateway.getChildren(bookmarkId);
                if (remaining.length > 0) {
                    await this._upsertPendingConflict({
                        type: 'folder',
                        logicalId,
                        bookmarkId,
                        localSnapshot: { operation: 'delete', tombstone: row.tombstone ?? null },
                        externalSnapshot: { remainingChildCount: remaining.length },
                        baseSnapshot: link ?? null
                    });
                    return;
                }
                await this._gateway.remove(bookmarkId);
                await this._afterWrite(ctx);
                ctx.completions.push({
                    row,
                    logicalId,
                    bookmarkId,
                    deleteLink: true,
                    deleteContainerId: link?.logicalId ?? logicalId
                });
                await this._markTouchedByFolder(parentId, ctx);
            } catch (error) {
                await this._upsertPendingConflict({
                    type: 'folder',
                    logicalId,
                    bookmarkId,
                    localSnapshot: { operation: 'delete', tombstone: row.tombstone ?? null },
                    externalSnapshot: { error: error instanceof Error ? error.message : String(error) },
                    baseSnapshot: link ?? null
                });
                throw error;
            }
            return;
        }
        const externallyModified = Boolean(link) && this._settings.externalDeletePolicy === 'confirm'
            && (((bookmark.title ?? '') !== (link.baseTitle ?? '')) || ((bookmark.url ?? null) !== (link.baseUrl ?? null)));
        if (externallyModified) {
            await this._upsertPendingConflict({
                type: 'delete',
                logicalId,
                bookmarkId,
                localSnapshot: { operation: 'delete', tombstone: row.tombstone ?? null, node: await this._domain.getNode(logicalId) },
                externalSnapshot: { bookmarkId, title: bookmark.title ?? '', url: bookmark.url ?? null },
                baseSnapshot: link
            });
            return;
        }
        await this._gateway.remove(bookmarkId);
        await this._afterWrite(ctx);
        ctx.completions.push({ row, logicalId, bookmarkId, deleteLink: true, deleteContainerId: null });
        await this._markTouchedByFolder(bookmark.parentId ?? link?.baseParentBookmarkId, ctx);
    }

    async _commitCompletions(completions) {
        if (!completions || completions.length === 0) return;
        // Final materialization barrier immediately before conditional outbox deletion so any domain edit enqueued during
        // bookmark API calls materializes with a larger seq and survives because the seq check below skips its delete.
        await this._domain.materializePending();
        const inspected = await Promise.all(completions.map(async completion => {
            const currentOutbox = await this._shadowStore.read('exportOutbox', completion.logicalId);
            if (!currentOutbox || currentOutbox.seq !== completion.row.seq) return null;
            const link = completion.deleteLink ? null : await this._shadowStore.read('shadowLinks', completion.bookmarkId);
            return { completion, link };
        }));
        const candidates = inspected.filter(Boolean);
        if (candidates.length === 0) return;
        const now = this._clock();
        await this._shadowStore.runTransaction(['exportOutbox', 'shadowLinks', 'shadowContainers'], 'readwrite', tx => {
            for (const { completion, link } of candidates) {
                tx.delete('exportOutbox', completion.logicalId);
                if (completion.deleteLink) {
                    if (completion.bookmarkId) tx.delete('shadowLinks', completion.bookmarkId);
                    if (completion.deleteContainerId) tx.delete('shadowContainers', completion.deleteContainerId);
                } else if (link) {
                    tx.put('shadowLinks', {
                        ...link,
                        baseTitle: completion.baseTitle ?? link.baseTitle,
                        baseUrl: completion.baseUrl ?? null,
                        baseParentBookmarkId: completion.baseParentBookmarkId ?? link.baseParentBookmarkId,
                        lastExportedRevision: completion.lastExportedRevision ?? link.lastExportedRevision,
                        updatedAt: now
                    });
                }
            }
        });
    }

    async _refreshTouchedContainerHashes(ctx) {
        for (const containerId of ctx.touched) {
            if (ctx.skipBaseHash?.has(containerId)) continue;
            let record;
            try {
                record = await this._shadowStore.read('shadowContainers', containerId);
            } catch {
                continue;
            }
            if (!record || record.status === 'missing-folder') continue;
            try {
                const children = await this._gateway.getChildren(record.bookmarkContainerId);
                const orderHash = await computeBookmarkOrderHash(children.map(child => child.id));
                record.baseOrderHash = orderHash;
                record.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
                    tx.put('shadowContainers', record);
                });
            } catch { /* Folder disappearance is handled by delete/container reconciliation. */ }
        }
    }

    async _exportOutboxCore() {
        // Materialization barrier: only committed IndexedDB state may be exported; never inside an IDB transaction or bookmark call.
        await this._domain.materializePending();
        const rawRows = await this._shadowStore.readAll('exportOutbox');
        if (!rawRows || rawRows.length === 0) return;
        const startMaxSeq = rawRows.reduce((max, row) => Math.max(max, Number.isFinite(row.seq) ? row.seq : 0), 0);
        const rows = coalesceOutboxEntries(rawRows).filter(row => row.seq <= startMaxSeq);
        if (rows.length === 0) return;
        const conflicts = await this._shadowStore.readAll('shadowConflicts');
        const blockedLogicalIds = new Set(conflicts
            .filter(conflict => conflict.status === 'pending' && (conflict.type === 'delete' || conflict.type === 'session-folder' || conflict.type === 'folder'))
            .map(conflict => conflict.logicalId)
            .filter(Boolean));
        const containerRecords = await this._shadowStore.readAll('shadowContainers');
        const missingContainers = new Set(containerRecords.filter(record => record.status === 'missing-folder').map(record => record.containerId));
        const ctx = this._makeContext();
        ctx.missingContainers = missingContainers;
        const upsertItems = [];
        const deleteRows = [];
        for (const row of rows) {
            if (blockedLogicalIds.has(row.logicalId)) continue;
            if (row.operation === 'delete') {
                deleteRows.push(row);
                continue;
            }
            const node = await this._domain.getNode(row.logicalId);
            if (!node) continue;
            if (missingContainers.has(node.containerId)) continue;
            upsertItems.push({ row, node, logicalId: row.logicalId });
        }
        const itemsByContainer = new Map();
        for (const item of upsertItems) {
            let list = itemsByContainer.get(item.node.containerId);
            if (!list) {
                list = [];
                itemsByContainer.set(item.node.containerId, list);
            }
            list.push(item);
        }
        for (const list of itemsByContainer.values()) {
            list.sort((left, right) => (left.node.label ?? 0) - (right.node.label ?? 0) || (left.node.logicalId < right.node.logicalId ? -1 : left.node.logicalId > right.node.logicalId ? 1 : 0));
        }
        try {
            const containerEntries = [...itemsByContainer.entries()];
            // Parent containers (sessions/shallower groups) are ensured recursively; sorting here keeps deterministic folder creation order.
            containerEntries.sort((left, right) => (left[1][0].node.kind === 'group' ? 1 : 0) - (right[1][0].node.kind === 'group' ? 1 : 0));
            for (const [containerId, items] of containerEntries) {
                if (!this._enabled) break;
                const folderId = await this._ensureContainerFolder(containerId, ctx);
                if (!folderId) continue;
                const containerRecord = await this._shadowStore.read('shadowContainers', containerId);
                const containerBookmarkId = containerRecord?.bookmarkContainerId ?? folderId;
                const hasExternalReorder = await this._hasExternalReorderFlag(containerBookmarkId);
                const localDirtyPositionCount = items.filter(item => item.row.dirtyPosition || item.row.bookmarkId === null).length;
                const useConflictPath = hasExternalReorder && localDirtyPositionCount > 0;
                if (hasExternalReorder && !useConflictPath) ctx.skipBaseHash.add(containerId);
                if (useConflictPath) {
                    await this._processContainerConflict({
                        containerId,
                        folderId,
                        containerBookmarkId,
                        items,
                        deleteRows
                    }, ctx);
                } else {
                    for (const item of items) {
                        if (!this._enabled) break;
                        await this._processFastItem({ ...item, containerId, folderId }, ctx);
                    }
                }
            }
            const sortedDeletes = [...deleteRows].sort((left, right) => {
                const leftGroup = left.nodeKind === 'group' ? 1 : 0;
                const rightGroup = right.nodeKind === 'group' ? 1 : 0;
                return leftGroup - rightGroup || left.seq - right.seq;
            });
            for (const row of sortedDeletes) {
                if (!this._enabled) break;
                if (blockedLogicalIds.has(row.logicalId)) continue;
                await this._processDeleteRow(row, ctx);
            }
            await this._commitCompletions(ctx.completions.splice(0));
        } catch (error) {
            try {
                await this._commitCompletions(ctx.completions.splice(0));
            } catch { /* Preserve the original bookmark failure. */ }
            throw error;
        } finally {
            if (this._enabled) await this._refreshTouchedContainerHashes(ctx);
        }
    }

    async _updateContainerOrderHash(containerId, orderHash) {
        const record = await this._shadowStore.read('shadowContainers', containerId);
        if (!record) return;
        record.baseOrderHash = orderHash;
        record.updatedAt = this._clock();
        await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
            tx.put('shadowContainers', record);
        });
    }

    async _upsertPendingConflict({ type, logicalId, bookmarkId, localSnapshot, externalSnapshot, baseSnapshot }) {
        const all = await this._shadowStore.readAll('shadowConflicts');
        const existing = all.find(conflict => conflict.status === 'pending'
            && conflict.type === type
            && (conflict.logicalId ?? null) === (logicalId ?? null)
            && (conflict.bookmarkId ?? null) === (bookmarkId ?? null));
        if (existing) {
            const updated = {
                ...existing,
                localSnapshot: localSnapshot === undefined ? existing.localSnapshot : cloneJson(localSnapshot),
                externalSnapshot: externalSnapshot === undefined ? existing.externalSnapshot : cloneJson(externalSnapshot),
                baseSnapshot: baseSnapshot === undefined ? existing.baseSnapshot : cloneJson(baseSnapshot)
            };
            await this._shadowStore.runTransaction(['shadowConflicts'], 'readwrite', tx => {
                tx.put('shadowConflicts', updated);
            });
            return updated;
        }
        const record = {
            conflictId: this._newUuid(),
            type,
            logicalId: logicalId ?? null,
            bookmarkId: bookmarkId ?? null,
            localSnapshot: cloneJson(localSnapshot) ?? null,
            externalSnapshot: cloneJson(externalSnapshot) ?? null,
            baseSnapshot: cloneJson(baseSnapshot) ?? null,
            createdAt: this._clock(),
            status: 'pending'
        };
        await this._shadowStore.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', record);
        });
        return record;
    }

    async _deleteInboxRowConditional(key, seq) {
        const current = await this._shadowStore.read('bookmarkInbox', key);
        if (!current || current.lastSeq !== seq) return;
        await this._shadowStore.runTransaction(['bookmarkInbox'], 'readwrite', tx => {
            tx.delete('bookmarkInbox', key);
        });
    }

    async _resolveAnchorForBookmark(bookmark, parentBookmarkId) {
        const siblings = await this._gateway.getChildren(parentBookmarkId);
        const index = siblings.findIndex(sibling => sibling.id === bookmark.id);
        if (index !== -1) {
            for (let cursor = index - 1; cursor >= 0; cursor--) {
                const link = await this._shadowStore.read('shadowLinks', siblings[cursor].id);
                if (link?.logicalId) return { anchorLogicalId: link.logicalId, relation: 'after' };
            }
            for (let cursor = index + 1; cursor < siblings.length; cursor++) {
                const link = await this._shadowStore.read('shadowLinks', siblings[cursor].id);
                if (link?.logicalId) return { anchorLogicalId: link.logicalId, relation: 'before' };
            }
        }
        return { anchorLogicalId: null, relation: 'after' };
    }

    async _importUnlinkedManualBookmark(bookmark, container) {
        const containerNode = await this._domain.getNode(container.containerId);
        const sessionId = containerNode && containerNode.kind === 'group' ? containerNode.sessionId : container.containerId;
        const anchor = await this._resolveAnchorForBookmark(bookmark, bookmark.parentId);
        const node = await this._domain.importExternalTab({
            sessionId,
            containerId: container.containerId,
            url: bookmark.url ?? '',
            title: bookmark.title ?? '',
            anchorLogicalId: anchor.anchorLogicalId,
            relation: anchor.relation
        });
        const now = this._clock();
        const link = {
            bookmarkId: bookmark.id,
            logicalId: node.logicalId,
            kind: 'tab',
            baseTitle: bookmark.title ?? node.title ?? '',
            baseUrl: bookmark.url ?? node.url ?? '',
            baseParentBookmarkId: bookmark.parentId,
            lastExportedRevision: node.revision ?? 0,
            updatedAt: now
        };
        await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => {
            tx.put('shadowLinks', link);
        });
        try {
            const children = await this._gateway.getChildren(bookmark.parentId);
            await this._updateContainerOrderHash(container.containerId, await computeBookmarkOrderHash(children.map(child => child.id)));
        } catch { /* folder may be gone */ }
    }

    async _handleLinkedDeletion(row, link, node, container) {
        if (link.kind === 'group') {
            await this._upsertPendingConflict({
                type: 'folder',
                logicalId: link.logicalId,
                bookmarkId: row.bookmarkId,
                localSnapshot: node ?? null,
                externalSnapshot: { removed: true, removeInfo: row.latestPayload?.removeInfo ?? null },
                baseSnapshot: link
            });
            const containers = await this._shadowStore.readAll('shadowContainers');
            const own = containers.find(candidate => candidate.containerId === link.logicalId);
            if (own) {
                own.status = 'missing-folder';
                own.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
                    tx.put('shadowContainers', own);
                });
            }
            return;
        }
        if (isIgnoredDeletePolicy(this._settings.externalDeletePolicy)) return;
        const nodeSnapshot = node ? { logicalId: node.logicalId, title: node.title, url: node.url, containerId: node.containerId } : { logicalId: link.logicalId };
        await this._upsertPendingConflict({
            type: 'delete',
            logicalId: link.logicalId,
            bookmarkId: row.bookmarkId,
            localSnapshot: nodeSnapshot,
            externalSnapshot: { removed: true, removeInfo: row.latestPayload?.removeInfo ?? null },
            baseSnapshot: link
        });
        await this._shadowStore.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
            tx.delete('shadowLinks', row.bookmarkId);
            tx.delete('exportOutbox', link.logicalId);
        });
        if (container && container.status !== 'missing-folder') {
            try {
                const children = await this._gateway.getChildren(container.bookmarkContainerId);
                await this._updateContainerOrderHash(container.containerId, await computeBookmarkOrderHash(children.map(child => child.id)));
            } catch { /* missing folder handled elsewhere */ }
        }
    }

    async _reconcileContainerRemovalRow(row) {
        const bookmarkId = row.bookmarkId;
        const containers = await this._shadowStore.readAll('shadowContainers');
        const container = containers.find(candidate => candidate.bookmarkContainerId === bookmarkId);
        if (!container || container.status === 'missing-folder') return;
        const link = await this._shadowStore.read('shadowLinks', bookmarkId);
        const possibleGroup = await this._domain.getNode(container.containerId);
        const isGroup = link?.kind === 'group' || (possibleGroup && possibleGroup.kind === 'group');
        container.status = 'missing-folder';
        container.updatedAt = this._clock();
        await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
            tx.put('shadowContainers', container);
        });
        if (isGroup) {
            await this._upsertPendingConflict({
                type: 'folder',
                logicalId: container.containerId,
                bookmarkId,
                localSnapshot: link ?? possibleGroup ?? null,
                externalSnapshot: { removed: true, removeInfo: row.latestPayload?.removeInfo ?? null },
                baseSnapshot: container
            });
        } else {
            await this._upsertPendingConflict({
                type: 'session-folder',
                logicalId: container.containerId,
                bookmarkId,
                localSnapshot: { containerId: container.containerId },
                externalSnapshot: { removed: true, removeInfo: row.latestPayload?.removeInfo ?? null },
                baseSnapshot: container
            });
        }
    }

    async _reconcileNodeRow(row) {
        const bookmarkId = row.bookmarkId;
        let currentBookmark = null;
        let missing = false;
        try {
            currentBookmark = await this._gateway.get(bookmarkId);
        } catch {
            missing = true;
        }
        const link = await this._shadowStore.read('shadowLinks', bookmarkId);
        if (!link) {
            if (!currentBookmark) return;
            if (currentBookmark.url === undefined) return;
            if (!this._settings.importManualBookmarksInManagedFolders) return;
            const containers = await this._shadowStore.readAll('shadowContainers');
            const container = containers.find(candidate => candidate.bookmarkContainerId === currentBookmark.parentId && candidate.status === 'ok');
            if (!container) return;
            await this._importUnlinkedManualBookmark(currentBookmark, container);
            return;
        }
        if (missing || !currentBookmark || row.latestEventType === 'removed') {
            const node = await this._domain.getNode(link.logicalId);
            const containers = await this._shadowStore.readAll('shadowContainers');
            let container = null;
            if (node) container = containers.find(candidate => candidate.containerId === node.containerId) ?? null;
            if (!container && link.kind === 'group') container = containers.find(candidate => candidate.containerId === link.logicalId) ?? null;
            if (container && container.status === 'missing-folder') return;
            await this._handleLinkedDeletion(row, link, node, container);
            return;
        }
        if (row.latestEventType === 'created') return;
        if (row.latestEventType === 'moved') {
            if (currentBookmark.parentId !== link.baseParentBookmarkId) {
                const containers = await this._shadowStore.readAll('shadowContainers');
                const targetContainer = containers.find(candidate => candidate.bookmarkContainerId === currentBookmark.parentId);
                if (!targetContainer) {
                    const oldParentBookmarkId = link.baseParentBookmarkId;
                    await this._shadowStore.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
                        tx.delete('shadowLinks', bookmarkId);
                        tx.delete('exportOutbox', link.logicalId);
                    });
                    const source = containers.find(candidate => candidate.bookmarkContainerId === oldParentBookmarkId);
                    if (source && source.status !== 'missing-folder') {
                        try {
                            const children = await this._gateway.getChildren(source.bookmarkContainerId);
                            await this._updateContainerOrderHash(source.containerId, await computeBookmarkOrderHash(children.map(child => child.id)));
                        } catch { /* folder missing */ }
                    }
                    return;
                }
                const outboxRow = await this._shadowStore.read('exportOutbox', link.logicalId);
                if (outboxRow && outboxRow.operation === 'upsert' && outboxRow.dirtyPosition) {
                    await this._upsertPendingConflict({
                        type: 'move',
                        logicalId: link.logicalId,
                        bookmarkId,
                        localSnapshot: { node: await this._domain.getNode(link.logicalId), outbox: outboxRow },
                        externalSnapshot: { parentId: currentBookmark.parentId, index: currentBookmark.index, containerId: targetContainer.containerId },
                        baseSnapshot: link
                    });
                    return;
                }
                const oldParentBookmarkId = link.baseParentBookmarkId;
                const anchor = await this._resolveAnchorForBookmark(currentBookmark, currentBookmark.parentId);
                await this._domain.applyExternalMove(link.logicalId, targetContainer.containerId, {
                    anchorLogicalId: anchor.anchorLogicalId,
                    relation: anchor.relation
                });
                link.baseParentBookmarkId = currentBookmark.parentId;
                link.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => {
                    tx.put('shadowLinks', link);
                });
                for (const candidateFolder of [oldParentBookmarkId, currentBookmark.parentId]) {
                    const record = containers.find(candidate => candidate.bookmarkContainerId === candidateFolder);
                    if (record && record.status !== 'missing-folder') {
                        try {
                            const children = await this._gateway.getChildren(candidateFolder);
                            await this._updateContainerOrderHash(record.containerId, await computeBookmarkOrderHash(children.map(child => child.id)));
                        } catch { /* folder missing */ }
                    }
                }
                return;
            }
            return;
        }
        // Content changes: compare shadow base, IDB node and current bookmark with the pure three-way planner.
        if (link.kind === 'group') {
            const node = await this._domain.getNode(link.logicalId);
            if (!node) return;
            const idbTitle = formatGroupTitle(node.name, node.color);
            const bookmarkTitle = currentBookmark.title ?? '';
            const decision = threeWayContentDecision({
                base: { title: link.baseTitle, url: null },
                idb: { title: idbTitle, url: null },
                bookmark: { title: bookmarkTitle, url: null }
            });
            if (decision === 'none' || decision === 'export-local') return;
            if (decision === 'converged') {
                link.baseTitle = bookmarkTitle;
                link.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', link));
                return;
            }
            if (decision === 'conflict') {
                await this._upsertPendingConflict({
                    type: 'content',
                    logicalId: link.logicalId,
                    bookmarkId,
                    localSnapshot: { title: idbTitle, url: null },
                    externalSnapshot: { title: bookmarkTitle, url: null },
                    baseSnapshot: { title: link.baseTitle, url: null }
                });
                return;
            }
            if (decision === 'import-external') {
                const parsed = parseGroupTitle(bookmarkTitle);
                await this._domain.applyExternalGroupMetadata(link.logicalId, { name: parsed.name, color: parsed.color });
                link.baseTitle = bookmarkTitle;
                link.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', link));
            }
            return;
        }
        const node = await this._domain.getNode(link.logicalId);
        if (!node) return;
        const decision = threeWayContentDecision({
            base: { title: link.baseTitle, url: link.baseUrl },
            idb: { title: node.title, url: node.url },
            bookmark: { title: currentBookmark.title ?? '', url: currentBookmark.url ?? null }
        });
        if (decision === 'none' || decision === 'export-local') return;
        if (decision === 'converged') {
            link.baseTitle = currentBookmark.title ?? '';
            link.baseUrl = currentBookmark.url ?? node.url ?? null;
            link.baseParentBookmarkId = currentBookmark.parentId;
            link.updatedAt = this._clock();
            await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', link));
            return;
        }
        if (decision === 'conflict') {
            await this._upsertPendingConflict({
                type: 'content',
                logicalId: link.logicalId,
                bookmarkId,
                localSnapshot: { title: node.title, url: node.url },
                externalSnapshot: { title: currentBookmark.title ?? '', url: currentBookmark.url ?? null },
                baseSnapshot: { title: link.baseTitle, url: link.baseUrl }
            });
            return;
        }
        if (decision === 'import-external') {
            const liveLinks = await this._domain.getLiveLinksForLogical(link.logicalId);
            const isLive = Array.isArray(liveLinks) && liveLinks.length > 0;
            if (isLive) {
                await this._upsertPendingConflict({
                    type: 'content',
                    logicalId: link.logicalId,
                    bookmarkId,
                    localSnapshot: { title: node.title, url: node.url, live: true },
                    externalSnapshot: { title: currentBookmark.title ?? '', url: currentBookmark.url ?? null },
                    baseSnapshot: { title: link.baseTitle, url: link.baseUrl }
                });
                return;
            }
            if (this._settings.externalContentImport !== 'unmounted-only') return;
            await this._domain.applyExternalTabMetadata(link.logicalId, {
                title: currentBookmark.title ?? '',
                url: currentBookmark.url ?? node.url ?? ''
            });
            link.baseTitle = currentBookmark.title ?? '';
            link.baseUrl = currentBookmark.url ?? node.url ?? null;
            link.baseParentBookmarkId = currentBookmark.parentId;
            link.updatedAt = this._clock();
            await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', link));
        }
    }

    async _reconcileContainerRow(row) {
        const bookmarkContainerId = row.bookmarkContainerId;
        const containers = await this._shadowStore.readAll('shadowContainers');
        const container = containers.find(candidate => candidate.bookmarkContainerId === bookmarkContainerId);
        if (!container || container.status === 'missing-folder') return;
        const children = await this._gateway.getChildren(bookmarkContainerId);
        const currentIds = children.map(child => child.id);
        const currentHash = await computeBookmarkOrderHash(currentIds);
        if (currentHash === container.baseOrderHash) return;
        const orderedLogicalIds = [];
        for (const child of children) {
            const link = await this._shadowStore.read('shadowLinks', child.id);
            if (link?.logicalId) orderedLogicalIds.push(link.logicalId);
        }
        const outbox = await this._shadowStore.readAll('exportOutbox');
        const dirtyPositionRows = [];
        const deletedIds = new Set();
        for (const entry of outbox) {
            if (entry.operation === 'delete') {
                if (entry.tombstone?.parentBookmarkId === bookmarkContainerId) deletedIds.add(entry.logicalId);
                continue;
            }
            if (!entry.dirtyPosition) continue;
            const node = await this._domain.getNode(entry.logicalId);
            if (node && node.containerId === container.containerId) dirtyPositionRows.push(entry);
        }
        if (dirtyPositionRows.length === 0) {
            if (orderedLogicalIds.length > 0 && typeof this._domain.applyExternalContainerOrder === 'function') {
                await this._domain.applyExternalContainerOrder(container.containerId, orderedLogicalIds);
            }
            await this._updateContainerOrderHash(container.containerId, currentHash);
            return;
        }
        if (this._settings.externalOrderImport !== 'nonconflicting') return;
        const idbOrder = await this._readContainerLogicalOrder(container.containerId);
        const idbSet = new Set(idbOrder);
        const dirtyIds = new Set(dirtyPositionRows.map(entry => entry.logicalId).filter(logicalId => idbSet.has(logicalId)));
        if (dirtyIds.size === 0) {
            if (orderedLogicalIds.length > 0 && typeof this._domain.applyExternalContainerOrder === 'function') {
                await this._domain.applyExternalContainerOrder(container.containerId, orderedLogicalIds);
            }
            await this._updateContainerOrderHash(container.containerId, currentHash);
            return;
        }
        const merged = this._planners.mergeOrderWithLocalIntents({
            bookmarkOrderLogicalIds: orderedLogicalIds,
            idbOrderLogicalIds: idbOrder,
            localPositionDirtyIds: dirtyIds,
            localDeletedIds: deletedIds
        });
        const realMerged = [];
        const seen = new Set();
        for (const logicalId of merged) {
            if (!idbSet.has(logicalId) || deletedIds.has(logicalId) || seen.has(logicalId)) continue;
            seen.add(logicalId);
            realMerged.push(logicalId);
        }
        if (realMerged.length > 0 && typeof this._domain.applyExternalContainerOrder === 'function') {
            await this._domain.applyExternalContainerOrder(container.containerId, realMerged);
        }
        await this._recordResolvedOrderMerge({
            containerId: container.containerId,
            bookmarkId: bookmarkContainerId,
            mergedLogicalIds: realMerged,
            externalBookmarkIds: currentIds
        });
        await this._updateContainerOrderHash(container.containerId, currentHash);
    }

    async _reconcileInboxCore() {
        if (!this._enabled || this._importInProgress) return;
        const pendingInboxWrites = this._inboxQueue;
        await pendingInboxWrites;
        await this._domain.materializePending();
        const rows = (await this._shadowStore.readAll('bookmarkInbox')).sort((left, right) => left.lastSeq - right.lastSeq);
        if (rows.length === 0) return;
        const containers = await this._shadowStore.readAll('shadowContainers');
        const containerFolderIds = new Set(containers.map(container => container.bookmarkContainerId));
        const removalRows = rows.filter(row => row.kind === 'node' && row.latestEventType === 'removed' && containerFolderIds.has(row.bookmarkId));
        const handledKeys = new Set();
        for (const row of removalRows) {
            if (!this._enabled) return;
            if (this._importInProgress) return;
            await this._reconcileContainerRemovalRow(row);
            await this._deleteInboxRowConditional(row.key, row.lastSeq);
            handledKeys.add(row.key);
        }
        for (const row of rows) {
            if (!this._enabled) return;
            if (this._importInProgress) return;
            if (handledKeys.has(row.key)) continue;
            if (row.kind === 'container') {
                await this._reconcileContainerRow(row);
            } else {
                await this._reconcileNodeRow(row);
            }
            await this._deleteInboxRowConditional(row.key, row.lastSeq);
        }
    }

    async _resolveAnchorForNode(node, folderId, ctx) {
        const exclude = new Set([node.logicalId]);
        let neighbor = await this._domain.getAdjacentInContainer(node.containerId, node.label, 'prev', exclude);
        while (neighbor) {
            const resolved = await this._anchorBookmarkInFolder(neighbor.logicalId, folderId);
            if (resolved.ok) return { anchorBookmarkId: resolved.bookmarkId, relation: 'after', anchorBookmark: resolved.bookmark };
            if (resolved.existsButWrongParent) ctx.divergedContainers?.add(node.containerId);
            exclude.add(neighbor.logicalId);
            neighbor = await this._domain.getAdjacentInContainer(node.containerId, neighbor.label, 'prev', exclude);
        }
        exclude.clear();
        exclude.add(node.logicalId);
        neighbor = await this._domain.getAdjacentInContainer(node.containerId, node.label, 'next', exclude);
        while (neighbor) {
            const resolved = await this._anchorBookmarkInFolder(neighbor.logicalId, folderId);
            if (resolved.ok) return { anchorBookmarkId: resolved.bookmarkId, relation: 'before', anchorBookmark: resolved.bookmark };
            exclude.add(neighbor.logicalId);
            neighbor = await this._domain.getAdjacentInContainer(node.containerId, neighbor.label, 'next', exclude);
        }
        return { anchorBookmarkId: null, relation: 'after', anchorBookmark: null };
    }

    /**
     * Resolves one pending shadow conflict. delete-logical requires explicit confirmed:true; restore-bookmark recreates
     * a new bookmark at the logical node's current position and persists its new shadow link; dismiss-keep-detached keeps
     * the logical record without a bookmark.
     */
    async resolveConflict(conflictId, choice, { confirmed = false } = {}) {
        return this._runExclusive(async () => {
            const conflict = await this._shadowStore.read('shadowConflicts', conflictId);
            if (!conflict) throw makeServiceError(`Conflict not found: ${conflictId}`, 'CONFLICT_NOT_FOUND');
            if (conflict.status === 'resolved') {
                return { conflictId, choice: conflict.resolution ?? choice, status: 'resolved', alreadyResolved: true };
            }
            if (choice === 'delete-logical') {
                if (confirmed !== true) throw makeServiceError('delete-logical requires confirmed: true', 'CONFIRMATION_REQUIRED');
                await this._domain.materializePending();
                const receipt = conflict.logicalId ? await this._domain.deleteNodes([conflict.logicalId]) : null;
                if (receipt && receipt.materialized && typeof receipt.materialized.then === 'function') await receipt.materialized;
                const existingLink = conflict.logicalId
                    ? await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', conflict.logicalId)
                    : null;
                const bookmarkIds = new Set([conflict.bookmarkId, existingLink?.bookmarkId].filter(Boolean));
                const now = this._clock();
                await this._shadowStore.runTransaction(['shadowLinks', 'exportOutbox', 'shadowConflicts'], 'readwrite', tx => {
                    for (const bookmarkId of bookmarkIds) tx.delete('shadowLinks', bookmarkId);
                    if (conflict.logicalId) tx.delete('exportOutbox', conflict.logicalId);
                    tx.put('shadowConflicts', { ...conflict, status: 'resolved', resolution: 'delete-logical', resolvedAt: now });
                });
                await this._refreshStatusCache();
                return { conflictId, choice, status: 'resolved' };
            }
            if (choice === 'dismiss-keep-detached') {
                const existingLink = conflict.logicalId
                    ? await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', conflict.logicalId)
                    : null;
                const bookmarkIds = new Set([conflict.bookmarkId, existingLink?.bookmarkId].filter(Boolean));
                const now = this._clock();
                await this._shadowStore.runTransaction(['shadowLinks', 'exportOutbox', 'shadowConflicts'], 'readwrite', tx => {
                    for (const bookmarkId of bookmarkIds) tx.delete('shadowLinks', bookmarkId);
                    if (conflict.logicalId) tx.delete('exportOutbox', conflict.logicalId);
                    tx.put('shadowConflicts', { ...conflict, status: 'resolved', resolution: 'dismiss-keep-detached', resolvedAt: now });
                });
                await this._refreshStatusCache();
                return { conflictId, choice, status: 'resolved' };
            }
            if (choice === 'restore-bookmark') {
                if (!this._enabled) throw makeServiceError('Cannot restore bookmark while bookmark shadow is disabled', 'SHADOW_DISABLED');
                await this._domain.materializePending();
                if (conflict.type === 'session-folder') {
                    const containers = await this._shadowStore.readAll('shadowContainers');
                    const container = containers.find(candidate => candidate.containerId === conflict.logicalId || candidate.bookmarkContainerId === conflict.bookmarkId);
                    if (!container) throw makeServiceError(`Container not found for conflict ${conflictId}`, 'CONTAINER_NOT_FOUND');
                    const ctx = this._makeContext();
                    const rootId = await this._getRootFolder(ctx);
                    const possibleGroup = await this._domain.getNode(container.containerId);
                    const title = possibleGroup && possibleGroup.kind === 'group'
                        ? formatGroupTitle(possibleGroup.name, possibleGroup.color)
                        : this._formatSessionTitle(await this._shadowStore.read('sessions', container.containerId));
                    const created = await this._gateway.create({ parentId: rootId, title });
                    const now = this._clock();
                    container.bookmarkContainerId = created.id;
                    container.status = 'ok';
                    container.baseOrderHash = await computeBookmarkOrderHash([]);
                    container.updatedAt = now;
                    await this._shadowStore.runTransaction(['shadowContainers', 'shadowConflicts'], 'readwrite', tx => {
                        tx.put('shadowContainers', container);
                        tx.put('shadowConflicts', { ...conflict, status: 'resolved', resolution: 'restore-bookmark', resolvedAt: now });
                    });
                    await this._refreshStatusCache();
                    return { conflictId, choice, status: 'resolved', bookmarkId: created.id };
                }
                const node = conflict.logicalId ? await this._domain.getNode(conflict.logicalId) : null;
                if (!node) throw makeServiceError(`Logical node not found for conflict ${conflictId}`, 'LOGICAL_NOT_FOUND');
                const ctx = this._makeContext();
                const folderId = await this._ensureContainerFolder(node.containerId, ctx);
                if (!folderId) throw makeServiceError('Container folder is unavailable for restore', 'CONTAINER_NOT_FOUND');
                const oldLink = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', node.logicalId);
                const oldConflictLink = conflict.bookmarkId ? await this._shadowStore.read('shadowLinks', conflict.bookmarkId) : null;
                const anchor = await this._resolveAnchorForNode(node, folderId, ctx);
                let created;
                if (node.kind === 'group') {
                    let existingContainer = await this._shadowStore.read('shadowContainers', node.logicalId);
                    let existingBookmark = null;
                    if (existingContainer?.bookmarkContainerId) {
                        try {
                            existingBookmark = await this._gateway.get(existingContainer.bookmarkContainerId);
                        } catch {
                            existingBookmark = null;
                        }
                    }
                    if (existingBookmark) {
                        created = existingBookmark;
                    } else {
                        let index;
                        if (anchor.anchorBookmarkId) {
                            const anchorNode = anchor.anchorBookmark ?? await this._gateway.get(anchor.anchorBookmarkId);
                            if (anchorNode.parentId !== folderId) throw new Error(`Anchor bookmark ${anchor.anchorBookmarkId} left target folder`);
                            index = anchor.relation === 'before' ? anchorNode.index : anchorNode.index + 1;
                        } else if (anchor.relation === 'before') {
                            index = 0;
                        }
                        const details = { parentId: folderId, title: formatGroupTitle(node.name, node.color) };
                        if (index !== undefined) details.index = index;
                        created = await this._gateway.create(details);
                    }
                } else {
                    let index;
                    if (anchor.anchorBookmarkId) {
                        const anchorNode = anchor.anchorBookmark ?? await this._gateway.get(anchor.anchorBookmarkId);
                        if (anchorNode.parentId !== folderId) throw new Error(`Anchor bookmark ${anchor.anchorBookmarkId} left target folder`);
                        index = anchor.relation === 'before' ? anchorNode.index : anchorNode.index + 1;
                    } else if (anchor.relation === 'before') {
                        index = 0;
                    }
                    const details = { parentId: folderId, title: node.title ?? '', url: node.url ?? '' };
                    if (index !== undefined) details.index = index;
                    created = await this._gateway.create(details);
                }
                const now = this._clock();
                const newLink = {
                    bookmarkId: created.id,
                    logicalId: node.logicalId,
                    kind: node.kind,
                    baseTitle: created.title ?? (node.kind === 'group' ? formatGroupTitle(node.name, node.color) : (node.title ?? '')),
                    baseUrl: node.kind === 'group' ? null : (created.url ?? node.url ?? null),
                    baseParentBookmarkId: created.parentId ?? folderId,
                    lastExportedRevision: node.revision ?? 0,
                    updatedAt: now
                };
                const existingContainer = node.kind === 'group' ? await this._shadowStore.read('shadowContainers', node.logicalId) : null;
                const containerRecord = node.kind === 'group' ? {
                    containerId: node.logicalId,
                    bookmarkContainerId: created.id,
                    baseOrderHash: existingContainer?.baseOrderHash ?? await computeBookmarkOrderHash([]),
                    status: 'ok',
                    updatedAt: now
                } : null;
                await this._shadowStore.runTransaction(['shadowLinks', 'shadowContainers', 'exportOutbox', 'shadowConflicts'], 'readwrite', tx => {
                    if (oldLink && oldLink.bookmarkId !== created.id) tx.delete('shadowLinks', oldLink.bookmarkId);
                    if (oldConflictLink && oldConflictLink.bookmarkId !== created.id) tx.delete('shadowLinks', oldConflictLink.bookmarkId);
                    tx.put('shadowLinks', newLink);
                    if (containerRecord) tx.put('shadowContainers', containerRecord);
                    tx.delete('exportOutbox', node.logicalId);
                    tx.put('shadowConflicts', { ...conflict, status: 'resolved', resolution: 'restore-bookmark', resolvedAt: now });
                });
                ctx.touched.add(node.containerId);
                await this._refreshTouchedContainerHashes(ctx);
                await this._refreshStatusCache();
                return { conflictId, choice, status: 'resolved', bookmarkId: created.id };
            }
            throw new RangeError(`Unsupported conflict resolution choice: ${choice}`);
        });
    }

    async dispose() {
        if (this._disposed) return;
        this._disposed = true;
        this._clearAllTimers();
        for (const unsubscribe of this._unsubscribers) {
            try {
                unsubscribe();
            } catch { /* listener removal is best effort during teardown */ }
        }
        this._unsubscribers = [];
        try {
            await this._inboxQueue;
        } catch { /* event persistence errors are already recorded */ }
    }
}

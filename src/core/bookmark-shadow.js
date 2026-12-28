// Smart Bookmark Shadow planners and the BookmarkShadowCoordinator service.
// The pure planner exports stay side-effect-free so conflict and ordering rules remain exhaustively testable without Chrome or IndexedDB.
// BookmarkShadowCoordinator composes those planners with an injected BookmarkGateway, ShadowDomainPort and shadow-table store; it never writes domain nodes/liveLinks directly.

import { formatGroupTitle, parseGroupTitle } from '../utils.js';
import { discoverBookmarkRootFolders, isTopLevelBookmarkFolderParent } from './bookmark-gateway.js';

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
// Unchanged ok container folders verified within this window are not re-queried with gateway.get on every flush;
// containers with dirty child creates/moves/content bypass the TTL cache and verify fresh in that pass.
const VERIFIED_FOLDER_TTL_MS = 5 * 60 * 1000;

const EXTERNAL_CONTENT_IMPORT_POLICIES = new Set(['unmounted-only', 'ignore', 'off']);
const EXTERNAL_ORDER_IMPORT_POLICIES = new Set(['nonconflicting', 'ignore', 'off']);
const EXTERNAL_DELETE_POLICIES = new Set(['confirm', 'ignore', 'retain', 'never', 'off']);
const EXTERNAL_LIVE_CHANGE_POLICIES = new Set(['never-auto-navigate']);

function validateBookmarkShadowSettings(settings) {
    if (typeof settings.enabled !== 'boolean') throw new TypeError('bookmarkShadow.enabled must be a boolean');
    for (const key of ['quietDelayMs', 'maxDelayMs', 'batchSize']) {
        if (typeof settings[key] !== 'number' || !Number.isFinite(settings[key]) || settings[key] < 0) {
            throw new TypeError(`bookmarkShadow.${key} must be a non-negative finite number`);
        }
    }
    if (!EXTERNAL_CONTENT_IMPORT_POLICIES.has(settings.externalContentImport)) {
        throw new TypeError(`Unsupported bookmarkShadow.externalContentImport policy: ${settings.externalContentImport}`);
    }
    if (!EXTERNAL_ORDER_IMPORT_POLICIES.has(settings.externalOrderImport)) {
        throw new TypeError(`Unsupported bookmarkShadow.externalOrderImport policy: ${settings.externalOrderImport}`);
    }
    if (!EXTERNAL_DELETE_POLICIES.has(settings.externalDeletePolicy)) {
        throw new TypeError(`Unsupported bookmarkShadow.externalDeletePolicy policy: ${settings.externalDeletePolicy}`);
    }
    if (!EXTERNAL_LIVE_CHANGE_POLICIES.has(settings.externalLiveChangePolicy)) {
        throw new TypeError(`Unsupported bookmarkShadow.externalLiveChangePolicy policy: ${settings.externalLiveChangePolicy}`);
    }
    if (typeof settings.importManualBookmarksInManagedFolders !== 'boolean') {
        throw new TypeError('bookmarkShadow.importManualBookmarksInManagedFolders must be a boolean');
    }
}

/**
 * Merges a partial settings object field-by-field over Section 10.1 defaults so upgrading never drops defaults.
 * Only known setting keys are copied and undefined values never erase an existing setting. Enum values are validated with TypeError so an unsupported policy never silently drops events.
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
    validateBookmarkShadowSettings(merged);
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
    return policy === 'ignore' || policy === 'off' || policy === 'never' || policy === 'disabled' || policy === 'manual';
}

function isIgnoreDeletePolicy(policy) {
    return policy === 'ignore' || policy === 'off' || policy === 'retain' || policy === 'never';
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

function makeServiceError(message, code, { retryable = false } = {}) {
    const error = new Error(message);
    error.code = code;
    if (retryable) error.retryable = true;
    return error;
}

function cloneJson(value) {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== 'object') return value;
    return structuredClone(value);
}

/** Tolerates stores that return either one record or a one-element array from getByIndex (production LogicalStore returns one). */
function normalizeSingleShadowRecord(value) {
    if (Array.isArray(value)) return value[0] ?? null;
    return value ?? null;
}

function isIgnoredDeletePolicy(policy) {
    return policy === 'ignore' || policy === 'retain' || policy === 'never' || policy === 'off';
}

function isIgnoredContentPolicy(policy) {
    return policy === 'ignore' || policy === 'off';
}

function isIgnoredOrderPolicy(policy) {
    return policy === 'ignore' || policy === 'off';
}

/** Internal cancellation marker used to unwind export/reconcile passes without recording them as failures. */
class BookmarkShadowCancellationError extends Error {
    constructor(message = 'Bookmark shadow pass was cancelled') {
        super(message);
        this.name = 'BookmarkShadowCancellationError';
        this.code = 'PASS_CANCELLED';
    }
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
        // Synchronous generation counters: event callbacks bump these before any async work so a pass can tell
        // whether a reorder (or any inbox change) arrived while it was awaiting Chrome bookmark calls or IndexedDB.
        this._inboxEventGeneration = 0;
        this._reorderGeneration = 0;
        this._lastAppliedOrderGeneration = 0;
        this._containerAppliedOrderGeneration = new Map();
        this._containerAppliedReorderSeq = new Map();
        this._passCounter = 0;
        this._activePasses = new Set();
        this._currentOwnWrites = [];
        this._disposePromise = null;
        this._quietTimer = null;
        this._maxTimer = null;
        this._inboxTimer = null;
        this._retryTimer = null;
        this._retryAttempt = 0;
        this._lastSuccessfulExportAt = null;
        this._lastError = null;
        this._rootFolderId = null;
        // In-memory TTL cache of last successful ok-folder verification per bookmarkContainerId:
        // bookmarkId -> { bookmark, verifiedAt } snapshots (preserving parentId for O(1) parent checks).
        // Cleared/invalidated on any failed verification, failed write, disable or re-enable so external bookmark
        // changes during a disabled period are never hidden behind a stale five-minute verification.
        this._verifiedFolderCache = new Map();
        this._conflictCounter = 0;
        this._statusCache = {
            pendingOutboxCount: 0,
            pendingInboxCount: 0,
            unresolvedConflictCount: 0,
            missingFolderCount: 0
        };
        // External maintenance fence (legacy bookmark migration writes shadowContainers/shadowLinks through BookmarkImporter).
        // While active or pending, no bookmark read/write or shadow bookkeeping operation may start; queued callers wait for
        // endExternalMaintenance() so the normal outbox/inbox pass runs afterward without observing half-imported mappings.
        this._maintenanceFence = null;
        this._flushRequestedDuringFence = false;
    }

    /** True while an external maintenance fence is pending or active. */
    _isMaintenanceFenced() {
        return Boolean(this._maintenanceFence);
    }

    /** Public read-only fence state so message handlers can return a retryable busy result instead of waiting indefinitely. */
    isMaintenanceFenced() {
        return this._isMaintenanceFenced();
    }

    /**
     * Starts serialized external maintenance (legacy bookmark import). Active passes are cancelled and timers cleared so no
     * bookmark write or mapping update can interleave with direct importer shadowContainers/shadowLinks writes; resolves
     * once previously queued operations have exited. New exclusive work queues behind endExternalMaintenance().
     */
    async beginExternalMaintenance(label = 'maintenance') {
        if (this._maintenanceFence) return;
        let release;
        const released = new Promise(resolve => { release = resolve; });
        const fence = { label, release, released, pending: true };
        this._maintenanceFence = fence;
        this._cancelActivePasses();
        this._clearAllTimers();
        const priorInbox = this._inboxQueue;
        // Capture the operation chain only for tasks queued before this fence. Tasks queued after the fence are chained
        // on new promises that await `released`, so awaiting the latest tail later would deadlock until release.
        const priorOperations = this._operationTail;
        await Promise.allSettled([priorOperations, priorInbox]);
        fence.pending = false;
    }

    /** Releases the external maintenance fence, allowing queued shadow operations and scheduled outbox reconciliation to run. */
    endExternalMaintenance() {
        const fence = this._maintenanceFence;
        if (!fence) return;
        this._maintenanceFence = null;
        fence.release();
        if (this._flushRequestedDuringFence) {
            this._flushRequestedDuringFence = false;
            if (this._initialized && this._enabled && !this._disposed) this.scheduleFlush();
        }
    }

    _newUuid() {
        if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
        this._conflictCounter++;
        return `conflict-${this._clock()}-${this._conflictCounter}`;
    }

    _runExclusive(task) {
        // Capture the fence at call time: callers queued after beginExternalMaintenance wait for release, while work
        // already queued before the fence is allowed to settle (cancelled passes exit at their next assertActive).
        const fence = this._maintenanceFence;
        const execute = async () => {
            if (fence) await fence.released;
            return task();
        };
        const run = this._operationTail.then(execute, execute);
        this._operationTail = run.catch(() => {});
        return run;
    }

    /**
     * Serial inbox task queue: every bookmarkInbox write, delete and reconciliation pass runs here exactly once at a time.
     * Event listeners only enqueue onto this queue (and bump synchronous generation counters); they never touch the store directly.
     */
    _enqueueInboxTask(task) {
        const run = this._inboxQueue.then(task, task);
        this._inboxQueue = run.catch(() => {});
        return run;
    }

    /** Executes the domain exclusive gate required around all exportOutbox reads-conditional-writes/deletes. */
    _runDomainExclusive(fn) {
        if (typeof this._domain.runExclusive !== 'function') {
            throw new Error('ShadowDomainPort.runExclusive is required for atomic outbox and shadow bookkeeping');
        }
        return this._domain.runExclusive(fn);
    }

    _beginPass(label = 'pass') {
        const token = { generation: ++this._passCounter, cancelled: false, label };
        this._activePasses.add(token);
        return token;
    }

    _endPass(token) {
        if (token) this._activePasses.delete(token);
    }

    _cancelActivePasses() {
        for (const token of this._activePasses) token.cancelled = true;
        this._activePasses.clear();
    }

    _isCancellation(error) {
        return error?.code === 'PASS_CANCELLED' || error instanceof BookmarkShadowCancellationError;
    }

    async _awaitInboxPersistence() {
        // Capture the current tail; awaiting it drains tasks accepted before or during the pass without spinning.
        const tail = this._inboxQueue;
        await tail;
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
        if (!this._enabled || this._disposed || this._isMaintenanceFenced()) return;
        this._clearRetryTimer();
        const delay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * (2 ** this._retryAttempt));
        this._retryAttempt = Math.min(this._retryAttempt + 1, 10);
        this._retryTimer = this._timers.setTimeout(() => {
            this._retryTimer = null;
            this.flushNow().catch(() => { /* flushNow records its own lastError */ });
        }, delay);
    }

    _scheduleInboxReconcile() {
        if (!this._enabled || this._disposed || this._importInProgress || this._isMaintenanceFenced()) return;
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

    /** Returns a plain, synchronous, non-thenable status snapshot from the last refreshed counters. */
    getStatus() {
        return this._statusObjectFromCache();
    }

    /** Refreshes counts from shadowStore and returns a plain status snapshot for callers/tests that want fresh counts. */
    async refreshStatus() {
        await this._refreshStatusCache();
        return this._statusObjectFromCache();
    }

    _subscribeAll() {
        const handlers = [
            ['onCreated', (bookmarkId, bookmark) => this._handleBookmarkEvent('created', bookmarkId, { bookmark })],
            ['onChanged', (bookmarkId, changeInfo) => this._handleBookmarkEvent('changed', bookmarkId, { changeInfo })],
            ['onMoved', (bookmarkId, moveInfo) => this._handleBookmarkEvent('moved', bookmarkId, { moveInfo })],
            ['onRemoved', (bookmarkId, removeInfo) => this._handleBookmarkEvent('removed', bookmarkId, { removeInfo })],
            ['onChildrenReordered', (parentId, reorderInfo) => this._handleBookmarkEvent('reordered', parentId, { reorderInfo })],
            ['onImportBegan', () => {
                if (!this._enabled || this._disposed) return;
                this._importInProgress = true;
                this._clearInboxTimer();
            }],
            ['onImportEnded', () => {
                // Always clear the import flag, even when disabled or disposed: a disable during a Chrome bookmark
                // import must not leave inbox reconciliation permanently suppressed after a later re-enable.
                this._importInProgress = false;
                if (!this._enabled || this._disposed) return;
                this._scheduleInboxReconcile();
            }]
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

    _isOwnBookmarkEvent(type, primaryId, payload) {
        const stack = this._currentOwnWrites;
        if (!stack || stack.length === 0) return false;
        const current = stack[stack.length - 1];
        if (type === 'created' && current.method === 'create') return true;
        if (type === 'changed' && current.method === 'update' && current.targetId === primaryId) return true;
        if (type === 'removed' && current.method === 'remove' && current.targetId === primaryId) return true;
        if (type === 'moved' && current.method === 'move' && current.targetId === primaryId) {
            const destination = current.details ?? {};
            const moveInfo = payload?.moveInfo ?? null;
            if (destination.parentId !== undefined && moveInfo && moveInfo.parentId !== destination.parentId) return false;
            if (moveInfo && destination.index !== undefined && Number.isFinite(moveInfo.oldIndex)) {
                const sameParent = moveInfo.oldParentId === undefined || moveInfo.oldParentId === moveInfo.parentId;
                const expectedFinal = sameParent && moveInfo.oldIndex < destination.index ? destination.index - 1 : destination.index;
                if (moveInfo.index !== expectedFinal) return false;
            }
            return true;
        }
        return false;
    }

    _handleBookmarkEvent(type, primaryId, payload) {
        if (!this._enabled || this._disposed || this._isMaintenanceFenced()) return;
        // Own bookmark writes echoed synchronously by Chrome are ignored, exactly like isOwnExport in the pure classifier,
        // so they cannot masquerade as external reorder events or self-trigger inbox reconciliation.
        if (this._isOwnBookmarkEvent(type, primaryId, payload)) return;
        const now = this._clock();
        // Reorder generations must advance synchronously in the event callback, before its IndexedDB write is queued,
        // otherwise an export pass could observe a stale generation and overwrite baseOrderHash while hiding the reorder.
        if (type === 'moved' || type === 'reordered') this._reorderGeneration++;
        this._inboxEventGeneration++;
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
        this._enqueueInboxTask(async () => {
            if (!this._enabled || this._disposed) return;
            try {
                await this._persistInboxEntries(rows);
            } catch (error) {
                this._lastError = error instanceof Error ? error.message : String(error);
            }
        });
        this._scheduleInboxReconcile();
    }

    async _persistInboxEntries(rows) {
        for (const incoming of rows) {
            // Do not write new inbox rows while disabled or disposed; rows already persisted stay for a later pass.
            if (!this._enabled || this._disposed) return;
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
        while (this._maintenanceFence) await this._maintenanceFence.released;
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
        // Validate/merge before mutating so an unsupported enum throws without changing live settings.
        const merged = mergeBookmarkShadowSettings(partial, this._settings);
        this._settings = merged;
        this._enabled = Boolean(merged.enabled);
        if (!this._enabled) {
            // Synchronously clear any import-in-progress latch along with timers and active passes so a later
            // re-enable never inherits a stale import state from a disable that happened mid-import.
            this._importInProgress = false;
            this._cancelActivePasses();
            this._clearAllTimers();
            this._clearVerifiedFolderCache();
        } else if (!wasEnabled) {
            this._clearVerifiedFolderCache();
            this.scheduleFlush();
        }
    }

    getSettings() {
        return { ...this._settings };
    }

    async setEnabled(enabled) {
        const next = Boolean(enabled);
        if (next && this._isMaintenanceFenced()) {
            throw makeServiceError('Bookmark Smart Shadow cannot be enabled while legacy bookmark import maintenance is active; retry after migration completes.', 'BOOKMARK_SHADOW_BUSY', { retryable: true });
        }
        this._settings.enabled = next;
        if (next === this._enabled) {
            if (!next) {
                this._importInProgress = false;
                this._cancelActivePasses();
                this._clearAllTimers();
                this._clearVerifiedFolderCache();
            }
            return;
        }
        if (!next) {
            // Synchronous cancellation before any await: active tokens are marked immediately and assertActive stops every next write.
            this._enabled = false;
            // Clear the import latch synchronously on disable; onImportEnded is not guaranteed to arrive while enabled.
            this._importInProgress = false;
            this._cancelActivePasses();
            this._clearAllTimers();
            // External bookmark moves/deletions during the disabled period must not sit hidden behind cached verification.
            this._clearVerifiedFolderCache();
            return;
        }
        this._enabled = true;
        // Re-enable performs a fresh verification of every mapped folder before exporting accumulated outbox work.
        this._clearVerifiedFolderCache();
        await this._runExclusive(async () => {
            await this._flushCore({ reconcileInbox: true });
        });
    }

    scheduleFlush() {
        if (!this._enabled || this._disposed) return;
        if (this._isMaintenanceFenced()) {
            // Remember that outbox work arrived while migration was writing its own shadow mappings; release schedules it.
            this._flushRequestedDuringFence = true;
            return;
        }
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
        if (this._isMaintenanceFenced()) {
            await this._refreshStatusCache();
            return this._statusObjectFromCache();
        }
        return this._runExclusive(() => this._flushCore({ reconcileInbox: true }));
    }

    async reconcileInboxNow() {
        if (this._isMaintenanceFenced()) {
            await this._refreshStatusCache();
            return this._statusObjectFromCache();
        }
        return this._runExclusive(async () => {
            if (!this._enabled || this._disposed) {
                await this._refreshStatusCache();
                return;
            }
            try {
                await this._reconcileInboxCore();
                await this._refreshStatusCache();
            } catch (error) {
                if (!this._isCancellation(error)) {
                    this._lastError = error instanceof Error ? error.message : String(error);
                    this._scheduleRetry();
                }
                await this._refreshStatusCache();
            }
        });
    }

    async _flushCore({ reconcileInbox = true } = {}) {
        if (!this._enabled || this._disposed || this._isMaintenanceFenced()) {
            await this._refreshStatusCache();
            return this._statusObjectFromCache();
        }
        this._clearFlushTimers();
        this._clearInboxTimer();
        try {
            await this._exportOutboxCore();
            if (reconcileInbox && !this._importInProgress) {
                if (!this._enabled || this._disposed) throw new BookmarkShadowCancellationError();
                await this._reconcileInboxCore();
            }
            if (!this._enabled || this._disposed) throw new BookmarkShadowCancellationError();
            this._lastSuccessfulExportAt = this._clock();
            this._lastError = null;
            this._resetBackoff();
            await this._persistStatusMeta();
        } catch (error) {
            if (!this._isCancellation(error)) {
                this._lastError = error instanceof Error ? error.message : String(error);
                this._scheduleRetry();
            }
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

    _makeContext({ token = null, label = 'export' } = {}) {
        const ownsToken = token === null;
        const passToken = token ?? this._beginPass(label);
        const ctx = {
            token: passToken,
            ownsToken,
            passGeneration: passToken.generation,
            writeCalls: 0,
            batchSize: Number.isFinite(this._settings.batchSize) && this._settings.batchSize > 0 ? Math.floor(this._settings.batchSize) : 100,
            completions: [],
            // Per-pass container cache: containerId -> { bookmark, verifiedAt } snapshots. Caching snapshots (not bare
            // bookmark IDs) lets _ensureContainerFolder re-check url/parentId in O(1) without extra gateway.get calls.
            containerFolderCache: new Map(),
            createdFolders: new Set(),
            missingContainers: new Set(),
            touched: new Set(),
            skipBaseHash: new Set(),
            resolvedOrderMergeContainers: new Set(),
            divergedContainers: new Set(),
            rootFolderId: null,
            // Shared per-pass folder verification cache: bookmarkContainerId -> BookmarkNode|null. Mirroring and export
            // both read/write this map so each mapped folder costs at most one gateway.get per pass.
            verifiedFolders: new Map(),
            // Container IDs (dirty item containers plus ancestor groups/sessions) whose folder verification must bypass
            // the cross-pass TTL cache so a vanished folder is detected and repaired in this pass.
            dirtyContainers: new Set(),
            // True when this pass has dirty outbox/container work or is an explicit repair pass: _getRootFolder then
            // bypasses the cross-pass TTL shortcut and live-verifies the root before any folder is resolved or written.
            forceVerifyRoot: false,
            preloadedNodes: null,
            mirrorRebuilt: false,
            startReorderGeneration: this._reorderGeneration,
            startInboxEventGeneration: this._inboxEventGeneration,
            cleanSuccess: false,
            isActive: () => !passToken.cancelled && !this._disposed && this._enabled,
            assertActive: () => {
                if (passToken.cancelled || this._disposed || !this._enabled) {
                    throw new BookmarkShadowCancellationError();
                }
            }
        };
        return ctx;
    }

    _endContext(ctx) {
        if (ctx?.ownsToken) this._endPass(ctx.token);
    }

    /** Single bookmark-write gate: assert before every write and account for batch yielding afterwards. */
    async _writeBookmark(ctx, method, ...args) {
        ctx.assertActive();
        const tracking = { method, targetId: args[0] ?? null, details: args[1] ?? null };
        this._currentOwnWrites.push(tracking);
        let result;
        try {
            result = await this._gateway[method](...args);
        } catch (error) {
            // A failed create/move/update may indicate a folder vanished mid-pass: invalidate cached verification so
            // the next retry/repair pass re-queries gateway.get instead of trusting stale ok metadata.
            this._invalidateVerifiedFoldersForFailedWrite(method, args, ctx);
            throw error;
        } finally {
            this._currentOwnWrites.pop();
        }
        await this._afterWrite(ctx);
        return result;
    }

    _invalidateVerifiedFolder(bookmarkId, ctx = null) {
        if (!bookmarkId) return;
        this._verifiedFolderCache.delete(bookmarkId);
        ctx?.verifiedFolders?.delete(bookmarkId);
        // Also drop any per-pass container cache snapshot referencing this folder so a cache hit can never revive
        // a folder whose verification was just invalidated (O(number of cached containers), rare invalidation path).
        if (ctx?.containerFolderCache) {
            for (const [containerId, entry] of ctx.containerFolderCache) {
                if (entry?.bookmark?.id === bookmarkId) ctx.containerFolderCache.delete(containerId);
            }
        }
    }

    /** Drops every cross-pass folder verification snapshot so external changes made while disabled are re-verified. */
    _clearVerifiedFolderCache() {
        this._verifiedFolderCache.clear();
    }

    /** Extracts a bookmark snapshot that preserves parentId from a cache entry; malformed or ID-only entries return null. */
    _folderSnapshotFromCache(entry) {
        if (!entry || typeof entry !== 'object') return null;
        const bookmark = entry.bookmark ?? null;
        if (!bookmark || typeof bookmark !== 'object' || typeof bookmark.id !== 'string' || bookmark.id.length === 0) return null;
        if (bookmark.url != null) return null;
        if (typeof bookmark.parentId !== 'string') return null;
        return bookmark;
    }

    /** Stores a verified folder snapshot in the per-pass container cache for O(1) in-memory parent verification. */
    _cacheContainerFolder(ctx, containerId, bookmark) {
        const snapshot = this._folderSnapshotFromCache({ bookmark });
        if (!snapshot) return;
        ctx.containerFolderCache.set(containerId, { bookmark: snapshot, verifiedAt: this._clock() });
    }

    _invalidateVerifiedFoldersForFailedWrite(method, args, ctx = null) {
        if (typeof args[0] === 'string' && (method === 'update' || method === 'remove' || method === 'removeTree')) {
            this._invalidateVerifiedFolder(args[0], ctx);
        }
        if (method === 'create' && args[0]?.parentId) {
            this._invalidateVerifiedFolder(args[0].parentId, ctx);
        }
        if (method === 'move' && args[1]?.parentId) {
            this._invalidateVerifiedFolder(args[1].parentId, ctx);
        }
    }

    /** Records a verified ok folder bookmark snapshot (with parentId) in this pass's shared map and the cross-pass TTL cache. */
    _rememberVerifiedFolder(bookmark, ctx = null) {
        if (!bookmark || !bookmark.id || bookmark.url != null || typeof bookmark.parentId !== 'string') return bookmark ?? null;
        this._verifiedFolderCache.set(bookmark.id, { bookmark, verifiedAt: this._clock() });
        ctx?.verifiedFolders?.set(bookmark.id, bookmark);
        return bookmark;
    }

    /**
     * Verifies a mapped container bookmark with at most one gateway.get per bookmarkContainerId per pass, reusing the
     * shared per-pass verifiedFolders map across mirroring and folder export. Still-valid ok folders verified within the
     * TTL window are reused across immediate flushes unless force is requested (dirty child work or explicit repair).
     */
    async _verifyFolderBookmark(bookmarkId, ctx = null, { force = false } = {}) {
        if (!bookmarkId) return null;
        if (ctx?.verifiedFolders?.has(bookmarkId)) return ctx.verifiedFolders.get(bookmarkId);
        if (!force) {
            const cached = this._verifiedFolderCache.get(bookmarkId);
            // Only trust a real snapshot carrying an id, null url and parentId; an ID-only/legacy entry is re-verified.
            const cachedBookmark = this._folderSnapshotFromCache(cached);
            if (cachedBookmark && cachedBookmark.id === bookmarkId && (this._clock() - cached.verifiedAt) < VERIFIED_FOLDER_TTL_MS) {
                ctx?.verifiedFolders?.set(bookmarkId, cachedBookmark);
                return cachedBookmark;
            }
            if (cached && !cachedBookmark) this._verifiedFolderCache.delete(bookmarkId);
        }
        let bookmark = null;
        try {
            bookmark = await this._gateway.get(bookmarkId);
        } catch {
            bookmark = null;
        }
        ctx?.assertActive?.();
        if (bookmark && bookmark.url == null) {
            this._rememberVerifiedFolder(bookmark, ctx);
        } else {
            this._invalidateVerifiedFolder(bookmarkId, ctx);
            ctx?.verifiedFolders?.set(bookmarkId, bookmark ?? null);
        }
        return bookmark;
    }

    /** Collects container IDs (and ancestor groups/sessions) of pending upsert rows that must verify folders fresh this pass. */
    async _collectDirtyExportContainers(rows, nodeCache = new Map()) {
        const containers = new Set();
        if (!Array.isArray(rows) || rows.length === 0) return containers;
        const loadNode = async logicalId => {
            if (nodeCache.has(logicalId)) return nodeCache.get(logicalId);
            const node = await this._domain.getNode(logicalId);
            nodeCache.set(logicalId, node ?? null);
            return node ?? null;
        };
        for (const row of rows) {
            if (!row || row.operation === 'delete') continue;
            const node = await loadNode(row.logicalId);
            if (!node) continue;
            // A group node's own folder is mapped under its logicalId container as well as living in its parent container.
            if (node.kind === 'group') containers.add(node.logicalId);
            let containerId = node.containerId ?? null;
            const seen = new Set();
            while (containerId && !seen.has(containerId)) {
                seen.add(containerId);
                containers.add(containerId);
                const containerNode = await loadNode(containerId);
                if (!containerNode || containerNode.kind !== 'group') break;
                containerId = containerNode.containerId ?? null;
            }
        }
        return containers;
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

    /**
     * Resolves the InfiniTabs root folder ID for this pass. Clean flushes may reuse the cross-pass TTL snapshot
     * (shape-validated as an ok folder directly under a top-level bookmark folder) so unchanged immediate flushes
     * perform zero gateway.get calls. Dirty export/repair passes set ctx.forceVerifyRoot or pass forceVerify so the
     * root is live-verified before mirroring/export: an externally deleted or moved root is then replaced under the
     * bookmarks bar in the same pass instead of accepting stale session-folder parent checks that would write into
     * the dead/moved tree. Existing legacy roots under Other Bookmarks (Chromium's default create parent) are adopted
     * rather than duplicated under the bookmarks bar.
     */
    async _getRootFolder(ctx, { forceVerify = false } = {}) {
        if (ctx.rootFolderId) return ctx.rootFolderId;
        const mustVerifyLive = forceVerify || ctx.forceVerifyRoot === true;
        const isValidRootFolder = node => Boolean(node) && node.url == null && isTopLevelBookmarkFolderParent(node.parentId);
        if (this._rootFolderId) {
            // Reuse the verified root snapshot within the TTL only for clean passes; checking url/parentId in memory
            // keeps clean immediate flushes at zero gateway.get calls while dirty passes always re-query the live root.
            const cached = this._verifiedFolderCache.get(this._rootFolderId);
            const cachedRoot = this._folderSnapshotFromCache(cached);
            if (!mustVerifyLive && cachedRoot && cachedRoot.id === this._rootFolderId && isValidRootFolder(cachedRoot)
                && (this._clock() - cached.verifiedAt) < VERIFIED_FOLDER_TTL_MS) {
                ctx.rootFolderId = this._rootFolderId;
                return ctx.rootFolderId;
            }
            try {
                const existing = await this._gateway.get(this._rootFolderId);
                if (isValidRootFolder(existing)) {
                    this._rememberVerifiedFolder(existing, ctx);
                    ctx.rootFolderId = this._rootFolderId;
                    return ctx.rootFolderId;
                }
            } catch { /* stale cached root; rediscover below */ }
            // Externally deleted or moved outside a top-level bookmark folder: invalidate every cached snapshot of the old root
            // before discovering/creating a replacement so no lookup later in this pass can revive the stale ID.
            this._invalidateVerifiedFolder(this._rootFolderId, ctx);
            this._rootFolderId = null;
        }
        const discovered = await discoverBookmarkRootFolders(this._gateway, {
            rootTitle: SHADOW_ROOT_TITLE,
            oldTitle: LEGACY_SHADOW_ROOT_TITLE
        });
        ctx.assertActive();
        let found = discovered.rootId
            ? discovered.candidates.find(candidate => candidate.id === discovered.rootId) ?? null
            : null;
        if (!found) {
            found = await this._writeBookmark(ctx, 'create', { parentId: '1', title: SHADOW_ROOT_TITLE });
        }
        this._rootFolderId = found.id;
        ctx.rootFolderId = found.id;
        this._rememberVerifiedFolder(found, ctx);
        try {
            await this._shadowStore.runTransaction(['meta'], 'readwrite', tx => {
                tx.put('meta', { key: 'rootBookmarkFolderId', value: found.id });
            });
        } catch { /* meta is diagnostic for injected stores */ }
        ctx.assertActive();
        return found.id;
    }

    /**
     * Ensures every persisted session has a mirrored bookmark subfolder and shadowContainers row when shadow is enabled.
     * This reads only the small sessions/shadowContainers metadata tables (bounded by window/session count, never nodes)
     * and lazily creates or reuses a folder under the InfiniTabs root. Intentional missing-folder/conflict mappings and
     * pending external removal inbox rows are left alone so deletion confirmation policy is preserved.
     */
    async _mirrorUnmappedSessionFolders(ctx) {
        const sessions = await this._shadowStore.readAll('sessions');
        if (!Array.isArray(sessions) || sessions.length === 0) return;
        const containers = await this._shadowStore.readAll('shadowContainers');
        const containerBySession = new Map(containers.map(container => [container.containerId, container]));
        const mappedBookmarkIds = new Set(containers.map(container => container.bookmarkContainerId).filter(Boolean));
        let rootFolderId = null;
        let rootChildren = null;
        let rootChildrenRootId = null;
        // Always delegate to _getRootFolder: it is O(1) once ctx.rootFolderId is resolved, and a repair rebuild later
        // in this loop can replace the root mid-pass, so a locally memoized stale root ID must never be reused.
        const ensureRootFolder = async () => {
            rootFolderId = await this._getRootFolder(ctx);
            return rootFolderId;
        };
        const ensureRootChildren = async () => {
            const rootId = await ensureRootFolder();
            if (rootChildren === null || rootChildrenRootId !== rootId) {
                rootChildren = [...await this._gateway.getChildren(rootId)];
                rootChildrenRootId = rootId;
                ctx.assertActive();
            }
            return rootChildren;
        };
        for (const session of sessions) {
            ctx.assertActive();
            const sessionId = session?.sessionId;
            if (!sessionId) continue;
            const existing = containerBySession.get(sessionId)
                ?? normalizeSingleShadowRecord(await this._shadowStore.read('shadowContainers', sessionId));
            if (existing && (existing.status !== 'ok' || !existing.bookmarkContainerId)) {
                // A missing-folder/conflict container is an intentional detached state; never auto-recreate it here.
                continue;
            }
            const mappedId = existing?.bookmarkContainerId ?? null;
            if (mappedId) {
                // Dirty child work bypasses the cross-pass TTL cache so a vanished or externally moved folder is detected now.
                const mapped = await this._verifyFolderBookmark(mappedId, ctx, { force: ctx.dirtyContainers?.has(sessionId) === true });
                ctx.assertActive();
                if (mapped && mapped.url == null) {
                    // A session folder is valid ONLY as a direct child of the resolved InfiniTabs root folder. Checking
                    // the snapshot's parentId in memory keeps clean flushes at zero gateway.get calls while catching an
                    // externally moved folder before any dirty child export can write into it.
                    const expectedRootFolderId = await ensureRootFolder();
                    ctx.assertActive();
                    if (mapped.parentId === expectedRootFolderId) {
                        // Cache the verified bookmark snapshot (including parentId), never an unverified bare ID.
                        this._cacheContainerFolder(ctx, sessionId, mapped);
                        continue;
                    }
                    // The folder exists but sits under a different parent (externally moved session subfolder):
                    // detach our shadow mappings without touching the moved bookmark subtree, then rebuild a fresh
                    // session mirror below under the expected root.
                    await this._detachFolderMappings(mappedId, sessionId);
                    this._invalidateVerifiedFolder(mappedId, ctx);
                    ctx.containerFolderCache.delete(sessionId);
                } else {
                    // If an external removal event is already queued for this folder, let inbox reconciliation raise the
                    // session-folder conflict instead of silently recreating the folder first.
                    let pendingRemoval = false;
                    try {
                        const inboxRow = await this._shadowStore.read('bookmarkInbox', `node:${mappedId}`);
                        pendingRemoval = Boolean(inboxRow && (inboxRow.latestEventType === 'removed' || inboxRow.dirtyRemove));
                    } catch {
                        pendingRemoval = false;
                    }
                    if (pendingRemoval) continue;
                }
                // A mapped ok folder vanished or was moved externally without our mapping following it (for example while
                // the coordinator was disabled or an event was missed). Rebuild the COMPLETE session mirror from current
                // domain state so nested groups/tabs receive fresh bookmarks and shadowLinks instead of overwriting only the
                // root folder mapping and leaving stale dead bookmarkIds behind for clean items that have no outbox row.
                const rebuiltRootId = await this._rebuildSessionMirrorFromDomain(sessionId, null, ctx);
                ctx.mirrorRebuilt = true;
                mappedBookmarkIds.add(rebuiltRootId);
                rootChildren = null;
                const rebuiltRoot = ctx.verifiedFolders?.get(rebuiltRootId)
                    ?? this._verifiedFolderCache.get(rebuiltRootId)?.bookmark
                    ?? null;
                if (rebuiltRoot) this._cacheContainerFolder(ctx, sessionId, rebuiltRoot);
                const rebuiltContainer = await this._shadowStore.read('shadowContainers', sessionId);
                if (rebuiltContainer) containerBySession.set(sessionId, rebuiltContainer);
                ctx.assertActive();
                continue;
            }
            const rootId = await ensureRootFolder();
            const title = this._formatSessionTitle(session);
            // Reuse an unclaimed existing folder with the expected title under the root (for example after mapping loss
            // or a stale bookmarkContainerId that no longer resolves) instead of creating duplicate session folders.
            const children = await ensureRootChildren();
            let folder = children.find(child => child.url == null && child.title === title && !mappedBookmarkIds.has(child.id)) ?? null;
            if (!folder) {
                folder = await this._writeBookmark(ctx, 'create', { parentId: rootId, title });
                mappedBookmarkIds.add(folder.id);
            }
            const now = this._clock();
            const record = {
                containerId: sessionId,
                bookmarkContainerId: folder.id,
                baseOrderHash: null,
                status: 'ok',
                updatedAt: now
            };
            await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
                tx.put('shadowContainers', record);
            });
            containerBySession.set(sessionId, record);
            mappedBookmarkIds.add(folder.id);
            // Newly created/reused folders were verified as direct children of the root, so the same pass may reuse them
            // and the cross-pass TTL cache can trust this mapping on immediate follow-up flushes.
            this._rememberVerifiedFolder(folder, ctx);
            this._cacheContainerFolder(ctx, sessionId, folder);
            ctx.assertActive();
        }
    }

    /**
     * Detaches a mapped folder bookmark and every descendant linked under it from shadowLinks/shadowContainers and
     * clears stale bookmarkIds on pending outbox rows while preserving seq/dirty flags. Runs under the domain
     * exclusive gate so direct repository commits cannot interleave with the shadow-bookkeeping cleanup. The external bookmarks
     * themselves are never touched; a later local export recreates coherent mappings under the logical parent.
     */
    async _detachFolderMappings(folderBookmarkId, rootLogicalId = null) {
        if (!folderBookmarkId) return;
        await this._runDomainExclusive(async () => {
            const links = await this._shadowStore.readAll('shadowLinks');
            const containers = await this._shadowStore.readAll('shadowContainers');
            const outboxRows = await this._shadowStore.readAll('exportOutbox');
            // Follow baseParentBookmarkId from the detached folder bookmarks through nested group folders. A map of
            // seen bookmark IDs keeps the scan idempotent even when links contain duplicates or stale entries.
            const folderBookmarkIds = new Set([folderBookmarkId]);
            const detachedLinks = [];
            const seenLinkBookmarkIds = new Set();
            const collectLink = link => {
                if (!link || seenLinkBookmarkIds.has(link.bookmarkId)) return false;
                seenLinkBookmarkIds.add(link.bookmarkId);
                detachedLinks.push(link);
                if (link.kind === 'group') folderBookmarkIds.add(link.bookmarkId);
                return true;
            };
            if (rootLogicalId) {
                const rootLink = links.find(link => link.logicalId === rootLogicalId || link.bookmarkId === folderBookmarkId);
                if (rootLink) collectLink(rootLink);
            }
            let grew = true;
            while (grew) {
                grew = false;
                for (const link of links) {
                    if (seenLinkBookmarkIds.has(link.bookmarkId)) continue;
                    if (!folderBookmarkIds.has(link.baseParentBookmarkId)) continue;
                    if (collectLink(link) && link.kind === 'group') grew = true;
                }
            }
            const detachedContainers = containers.filter(container => folderBookmarkIds.has(container.bookmarkContainerId)
                || (rootLogicalId && container.containerId === rootLogicalId));
            const detachedLogicalIds = new Set(detachedLinks.map(link => link.logicalId));
            if (rootLogicalId) detachedLogicalIds.add(rootLogicalId);
            const outboxUpdates = outboxRows
                .filter(row => detachedLogicalIds.has(row.logicalId) && row.bookmarkId != null)
                .map(row => ({ ...row, bookmarkId: null }));
            if (detachedLinks.length === 0 && detachedContainers.length === 0 && outboxUpdates.length === 0) return;
            await this._shadowStore.runTransaction(['shadowLinks', 'shadowContainers', 'exportOutbox'], 'readwrite', tx => {
                for (const link of detachedLinks) tx.delete('shadowLinks', link.bookmarkId);
                for (const container of detachedContainers) tx.delete('shadowContainers', container.containerId);
                for (const row of outboxUpdates) tx.put('exportOutbox', row);
            });
        });
    }

    async _ensureContainerFolder(containerId, ctx, { index = undefined } = {}) {
        if (ctx.missingContainers.has(containerId)) return null;
        let resolvedContainerNode = null;
        let loadedContainerNode = false;
        const loadContainerNode = async () => {
            if (!loadedContainerNode) {
                resolvedContainerNode = await this._domain.getNode(containerId);
                loadedContainerNode = true;
            }
            return resolvedContainerNode;
        };
        // Expected direct parent of this container's folder: the logical parent group folder for a group, or the
        // InfiniTabs root folder for a session root. Resolving the parent folder is itself cache-friendly.
        const resolveExpectedParentFolder = async containerNode => {
            if (containerNode && containerNode.kind === 'group') {
                return this._ensureContainerFolder(containerNode.containerId, ctx);
            }
            return this._getRootFolder(ctx);
        };
        // Per-pass cache hit: re-check the cached bookmark snapshot's url/parentId against the expected parent in memory
        // (zero gateway.get calls in the valid case). Never trust a bare ID or a snapshot whose parent moved externally.
        if (ctx.containerFolderCache.has(containerId)) {
            const containerNode = await loadContainerNode();
            const expectedParentFolderId = await resolveExpectedParentFolder(containerNode);
            if (!expectedParentFolderId) {
                ctx.missingContainers.add(containerId);
                return null;
            }
            const cachedEntry = ctx.containerFolderCache.get(containerId);
            const cachedBookmark = this._folderSnapshotFromCache(cachedEntry);
            if (cachedBookmark && cachedBookmark.parentId === expectedParentFolderId) {
                return cachedBookmark.id;
            }
            // Cache entry is ID-only, malformed, missing or under the wrong parent: invalidate and verify/repair below.
            ctx.containerFolderCache.delete(containerId);
            if (cachedEntry?.bookmark?.id) this._invalidateVerifiedFolder(cachedEntry.bookmark.id, ctx);
        }
        const existing = await this._shadowStore.read('shadowContainers', containerId);
        if (existing) {
            // A missing-folder container is intentional (dismissed conflict) and must never be exported into.
            if (existing.status !== 'ok' || !existing.bookmarkContainerId) {
                ctx.missingContainers.add(containerId);
                return null;
            }
            // Never trust a stale shadowContainers mapping: verify the folder still exists before returning it. The
            // shared per-pass map prevents mirror + export from calling gateway.get twice for the same container, while
            // dirty containers bypass the cross-pass TTL cache so a vanished folder is detected in this pass.
            const forceVerify = ctx.dirtyContainers?.has(containerId) === true;
            const mapped = await this._verifyFolderBookmark(existing.bookmarkContainerId, ctx, { force: forceVerify });
            const containerNode = await loadContainerNode();
            if (!mapped || mapped.url != null) {
                // Pending external removal keeps the conservative conflict path; a missed removal of a group folder is
                // repaired by detaching stale subtree mappings and recreating the folder under its logical parent below.
                let pendingRemoval = false;
                if (containerNode && containerNode.kind === 'group') {
                    try {
                        const inboxRow = await this._shadowStore.read('bookmarkInbox', `node:${existing.bookmarkContainerId}`);
                        pendingRemoval = Boolean(inboxRow && (inboxRow.latestEventType === 'removed' || inboxRow.dirtyRemove));
                    } catch {
                        pendingRemoval = false;
                    }
                }
                if (containerNode && containerNode.kind === 'group' && !pendingRemoval) {
                    await this._detachFolderMappings(existing.bookmarkContainerId, containerId);
                    this._invalidateVerifiedFolder(existing.bookmarkContainerId, ctx);
                } else {
                    const updated = { ...existing, status: 'missing-folder', updatedAt: this._clock() };
                    await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => tx.put('shadowContainers', updated));
                    ctx.missingContainers.add(containerId);
                    return null;
                }
            } else {
                // Verify the ancestor chain and compute the expected parent bookmark ID from the logical parent container
                // mapping: the shadow root folder for a session, the session subfolder for a root-level group, and the
                // parent group folder for a child group. A folder whose live parent differs was moved externally.
                const expectedParentFolderId = await resolveExpectedParentFolder(containerNode);
                if (!expectedParentFolderId) {
                    ctx.missingContainers.add(containerId);
                    return null;
                }
                if (mapped.parentId !== expectedParentFolderId) {
                    // Parent mismatch: treat the mapping as detached and rebuild a fresh folder under the correct logical
                    // parent on export (also detaching descendant links so children never write into the moved folder).
                    await this._detachFolderMappings(existing.bookmarkContainerId, containerId);
                    this._invalidateVerifiedFolder(existing.bookmarkContainerId, ctx);
                } else {
                    this._cacheContainerFolder(ctx, containerId, mapped);
                    return mapped.id;
                }
            }
        }
        const groupNode = await loadContainerNode();
        if (groupNode && groupNode.kind === 'group') {
            const existingLink = normalizeSingleShadowRecord(await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', containerId));
            let staleLinkedBookmarkId = null;
            if (existingLink) {
                const forceVerify = ctx.dirtyContainers?.has(containerId) === true;
                const linkedBookmark = await this._verifyFolderBookmark(existingLink.bookmarkId, ctx, { force: forceVerify });
                if (linkedBookmark && linkedBookmark.url == null) {
                    const parentFolderId = await this._ensureContainerFolder(groupNode.containerId, ctx);
                    if (!parentFolderId) {
                        ctx.missingContainers.add(containerId);
                        return null;
                    }
                    if (linkedBookmark.parentId === parentFolderId) {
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
                        this._rememberVerifiedFolder(linkedBookmark, ctx);
                        this._cacheContainerFolder(ctx, containerId, linkedBookmark);
                        ctx.touched.add(containerId);
                        return existingLink.bookmarkId;
                    }
                    // The linked group folder exists but sits under the wrong parent: detach its subtree mappings and
                    // recreate the folder under the correct logical parent instead of exporting into the moved folder.
                    await this._detachFolderMappings(linkedBookmark.id, containerId);
                    this._invalidateVerifiedFolder(linkedBookmark.id, ctx);
                } else {
                    staleLinkedBookmarkId = existingLink.bookmarkId;
                }
            }
            const parentFolderId = await this._ensureContainerFolder(groupNode.containerId, ctx);
            if (!parentFolderId) {
                ctx.missingContainers.add(containerId);
                return null;
            }
            const title = formatGroupTitle(groupNode.name, groupNode.color);
            const details = { parentId: parentFolderId, title };
            if (index !== undefined && index !== null) details.index = index;
            const created = await this._writeBookmark(ctx, 'create', details);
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
                if (staleLinkedBookmarkId && staleLinkedBookmarkId !== created.id) tx.delete('shadowLinks', staleLinkedBookmarkId);
                tx.put('shadowLinks', link);
                tx.put('shadowContainers', containerRecord);
            });
            this._rememberVerifiedFolder(created, ctx);
            this._cacheContainerFolder(ctx, containerId, created);
            ctx.createdFolders.add(containerId);
            ctx.touched.add(containerId);
            // Persist the mapping for a finished create even if disable arrived during the awaited bookmark call.
            ctx.assertActive();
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
        const details = { parentId: rootId, title };
        if (index !== undefined && index !== null) details.index = index;
        const created = await this._writeBookmark(ctx, 'create', details);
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
        this._rememberVerifiedFolder(created, ctx);
        this._cacheContainerFolder(ctx, containerId, created);
        ctx.createdFolders.add(containerId);
        ctx.touched.add(containerId);
        ctx.assertActive();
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

    async _loadItemState(item, expectedParentBookmarkId = null, ctx = null) {
        const { row, logicalId } = item;
        let link = normalizeSingleShadowRecord(await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', logicalId));
        let bookmarkId = link?.bookmarkId ?? null;
        if (!bookmarkId && row.bookmarkId) {
            // Ownership guard for stale/reused outbox bookmarkIds: before an upsert/move may write through row.bookmarkId,
            // verify shadowLinks[row.bookmarkId]. A bookmark now mapped to a different live logical node (for example
            // after forceNewSession/takeover re-import) must never be modified or moved via this stale fallback ID; treat
            // row.bookmarkId as null so export creates a fresh bookmark for this logical item instead.
            const owner = normalizeSingleShadowRecord(await this._shadowStore.read('shadowLinks', row.bookmarkId));
            if (!owner || owner.logicalId === logicalId) bookmarkId = row.bookmarkId;
        }
        let currentBookmark = null;
        if (bookmarkId) {
            try {
                currentBookmark = await this._gateway.get(bookmarkId);
            } catch {
                currentBookmark = null;
                // Missing bookmark invalidates any cached folder verification for that ID so a later repair re-queries it.
                this._invalidateVerifiedFolder(bookmarkId, ctx);
            }
        }
        // A stale in-memory outbox row can still carry a bookmarkId whose shadow link was detached during this pass
        // (for example after a moved group folder was rebuilt under its logical parent). Never treat a fallback
        // row bookmark living outside the expected target folder as our mapped bookmark; create/claim a fresh one.
        if (!link && currentBookmark && expectedParentBookmarkId && currentBookmark.parentId !== expectedParentBookmarkId) {
            currentBookmark = null;
            bookmarkId = null;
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

    /** Reads the committed domain node after an external metadata import so callers can persist its fresh revision. */
    async _revisionAfterMetadataImport(logicalId, previousRevision) {
        const refreshedNode = await this._domain.getNode(logicalId);
        return refreshedNode?.revision ?? previousRevision;
    }

    /**
     * Applies local dirty content with a three-way comparison against shadowLinks base and the live bookmark.
     * Conflict records are written BEFORE an IDB-wins update so an external value is never silently lost.
     * Returns the resulting bookmark plus the base content that a completion may commit for this pass.
     */
    async _applyContentToExistingItem(item, state, ctx) {
        if (!state.bookmarkId || !state.currentBookmark) {
            return { bookmark: state.currentBookmark, contentBase: null, verifiedDesired: false };
        }
        const { node, logicalId } = item;
        const link = state.link ?? await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', logicalId);
        const desired = this._desiredContent(node);
        const current = {
            title: state.currentBookmark.title ?? '',
            url: node.kind === 'group' ? null : (state.currentBookmark.url ?? null)
        };
        if (sameContent(desired, current)) {
            // Already equal (verified in this pass): base may safely advance to the desired content.
            return { bookmark: state.currentBookmark, contentBase: desired, verifiedDesired: true };
        }
        const base = {
            title: link?.baseTitle ?? desired.title,
            url: node.kind === 'group' ? null : (link?.baseUrl ?? desired.url ?? null)
        };
        const decision = threeWayContentDecision({ base, idb: desired, bookmark: current });
        const writeDesired = async () => {
            const changes = {};
            if (current.title !== desired.title) changes.title = desired.title;
            if (node.kind === 'tab' && desired.url !== null && current.url !== desired.url) changes.url = desired.url;
            if (Object.keys(changes).length === 0) return state.currentBookmark;
            const updated = await this._writeBookmark(ctx, 'update', state.bookmarkId, changes);
            // Check cancellation immediately after the awaited write before deciding any further write.
            ctx.assertActive();
            return updated;
        };
        if (decision === 'export-local') {
            const updated = await writeDesired();
            return { bookmark: updated, contentBase: desired, verifiedDesired: true };
        }
        if (decision === 'converged' || decision === 'none') {
            return { bookmark: state.currentBookmark, contentBase: desired, verifiedDesired: true };
        }
        if (decision === 'conflict') {
            // Preserve external B in shadowConflicts BEFORE the IDB-wins local C write overwrites the bookmark.
            await this._upsertPendingConflict({
                type: 'content',
                logicalId,
                bookmarkId: state.bookmarkId,
                localSnapshot: { title: desired.title, url: desired.url, localValue: desired },
                externalSnapshot: { title: current.title, url: current.url, externalValue: current },
                baseSnapshot: { title: base.title, url: base.url, base },
                extra: { base, localValue: desired, externalValue: current }
            });
            const updated = await writeDesired();
            return { bookmark: updated, contentBase: desired, verifiedDesired: true };
        }
        // decision === 'import-external': only the bookmark differs from base; local desired equals base.
        const policy = this._settings.externalContentImport;
        if (isIgnoredContentPolicy(policy)) {
            // Intentionally ignore external content while acknowledging the external value as the new base.
            return { bookmark: state.currentBookmark, contentBase: current, verifiedDesired: false };
        }
        const liveLinks = node.kind === 'group' ? [] : await this._domain.getLiveLinksForLogical(logicalId);
        const isLive = Array.isArray(liveLinks) && liveLinks.length > 0;
        if (isLive) {
            await this._upsertPendingConflict({
                type: 'content',
                logicalId,
                bookmarkId: state.bookmarkId,
                localSnapshot: { title: node.title ?? '', url: node.url ?? null, live: true, localValue: desired },
                externalSnapshot: { title: current.title, url: current.url, externalValue: current },
                baseSnapshot: { title: base.title, url: base.url, base },
                extra: { base, localValue: desired, externalValue: current }
            });
            return { bookmark: state.currentBookmark, contentBase: current, verifiedDesired: false };
        }
        // Unmounted: import the external bookmark content through the import-origin domain method and skip local overwrite.
        if (node.kind === 'group') {
            const parsed = parseGroupTitle(current.title ?? '');
            await this._domain.applyExternalGroupMetadata(logicalId, { name: parsed.name, color: parsed.color });
            const lastExportedRevision = await this._revisionAfterMetadataImport(logicalId, node.revision ?? item.row.revision ?? 0);
            return { bookmark: state.currentBookmark, contentBase: { title: current.title ?? '', url: null }, verifiedDesired: true, lastExportedRevision };
        }
        await this._domain.applyExternalTabMetadata(logicalId, {
            title: current.title ?? '',
            url: current.url ?? node.url ?? ''
        });
        const lastExportedRevision = await this._revisionAfterMetadataImport(logicalId, node.revision ?? item.row.revision ?? 0);
        return { bookmark: state.currentBookmark, contentBase: { title: current.title ?? '', url: current.url ?? null }, verifiedDesired: true, lastExportedRevision };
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
                if (child.url != null || (child.title ?? '') !== desired.title) continue;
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
        let state = await this._loadItemState(item, folderId ?? null, ctx);
        if (state.bookmarkId && state.currentBookmark) return state;
        if (node.kind === 'group') {
            const hadFolder = ctx.createdFolders.has(logicalId);
            const groupFolderId = await this._ensureContainerFolder(logicalId, ctx, { index });
            if (!groupFolderId) return null;
            const createdNow = ctx.createdFolders.has(logicalId) && !hadFolder;
            const link = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', logicalId);
            if (link) {
                let bookmark = null;
                try {
                    bookmark = await this._gateway.get(link.bookmarkId);
                } catch {
                    bookmark = null;
                }
                if (bookmark) {
                    return {
                        bookmarkId: bookmark.id,
                        currentBookmark: bookmark,
                        link,
                        oldBookmarkIdForCleanup: state.oldBookmarkIdForCleanup,
                        newlyCreated: createdNow,
                        folderCreatedWithIndex: createdNow && index !== undefined && index !== null
                    };
                }
            }
        }
        if (!skipClaim) {
            const claimed = await this._claimRecoveredBookmark(node, folderId);
            if (claimed) {
                const link = await this._persistNewShadowLink(node, claimed, { replaceBookmarkId: state.oldBookmarkIdForCleanup });
                return {
                    bookmarkId: claimed.id,
                    currentBookmark: claimed,
                    link,
                    oldBookmarkIdForCleanup: state.oldBookmarkIdForCleanup,
                    newlyCreated: true
                };
            }
        }
        const desired = this._desiredContent(node);
        const details = { parentId: folderId, title: desired.title };
        if (node.kind === 'tab') details.url = desired.url ?? node.url ?? '';
        if (index !== undefined && index !== null) details.index = index;
        const created = await this._writeBookmark(ctx, 'create', details);
        const link = await this._persistNewShadowLink(node, created, { replaceBookmarkId: state.oldBookmarkIdForCleanup });
        // Persist mapping before the completion/outbox ack can run; creation result is verified even if disabled mid-write.
        ctx.assertActive();
        return {
            bookmarkId: created.id,
            currentBookmark: created,
            link,
            oldBookmarkIdForCleanup: state.oldBookmarkIdForCleanup,
            newlyCreated: true
        };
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
        // No arbitrary 16-hop cut: walk the container neighbours until a mapped anchor is found or the container ends.
        while (neighbor) {
            ctx.assertActive();
            const resolved = await this._anchorBookmarkInFolder(neighbor.logicalId, folderId, bookmarkId);
            if (resolved.ok) {
                return {
                    anchorBookmarkId: resolved.bookmarkId,
                    relation: direction === 'next' ? 'before' : 'after',
                    anchorBookmark: resolved.bookmark
                };
            }
            if (resolved.existsButWrongParent) ctx.divergedContainers.add(containerId);
            exclude.add(neighbor.logicalId);
            neighbor = await this._domain.getAdjacentInContainer(containerId, neighbor.label, direction, exclude);
        }
        return { anchorBookmarkId: null, relation: relation === 'before' ? 'before' : 'after' };
    }

    async _computeCreateIndex(ctx, anchor, folderId) {
        if (!anchor.anchorBookmarkId) return anchor.relation === 'before' ? 0 : undefined;
        const anchorNode = anchor.anchorBookmark ?? await this._gateway.get(anchor.anchorBookmarkId);
        ctx.assertActive();
        if (anchorNode.parentId !== folderId) throw new Error(`Anchor bookmark ${anchor.anchorBookmarkId} left target folder ${folderId}`);
        return anchor.relation === 'before' ? anchorNode.index : anchorNode.index + 1;
    }

    async _computeRequestedIndex(currentBookmark, anchor, folderId, ctx = null) {
        const targetChildren = await this._gateway.getChildren(folderId);
        if (ctx) ctx.assertActive();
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
        if (ctx) ctx.assertActive();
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
        const requestedIndex = await this._computeRequestedIndex(state.currentBookmark, anchor, item.folderId, ctx);
        const moved = await this._writeBookmark(ctx, 'move', state.bookmarkId, { parentId: item.folderId, index: requestedIndex });
        ctx.assertActive();
        return moved;
    }

    async _processFastItem(item, ctx) {
        const { row, node, containerId, folderId } = item;
        ctx.assertActive();
        ctx.touched.add(containerId);
        if (node.kind === 'group') {
            // Review minor: a group item itself may be edited (renamed/recolored) while its folder was externally moved
            // away from the expected logical parent. Detach the stale mappings before any content/position processing so
            // a local rename never rewrites the externally moved folder and a fresh folder is created under the parent.
            const groupLink = normalizeSingleShadowRecord(await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', node.logicalId));
            if (groupLink?.bookmarkId) {
                const mappedFolder = await this._verifyFolderBookmark(groupLink.bookmarkId, ctx, {
                    force: ctx.dirtyContainers?.has(node.logicalId) === true
                });
                ctx.assertActive();
                if (mappedFolder && mappedFolder.url == null && mappedFolder.parentId !== folderId) {
                    await this._detachFolderMappings(groupLink.bookmarkId, node.logicalId);
                    this._invalidateVerifiedFolder(groupLink.bookmarkId, ctx);
                    ctx.containerFolderCache.delete(node.logicalId);
                }
            }
        }
        const needsPosition = Boolean(row.dirtyPosition) || row.bookmarkId === null;
        let state = await this._loadItemState(item, folderId, ctx);
        const previousLink = state.link ?? null;
        let contentBase = null;
        let contentVerified = false;
        let contentRevision = null;
        const hasContentDirty = Boolean(row.dirtyContent || row.dirtyGroupMeta || row.bookmarkId === null);
        if (state.bookmarkId && state.currentBookmark && hasContentDirty) {
            ctx.assertActive();
            const result = await this._applyContentToExistingItem(item, state, ctx);
            state.currentBookmark = result.bookmark;
            contentBase = result.contentBase;
            contentVerified = result.verifiedDesired;
            contentRevision = result.lastExportedRevision ?? null;
        }
        let newlyCreated = false;
        if (!state.bookmarkId || !state.currentBookmark) {
            const anchor = await this._resolveFastAnchor(item, ctx);
            ctx.assertActive();
            if (node.kind === 'group') {
                const index = await this._computeCreateIndex(ctx, anchor, folderId);
                state = await this._createItemBookmark(item, ctx, { index });
                if (!state) return;
                newlyCreated = Boolean(state.newlyCreated);
                if (!state.folderCreatedWithIndex) {
                    ctx.assertActive();
                    state.currentBookmark = await this._positionExistingItem(item, state, anchor, ctx);
                }
            } else {
                const claimed = await this._claimRecoveredBookmark(node, folderId);
                ctx.assertActive();
                if (claimed) {
                    const link = await this._persistNewShadowLink(node, claimed, { replaceBookmarkId: state.oldBookmarkIdForCleanup });
                    state = { bookmarkId: claimed.id, currentBookmark: claimed, link, oldBookmarkIdForCleanup: state.oldBookmarkIdForCleanup };
                    newlyCreated = true;
                    ctx.assertActive();
                    state.currentBookmark = await this._positionExistingItem(item, state, anchor, ctx);
                } else {
                    const index = await this._computeCreateIndex(ctx, anchor, folderId);
                    state = await this._createItemBookmark(item, ctx, { index, skipClaim: true });
                    if (!state) return;
                    newlyCreated = Boolean(state.newlyCreated);
                }
            }
        } else if (needsPosition) {
            const anchor = await this._resolveFastAnchor(item, ctx);
            ctx.assertActive();
            state.currentBookmark = await this._positionExistingItem(item, state, anchor, ctx);
        }
        ctx.assertActive();
        const desired = this._desiredContent(node);
        const bookmark = state.currentBookmark;
        let baseTitle;
        let baseUrl;
        if (newlyCreated) {
            // Created bookmark content is node-desired content.
            baseTitle = bookmark?.title ?? desired.title;
            baseUrl = node.kind === 'group' ? null : (bookmark?.url ?? desired.url ?? null);
        } else if (contentBase) {
            // Content was written, verified equal to desired, or externally imported/acknowledged in this pass.
            baseTitle = contentBase.title;
            baseUrl = node.kind === 'group' ? null : (contentBase.url ?? null);
        } else if (previousLink) {
            // Position-only or no content write: NEVER promote an unverified external bookmark title/url into base.
            baseTitle = previousLink.baseTitle;
            baseUrl = node.kind === 'group' ? null : (previousLink.baseUrl ?? null);
        } else {
            baseTitle = desired.title;
            baseUrl = desired.url;
        }
        ctx.completions.push({
            row,
            logicalId: row.logicalId,
            bookmarkId: state.bookmarkId,
            kind: node.kind,
            baseTitle,
            baseUrl,
            // Never blindly promote bookmark.parentId when it differs from the expected logical folder; the export
            // target is the authoritative parent for completion bookkeeping.
            baseParentBookmarkId: folderId ?? bookmark?.parentId ?? '',
            lastExportedRevision: contentRevision ?? node.revision ?? row.revision ?? 0,
            contentVerified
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

    /** Batches getNodesByIds (max 500 per call) and keeps only IDs that really belong to containerId. */
    async _filterContainerLogicalIds(containerId, ids) {
        const filtered = [];
        for (let offset = 0; offset < ids.length; offset += 500) {
            const slice = ids.slice(offset, offset + 500);
            const nodes = await this._domain.getNodesByIds(slice);
            const byId = new Map((Array.isArray(nodes) ? nodes : []).map(node => [node.logicalId, node]));
            for (const logicalId of slice) {
                const node = byId.get(logicalId);
                if (node && node.containerId === containerId) filtered.push(logicalId);
            }
        }
        return filtered;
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
        ctx.assertActive();
        ctx.touched.add(containerId);
        const states = new Map();
        const contentByLogicalId = new Map();
        const contentRevisionByLogicalId = new Map();
        for (const item of items) {
            ctx.assertActive();
            let state = await this._loadItemState(item, folderId, ctx);
            let contentBase = null;
            const hasContentDirty = Boolean(item.row.dirtyContent || item.row.dirtyGroupMeta || item.row.bookmarkId === null);
            if (state.bookmarkId && state.currentBookmark) {
                if (hasContentDirty) {
                    const result = await this._applyContentToExistingItem(item, state, ctx);
                    state.currentBookmark = result.bookmark;
                    contentBase = result.contentBase;
                    if (result.lastExportedRevision !== undefined) contentRevisionByLogicalId.set(item.logicalId, result.lastExportedRevision);
                }
            } else {
                state = await this._createItemBookmark(item, ctx, {});
                if (!state) continue;
            }
            states.set(item.logicalId, state);
            if (contentBase) contentByLogicalId.set(item.logicalId, contentBase);
        }
        ctx.assertActive();
        const children = await this._gateway.getChildren(folderId);
        ctx.assertActive();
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
            const owned = await this._filterContainerLogicalIds(containerId, realMerged);
            const generationAtApply = this._reorderGeneration;
            const inboxRow = await this._shadowStore.read('bookmarkInbox', `container:${containerBookmarkId}`);
            if (owned.length > 0) await this._domain.applyExternalContainerOrder(containerId, owned);
            ctx.resolvedOrderMergeContainers.add(containerId);
            this._lastAppliedOrderGeneration = generationAtApply;
            this._containerAppliedOrderGeneration.set(containerId, generationAtApply);
            if (Number.isFinite(inboxRow?.lastSeq)) this._containerAppliedReorderSeq.set(containerId, inboxRow.lastSeq);
        }
        ctx.assertActive();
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
            ctx.assertActive();
            await this._writeBookmark(ctx, 'move', move.id, { parentId: folderId, index: move.index });
            ctx.assertActive();
        }
        for (const item of items) {
            ctx.assertActive();
            const state = states.get(item.logicalId);
            if (!state || !state.bookmarkId) continue;
            const desiredContent = this._desiredContent(item.node);
            const previousLink = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', item.logicalId);
            const contentBase = contentByLogicalId.get(item.logicalId);
            let baseTitle;
            let baseUrl;
            if (state.newlyCreated) {
                baseTitle = state.currentBookmark?.title ?? desiredContent.title;
                baseUrl = item.node.kind === 'group' ? null : (state.currentBookmark?.url ?? desiredContent.url ?? null);
            } else if (contentBase) {
                baseTitle = contentBase.title;
                baseUrl = item.node.kind === 'group' ? null : (contentBase.url ?? null);
            } else if (previousLink) {
                baseTitle = previousLink.baseTitle;
                baseUrl = item.node.kind === 'group' ? null : (previousLink.baseUrl ?? null);
            } else {
                baseTitle = desiredContent.title;
                baseUrl = desiredContent.url;
            }
            ctx.completions.push({
                row: item.row,
                logicalId: item.logicalId,
                bookmarkId: state.bookmarkId,
                kind: item.node.kind,
                baseTitle,
                baseUrl,
                baseParentBookmarkId: folderId,
                lastExportedRevision: contentRevisionByLogicalId.get(item.logicalId) ?? item.node.revision ?? item.row.revision ?? 0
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

    /**
     * C-INT defense: acknowledges only the exact stale delete outbox row (conditional on seq) inside the domain
     * exclusive gate; no bookmark is touched and the new logical node's mapping stays intact.
     */
    async _ackStaleDeleteRow(row) {
        await this._runDomainExclusive(async () => {
            const current = await this._shadowStore.read('exportOutbox', row.logicalId);
            if (!current || current.seq !== row.seq) return;
            await this._shadowStore.runTransaction(['exportOutbox'], 'readwrite', tx => {
                tx.delete('exportOutbox', row.logicalId);
            });
        });
    }

    async _processDeleteRow(row, ctx) {
        ctx.assertActive();
        const logicalId = row.logicalId;
        const linkByLogical = normalizeSingleShadowRecord(await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', logicalId));
        const linkByBookmark = row.bookmarkId
            ? normalizeSingleShadowRecord(await this._shadowStore.read('shadowLinks', row.bookmarkId))
            : null;
        // C-INT defense in depth: a tombstone's bookmarkId may have been re-imported or re-mapped to a different live
        // logical node before this delete row drains. Such a row is stale: acknowledge only its exact outbox row and
        // never call gateway.remove on the reassigned bookmark or strip the new logical node's shadowLinks mapping.
        if (row.bookmarkId && linkByBookmark && linkByBookmark.logicalId !== logicalId) {
            await this._ackStaleDeleteRow(row);
            return;
        }
        // Prefer the logical node's current mapping (for example when its bookmark was replaced); otherwise fall back
        // to the tombstone bookmarkId only when no other logical node owns that bookmark.
        let link = linkByLogical ?? (linkByBookmark && linkByBookmark.logicalId === logicalId ? linkByBookmark : null);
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
        ctx.assertActive();
        if (!bookmark) {
            const containerId = link?.kind === 'group' ? link.logicalId : null;
            ctx.completions.push({ row, logicalId, bookmarkId, deleteLink: true, deleteContainerId: containerId });
            return;
        }
        const isGroup = bookmark.url == null || link?.kind === 'group' || row.nodeKind === 'group';
        if (isGroup) {
            const parentId = bookmark.parentId ?? row.tombstone?.parentBookmarkId ?? null;
            try {
                if (!parentId) throw new Error(`Group folder ${bookmarkId} has no surviving parent folder`);
                const children = await this._gateway.getChildren(bookmarkId);
                ctx.assertActive();
                if (children.length > 0) {
                    const parentChildren = await this._gateway.getChildren(parentId);
                    ctx.assertActive();
                    let insertIndex = parentChildren.length;
                    for (const child of children) {
                        ctx.assertActive();
                        await this._writeBookmark(ctx, 'move', child.id, { parentId, index: insertIndex });
                        ctx.assertActive();
                        insertIndex++;
                    }
                }
                const remaining = await this._gateway.getChildren(bookmarkId);
                ctx.assertActive();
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
                await this._writeBookmark(ctx, 'remove', bookmarkId);
                ctx.assertActive();
                ctx.completions.push({
                    row,
                    logicalId,
                    bookmarkId,
                    deleteLink: true,
                    deleteContainerId: link?.logicalId ?? logicalId
                });
                await this._markTouchedByFolder(parentId, ctx);
            } catch (error) {
                if (this._isCancellation(error)) throw error;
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
        // Compare against the live shadow base when present, otherwise against the tombstone base content so a
        // bookmark modified externally after local deletion is preserved instead of blindly removed.
        const hasBaseContent = Boolean(link || row.tombstone);
        const baseTitle = link ? (link.baseTitle ?? '') : (row.tombstone?.title ?? '');
        const baseUrl = link ? (link.baseUrl ?? null) : (row.tombstone?.url ?? null);
        const externallyModified = hasBaseContent && this._settings.externalDeletePolicy === 'confirm'
            && (((bookmark.title ?? '') !== (baseTitle ?? '')) || ((bookmark.url ?? null) !== (baseUrl ?? null)));
        if (externallyModified) {
            await this._upsertPendingConflict({
                type: 'delete',
                logicalId,
                bookmarkId,
                localSnapshot: { operation: 'delete', tombstone: row.tombstone ?? null, node: await this._domain.getNode(logicalId) },
                externalSnapshot: { bookmarkId, title: bookmark.title ?? '', url: bookmark.url ?? null },
                baseSnapshot: link ?? row.tombstone ?? null
            });
            return;
        }
        await this._writeBookmark(ctx, 'remove', bookmarkId);
        ctx.assertActive();
        ctx.completions.push({ row, logicalId, bookmarkId, deleteLink: true, deleteContainerId: null });
        await this._markTouchedByFolder(bookmark.parentId ?? link?.baseParentBookmarkId, ctx);
    }

    async _commitCompletions(completions) {
        if (!completions || completions.length === 0) return;
        // Every action's outbox/base row is already durably committed at action time; hold domain.runExclusive for the pre-read + conditional delete transaction so no action commit interleaves mid-ack.
        await this._runDomainExclusive(async () => {
            const candidates = [];
            for (const completion of completions) {
                const currentOutbox = await this._shadowStore.read('exportOutbox', completion.logicalId);
                if (completion.deleteLink) {
                    // Delete acknowledgements stay tied to the exact row that performed the bookmark removal; a newer
                    // local change must not have its link/container mapping stripped by an older delete completion.
                    if (!currentOutbox || currentOutbox.seq !== completion.row.seq) continue;
                    candidates.push({ completion, currentOutbox, link: null });
                    continue;
                }
                // A verified non-delete completion always advances the shadow base to the bookmark state this pass
                // actually wrote, even when a newer outbox row (higher seq) was committed before this ack. Skipping
                // the base update here would let the next pass mistake our own written content for an external edit
                // and overwrite the pending conflict's original externalValue with our own value.
                const link = completion.bookmarkId ? await this._shadowStore.read('shadowLinks', completion.bookmarkId) : null;
                candidates.push({ completion, currentOutbox, link });
            }
            if (candidates.length === 0) return;
            const now = this._clock();
            // Synchronous transaction scope: no tx.get and no non-IDB await inside the callback.
            await this._shadowStore.runTransaction(['exportOutbox', 'shadowLinks', 'shadowContainers'], 'readwrite', tx => {
                for (const { completion, currentOutbox, link } of candidates) {
                    const outboxMatches = Boolean(currentOutbox && currentOutbox.seq === completion.row.seq);
                    if (outboxMatches) {
                        tx.delete('exportOutbox', completion.logicalId);
                    } else if (!completion.deleteLink && currentOutbox && currentOutbox.bookmarkId == null && completion.bookmarkId) {
                        // Attach the created bookmark ID to the surviving newer row without touching its seq or dirty flags,
                        // so later passes update the same bookmark instead of treating the item as newly unmapped.
                        tx.put('exportOutbox', { ...currentOutbox, bookmarkId: completion.bookmarkId });
                    }
                    if (completion.deleteLink) {
                        if (completion.bookmarkId) tx.delete('shadowLinks', completion.bookmarkId);
                        if (completion.deleteContainerId) tx.delete('shadowContainers', completion.deleteContainerId);
                    } else if (link) {
                        tx.put('shadowLinks', {
                            ...link,
                            baseTitle: completion.baseTitle ?? link.baseTitle,
                            baseUrl: completion.baseUrl ?? link.baseUrl ?? null,
                            baseParentBookmarkId: completion.baseParentBookmarkId ?? link.baseParentBookmarkId,
                            lastExportedRevision: completion.lastExportedRevision ?? link.lastExportedRevision,
                            updatedAt: now
                        });
                    }
                }
            });
        });
    }

    async _refreshTouchedContainerHashes(ctx) {
        if (!ctx.cleanSuccess || !ctx.isActive()) return;
        // Wait for inbox persistence accepted before/during this pass, then require that no reorder event arrived
        // anywhere in the pass. A reorder whose IDB row is still queued already bumped reorderGeneration synchronously.
        await this._awaitInboxPersistence();
        if (!ctx.isActive()) return;
        if (this._reorderGeneration !== ctx.startReorderGeneration) return;
        for (const containerId of ctx.touched) {
            if (!ctx.isActive()) return;
            if (ctx.skipBaseHash?.has(containerId)) continue;
            let record;
            try {
                record = await this._shadowStore.read('shadowContainers', containerId);
            } catch {
                continue;
            }
            if (!record || record.status !== 'ok') continue;
            // Re-check after the persistence await: a queued dirtyReorder row must never be hidden by a refreshed hash,
            // except when this pass itself resolved that container's external order merge and reconciled IDB order.
            const pendingReorder = await this._hasExternalReorderFlag(record.bookmarkContainerId);
            if (pendingReorder && !ctx.resolvedOrderMergeContainers.has(containerId)) continue;
            try {
                const children = await this._gateway.getChildren(record.bookmarkContainerId);
                if (!ctx.isActive()) return;
                if (this._reorderGeneration !== ctx.startReorderGeneration) return;
                const orderHash = await computeBookmarkOrderHash(children.map(child => child.id));
                if (this._reorderGeneration !== ctx.startReorderGeneration) return;
                record.baseOrderHash = orderHash;
                record.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
                    tx.put('shadowContainers', record);
                });
            } catch { /* Folder disappearance is handled by delete/container reconciliation. */ }
        }
    }

    /** True when any ancestor group/session container is missing or has a missing/mapped-not-live folder bookmark. */
    async _hasMissingContainerAncestor(node, ctx) {
        let containerId = node.containerId;
        const seen = new Set();
        while (containerId && !seen.has(containerId)) {
            seen.add(containerId);
            if (ctx.missingContainers.has(containerId)) return true;
            const record = await this._shadowStore.read('shadowContainers', containerId);
            if (record && record.status !== 'ok') {
                ctx.missingContainers.add(containerId);
                return true;
            }
            const containerNode = await this._domain.getNode(containerId);
            if (!containerNode || containerNode.kind !== 'group') break;
            containerId = containerNode.containerId;
        }
        return false;
    }

    async _exportOutboxCore() {
        // Pass token created before export commits so any disable during the barrier cancels this pass as well.
        const ctx = this._makeContext({ label: 'export' });
        try {
            // Every repository action commits its logical records and outbox rows atomically before resolving, so outbox reads already observe committed state; never inside an IDB transaction or bookmark call.
            ctx.assertActive();
            // Pre-read outbox rows to identify containers with pending child work BEFORE mirroring: those containers must
            // verify their folders fresh this pass (bypassing the cross-pass TTL cache) so vanished folders are repaired.
            const preMirrorRows = await this._shadowStore.readAll('exportOutbox');
            const preloadedNodes = new Map();
            ctx.dirtyContainers = await this._collectDirtyExportContainers(preMirrorRows, preloadedNodes);
            ctx.preloadedNodes = preloadedNodes;
            // Dirty outbox work (including delete-only rows, which do not contribute dirtyContainers) or dirty container
            // work can write below the root, so live-verify the root at pass start before mirror/export resolves
            // session folders. Clean immediate flushes keep the TTL shortcut and perform zero gateway.get root checks.
            ctx.forceVerifyRoot = ctx.dirtyContainers.size > 0 || preMirrorRows.length > 0;
            ctx.mirrorRebuilt = false;
            // Mirror every persisted session (including brand-new empty sessions) before reading outbox rows so a fresh
            // session always has its subfolder even when it has zero tabs and zero outbox work.
            await this._mirrorUnmappedSessionFolders(ctx);
            ctx.assertActive();
            // A mirror rebuild during this pass may have cleared superseded session outbox rows: re-read them if so.
            const rawRows = ctx.mirrorRebuilt ? await this._shadowStore.readAll('exportOutbox') : preMirrorRows;
            if (!rawRows || rawRows.length === 0) {
                ctx.cleanSuccess = true;
                return;
            }
            const startMaxSeq = rawRows.reduce((max, row) => Math.max(max, Number.isFinite(row.seq) ? row.seq : 0), 0);
            const rows = coalesceOutboxEntries(rawRows).filter(row => row.seq <= startMaxSeq);
            if (rows.length === 0) {
                ctx.cleanSuccess = true;
                return;
            }
            const conflicts = await this._shadowStore.readAll('shadowConflicts');
            const blockedLogicalIds = new Set(conflicts
                .filter(conflict => conflict.status === 'pending' && (conflict.type === 'delete' || conflict.type === 'session-folder' || conflict.type === 'folder'))
                .map(conflict => conflict.logicalId)
                .filter(Boolean));
            const containerRecords = await this._shadowStore.readAll('shadowContainers');
            const missingContainers = new Set(containerRecords.filter(record => record.status !== 'ok').map(record => record.containerId));
            ctx.missingContainers = missingContainers;
            const upsertItems = [];
            const deleteRows = [];
            for (const row of rows) {
                ctx.assertActive();
                if (blockedLogicalIds.has(row.logicalId)) continue;
                if (row.operation === 'delete') {
                    deleteRows.push(row);
                    continue;
                }
                const node = ctx.preloadedNodes?.has(row.logicalId)
                    ? ctx.preloadedNodes.get(row.logicalId)
                    : await this._domain.getNode(row.logicalId);
                ctx.assertActive();
                if (!node) continue;
                if (await this._hasMissingContainerAncestor(node, ctx)) continue;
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
                    ctx.assertActive();
                    const folderId = await this._ensureContainerFolder(containerId, ctx);
                    ctx.assertActive();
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
                            ctx.assertActive();
                            await this._processFastItem({ ...item, containerId, folderId }, ctx);
                        }
                        // Wrong-parent anchor divergence switches the touched container to the full conflict/order merge path.
                        if (ctx.divergedContainers.has(containerId)) {
                            ctx.assertActive();
                            const itemIds = new Set(items.map(item => item.logicalId));
                            ctx.completions = ctx.completions.filter(completion => !itemIds.has(completion.logicalId));
                            await this._processContainerConflict({
                                containerId,
                                folderId,
                                containerBookmarkId,
                                items,
                                deleteRows
                            }, ctx);
                        }
                    }
                }
                const sortedDeletes = [...deleteRows].sort((left, right) => {
                    const leftGroup = left.nodeKind === 'group' ? 1 : 0;
                    const rightGroup = right.nodeKind === 'group' ? 1 : 0;
                    return leftGroup - rightGroup || left.seq - right.seq;
                });
                for (const row of sortedDeletes) {
                    ctx.assertActive();
                    if (blockedLogicalIds.has(row.logicalId)) continue;
                    await this._processDeleteRow(row, ctx);
                }
                await this._commitCompletions(ctx.completions.splice(0));
                ctx.cleanSuccess = true;
                // Refresh baseOrderHash ONLY at the end of a fully successful clean pass.
                await this._refreshTouchedContainerHashes(ctx);
            } catch (error) {
                try {
                    await this._commitCompletions(ctx.completions.splice(0));
                } catch { /* Preserve the original bookmark failure. */ }
                throw error;
            }
        } finally {
            this._endContext(ctx);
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

    async _upsertPendingConflict({ type, logicalId, bookmarkId, localSnapshot, externalSnapshot, baseSnapshot, extra = null }) {
        const all = await this._shadowStore.readAll('shadowConflicts');
        const existing = all.find(conflict => conflict.status === 'pending'
            && conflict.type === type
            && (conflict.logicalId ?? null) === (logicalId ?? null)
            && (conflict.bookmarkId ?? null) === (bookmarkId ?? null));
        if (existing) {
            const now = this._clock();
            if (type === 'content') {
                // A pending content conflict keeps the FIRST externally observed snapshot/value and common base until the
                // user resolves it. Later local exports (or our own written bookmark content observed as the current
                // bookmark) may only advance local/latest fields; overwriting externalValue with C/D would destroy B.
                const mergedExtra = extra ? cloneJson(extra) : null;
                const nextLocalSnapshot = localSnapshot === undefined ? existing.localSnapshot : cloneJson(localSnapshot);
                const nextLocalValue = mergedExtra && Object.prototype.hasOwnProperty.call(mergedExtra, 'localValue')
                    ? cloneJson(mergedExtra.localValue)
                    : (nextLocalSnapshot ?? existing.localValue ?? null);
                const updated = {
                    ...existing,
                    ...(mergedExtra ?? {}),
                    localSnapshot: nextLocalSnapshot ?? null,
                    localValue: nextLocalValue,
                    latestLocalValue: cloneJson(nextLocalSnapshot ?? nextLocalValue),
                    externalSnapshot: existing.externalSnapshot !== undefined ? existing.externalSnapshot : cloneJson(externalSnapshot) ?? null,
                    externalValue: existing.externalValue !== undefined ? existing.externalValue : cloneJson(mergedExtra?.externalValue) ?? null,
                    baseSnapshot: existing.baseSnapshot !== undefined ? existing.baseSnapshot : cloneJson(baseSnapshot) ?? null,
                    base: existing.base !== undefined ? existing.base : cloneJson(mergedExtra?.base) ?? null,
                    updatedAt: now
                };
                await this._shadowStore.runTransaction(['shadowConflicts'], 'readwrite', tx => {
                    tx.put('shadowConflicts', updated);
                });
                return updated;
            }
            const updated = {
                ...existing,
                ...(extra ? cloneJson(extra) : {}),
                localSnapshot: localSnapshot === undefined ? existing.localSnapshot : cloneJson(localSnapshot),
                externalSnapshot: externalSnapshot === undefined ? existing.externalSnapshot : cloneJson(externalSnapshot),
                baseSnapshot: baseSnapshot === undefined ? existing.baseSnapshot : cloneJson(baseSnapshot),
                updatedAt: now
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
            ...(extra ? cloneJson(extra) : {}),
            localSnapshot: cloneJson(localSnapshot) ?? null,
            externalSnapshot: cloneJson(externalSnapshot) ?? null,
            baseSnapshot: cloneJson(baseSnapshot) ?? null,
            createdAt: this._clock(),
            updatedAt: this._clock(),
            status: 'pending'
        };
        await this._shadowStore.runTransaction(['shadowConflicts'], 'readwrite', tx => {
            tx.put('shadowConflicts', record);
        });
        return record;
    }

    /**
     * Conditional bookmarkInbox row removal. Callers already run inside the single serial inbox task queue, so no
     * concurrent event persistence can write the same key between this read and the synchronous delete transaction.
     */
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
        // Detach the shadow link and clear the stale bookmarkId on any pending outbox row WITHOUT deleting newer
        // content/position flags. Delete tombstones become never-mapped deletes (coalesced away); upserts remain pending.
        await this._runDomainExclusive(async () => {
            const outboxRow = await this._shadowStore.read('exportOutbox', link.logicalId);
            await this._shadowStore.runTransaction(['shadowLinks', 'exportOutbox'], 'readwrite', tx => {
                tx.delete('shadowLinks', row.bookmarkId);
                if (outboxRow) {
                    tx.put('exportOutbox', { ...outboxRow, bookmarkId: null });
                }
            });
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
        if (!container || container.status !== 'ok') return;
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

    async _reconcileNodeRow(row, ctx = null) {
        const assertActive = () => ctx?.assertActive();
        assertActive();
        const bookmarkId = row.bookmarkId;
        let currentBookmark = null;
        let missing = false;
        try {
            currentBookmark = await this._gateway.get(bookmarkId);
        } catch {
            missing = true;
        }
        assertActive();
        const link = await this._shadowStore.read('shadowLinks', bookmarkId);
        if (!link) {
            if (!currentBookmark) return;
            if (currentBookmark.url == null) return;
            if (!this._settings.importManualBookmarksInManagedFolders) return;
            const containers = await this._shadowStore.readAll('shadowContainers');
            const container = containers.find(candidate => candidate.bookmarkContainerId === currentBookmark.parentId && candidate.status === 'ok');
            if (!container) return;
            await this._importUnlinkedManualBookmark(currentBookmark, container);
            return;
        }
        if (missing || !currentBookmark || row.latestEventType === 'removed') {
            const node = await this._domain.getNode(link.logicalId);
            assertActive();
            const containers = await this._shadowStore.readAll('shadowContainers');
            let container = null;
            if (node) container = containers.find(candidate => candidate.containerId === node.containerId) ?? null;
            if (!container && link.kind === 'group') container = containers.find(candidate => candidate.containerId === link.logicalId) ?? null;
            if (container && container.status !== 'ok') return;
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
                    // External detachment: delete the shadow link/container mapping tree and clear stale bookmarkIds on
                    // pending outbox rows while preserving newer content/position flags. For a group folder this also
                    // detaches descendant mappings so child tabs never export into the externally moved folder.
                    await this._detachFolderMappings(bookmarkId, link.logicalId);
                    const source = containers.find(candidate => candidate.bookmarkContainerId === oldParentBookmarkId);
                    if (source && source.status === 'ok') {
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
                assertActive();
                const anchor = await this._resolveAnchorForBookmark(currentBookmark, currentBookmark.parentId);
                assertActive();
                await this._domain.applyExternalMove(link.logicalId, targetContainer.containerId, {
                    anchorLogicalId: anchor.anchorLogicalId,
                    relation: anchor.relation
                });
                link.baseParentBookmarkId = currentBookmark.parentId;
                // Review minor: an imported external move increments the logical revision; refresh the link's base
                // revision so it reflects the refreshed domain node instead of the pre-move value.
                link.lastExportedRevision = await this._revisionAfterMetadataImport(link.logicalId, link.lastExportedRevision ?? 0);
                link.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => {
                    tx.put('shadowLinks', link);
                });
                // Container order rows emitted for this move reconcile order and refresh hashes under generation control.
                return;
            }
            return;
        }
        // Content changes: compare shadow base, IDB node and current bookmark with the pure three-way planner.
        if (link.kind === 'group') {
            const node = await this._domain.getNode(link.logicalId);
            assertActive();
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
                if (isIgnoredContentPolicy(this._settings.externalContentImport)) {
                    link.baseTitle = bookmarkTitle;
                    link.updatedAt = this._clock();
                    await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', link));
                    return;
                }
                const parsed = parseGroupTitle(bookmarkTitle);
                await this._domain.applyExternalGroupMetadata(link.logicalId, { name: parsed.name, color: parsed.color });
                link.baseTitle = bookmarkTitle;
                link.lastExportedRevision = await this._revisionAfterMetadataImport(link.logicalId, link.lastExportedRevision ?? node.revision ?? 0);
                link.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', link));
            }
            return;
        }
        const node = await this._domain.getNode(link.logicalId);
        assertActive();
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
            if (isIgnoredContentPolicy(this._settings.externalContentImport)) {
                link.baseTitle = currentBookmark.title ?? '';
                link.baseUrl = currentBookmark.url ?? node.url ?? null;
                link.baseParentBookmarkId = currentBookmark.parentId;
                link.updatedAt = this._clock();
                await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', link));
                return;
            }
            const liveLinks = await this._domain.getLiveLinksForLogical(link.logicalId);
            assertActive();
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
            link.lastExportedRevision = await this._revisionAfterMetadataImport(link.logicalId, link.lastExportedRevision ?? node.revision ?? 0);
            link.updatedAt = this._clock();
            await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => tx.put('shadowLinks', link));
        }
    }

    _markContainerOrderApplied(containerId, row) {
        this._lastAppliedOrderGeneration = this._reorderGeneration;
        this._containerAppliedOrderGeneration.set(containerId, this._reorderGeneration);
        if (row && Number.isFinite(row.lastSeq)) this._containerAppliedReorderSeq.set(containerId, row.lastSeq);
    }

    async _reconcileContainerRow(row, ctx = null) {
        const assertActive = () => ctx?.assertActive();
        const bookmarkContainerId = row.bookmarkContainerId;
        const containers = await this._shadowStore.readAll('shadowContainers');
        const container = containers.find(candidate => candidate.bookmarkContainerId === bookmarkContainerId);
        if (!container || container.status !== 'ok') return;
        const children = await this._gateway.getChildren(bookmarkContainerId);
        assertActive();
        const currentIds = children.map(child => child.id);
        const currentHash = await computeBookmarkOrderHash(currentIds);
        const appliedGeneration = this._containerAppliedOrderGeneration.has(container.containerId)
            ? this._containerAppliedOrderGeneration.get(container.containerId)
            : this._lastAppliedOrderGeneration;
        const appliedSeq = this._containerAppliedReorderSeq.get(container.containerId) ?? 0;
        const reorderPending = this._reorderGeneration !== this._lastAppliedOrderGeneration
            || appliedGeneration !== this._reorderGeneration
            || (row.dirtyReorder && Number.isFinite(row.lastSeq) && row.lastSeq > appliedSeq);
        if (currentHash === container.baseOrderHash && !reorderPending) {
            this._markContainerOrderApplied(container.containerId, row);
            return;
        }
        const rawOrderedLogicalIds = [];
        for (const child of children) {
            const link = await this._shadowStore.read('shadowLinks', child.id);
            if (link?.logicalId) rawOrderedLogicalIds.push(link.logicalId);
        }
        // Never pass foreign/unknown logical IDs to applyExternalContainerOrder: verify they still belong to this container.
        const orderedLogicalIds = await this._filterContainerLogicalIds(container.containerId, rawOrderedLogicalIds);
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
        if (isIgnoredOrderPolicy(this._settings.externalOrderImport)) {
            // Intentionally ignore external order changes (whether or not local dirty positions exist), but acknowledge
            // the current bookmark order as base and record the applied generation/seq so hash equality does not block later valid events.
            await this._updateContainerOrderHash(container.containerId, currentHash);
            this._markContainerOrderApplied(container.containerId, row);
            return;
        }
        if (dirtyPositionRows.length === 0) {
            if (orderedLogicalIds.length > 0 && typeof this._domain.applyExternalContainerOrder === 'function') {
                await this._domain.applyExternalContainerOrder(container.containerId, orderedLogicalIds);
            }
            await this._updateContainerOrderHash(container.containerId, currentHash);
            this._markContainerOrderApplied(container.containerId, row);
            return;
        }
        if (this._settings.externalOrderImport !== 'nonconflicting') {
            await this._updateContainerOrderHash(container.containerId, currentHash);
            this._markContainerOrderApplied(container.containerId, row);
            return;
        }
        const idbOrder = await this._readContainerLogicalOrder(container.containerId);
        const idbSet = new Set(idbOrder);
        const dirtyIds = new Set(dirtyPositionRows.map(entry => entry.logicalId).filter(logicalId => idbSet.has(logicalId)));
        if (dirtyIds.size === 0) {
            if (orderedLogicalIds.length > 0 && typeof this._domain.applyExternalContainerOrder === 'function') {
                await this._domain.applyExternalContainerOrder(container.containerId, orderedLogicalIds);
            }
            await this._updateContainerOrderHash(container.containerId, currentHash);
            this._markContainerOrderApplied(container.containerId, row);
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
        const ownedMerged = await this._filterContainerLogicalIds(container.containerId, realMerged);
        if (ownedMerged.length > 0 && typeof this._domain.applyExternalContainerOrder === 'function') {
            await this._domain.applyExternalContainerOrder(container.containerId, ownedMerged);
        }
        await this._recordResolvedOrderMerge({
            containerId: container.containerId,
            bookmarkId: bookmarkContainerId,
            mergedLogicalIds: ownedMerged,
            externalBookmarkIds: currentIds
        });
        await this._updateContainerOrderHash(container.containerId, currentHash);
        this._markContainerOrderApplied(container.containerId, row);
    }

    async _reconcileInboxCore() {
        if (!this._enabled || this._importInProgress || this._isMaintenanceFenced()) return;
        // Enqueue the whole reconciliation pass on the single serial inbox task queue: previously queued event
        // persistence tasks drain first, and events arriving during the paused pass run afterward and survive.
        return this._enqueueInboxTask(() => this._reconcileInboxTask());
    }

    async _reconcileInboxTask() {
        if (!this._enabled || this._disposed || this._importInProgress) return;
        const ctx = this._makeContext({ label: 'inbox-reconcile' });
        try {
            // Repository state and outbox rows are action-time committed; reconcile inbox directly against committed state.
            ctx.assertActive();
            const rows = (await this._shadowStore.readAll('bookmarkInbox')).sort((left, right) => left.lastSeq - right.lastSeq);
            if (rows.length === 0) return;
            const containers = await this._shadowStore.readAll('shadowContainers');
            const containerFolderIds = new Set(containers.map(container => container.bookmarkContainerId));
            const removalRows = rows.filter(row => row.kind === 'node' && row.latestEventType === 'removed' && containerFolderIds.has(row.bookmarkId));
            const handledKeys = new Set();
            for (const row of removalRows) {
                ctx.assertActive();
                if (this._importInProgress) return;
                await this._reconcileContainerRemovalRow(row);
                ctx.assertActive();
                await this._deleteInboxRowConditional(row.key, row.lastSeq);
                handledKeys.add(row.key);
            }
            for (const row of rows) {
                ctx.assertActive();
                if (this._importInProgress) return;
                if (handledKeys.has(row.key)) continue;
                if (row.kind === 'container') {
                    await this._reconcileContainerRow(row, ctx);
                } else {
                    await this._reconcileNodeRow(row, ctx);
                }
                ctx.assertActive();
                await this._deleteInboxRowConditional(row.key, row.lastSeq);
            }
        } finally {
            this._endContext(ctx);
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

    /** Recursively reads a session's container tree from the domain via paged getContainerPage calls. */
    async _readSessionTreeFromDomain(sessionId) {
        const summary = { nodes: [], allLogicalIds: [], groupIds: [], depthByContainerId: new Map([[sessionId, 0]]) };
        const walk = async (containerId, depth) => {
            summary.depthByContainerId.set(containerId, depth);
            let afterLabel = null;
            for (let guard = 0; guard < 100000; guard++) {
                const page = await this._domain.getContainerPage(containerId, { afterLabel, limit: 200 });
                const items = Array.isArray(page?.items) ? page.items : [];
                for (const node of items) {
                    summary.nodes.push({ node, containerId });
                    summary.allLogicalIds.push(node.logicalId);
                    if (node.kind === 'group') {
                        summary.groupIds.push(node.logicalId);
                        summary.depthByContainerId.set(node.logicalId, depth + 1);
                        await walk(node.logicalId, depth + 1);
                    }
                }
                if (!page?.hasMoreAfter || items.length === 0) break;
                afterLabel = items[items.length - 1].label;
            }
        };
        await walk(sessionId, 0);
        return summary;
    }

    /**
     * Explicitly removes bookmarks and folders of one confirmed deleted session. Missing bookmarks/folders are skipped
     * cleanly; external children that were never part of the session are moved to the session folder's parent rather
     * than deleted, and a folder that still holds children is preserved with a pending conflict record.
     */
    async _cleanupDeletedSessionBookmarks({
        sessionId,
        sessionFolderBookmarkId,
        deletedLinks,
        deletedContainers,
        bookmarkIdsToRemove,
        depthByContainerId,
        ctx
    }) {
        const folderMeta = new Map();
        if (sessionFolderBookmarkId) {
            folderMeta.set(sessionFolderBookmarkId, {
                type: 'session-folder',
                logicalId: sessionId,
                container: deletedContainers.find(container => container.containerId === sessionId) ?? null
            });
        }
        for (const container of deletedContainers) {
            if (!container?.bookmarkContainerId) continue;
            if (!folderMeta.has(container.bookmarkContainerId)) {
                folderMeta.set(container.bookmarkContainerId, {
                    type: container.containerId === sessionId ? 'session-folder' : 'folder',
                    logicalId: container.containerId,
                    container
                });
            }
        }
        for (const link of deletedLinks) {
            if (link?.kind === 'group' && link.bookmarkId && !folderMeta.has(link.bookmarkId)) {
                folderMeta.set(link.bookmarkId, { type: 'folder', logicalId: link.logicalId, container: null });
            }
        }
        const folderIds = new Set(folderMeta.keys());
        const sessionBookmarkIds = new Set([...bookmarkIdsToRemove, ...folderIds]);
        const tabBookmarkIds = new Set();
        for (const link of deletedLinks) {
            if (link?.bookmarkId && link.kind !== 'group' && !folderIds.has(link.bookmarkId)) tabBookmarkIds.add(link.bookmarkId);
        }
        for (const bookmarkId of bookmarkIdsToRemove) {
            if (!folderIds.has(bookmarkId)) tabBookmarkIds.add(bookmarkId);
        }
        // The session folder's parent is the outer root to which external children are moved when possible.
        let outerParentId = null;
        if (sessionFolderBookmarkId) {
            try {
                const sessionFolder = await this._gateway.get(sessionFolderBookmarkId);
                outerParentId = sessionFolder?.parentId ?? null;
            } catch {
                outerParentId = null;
            }
            ctx.assertActive();
        }
        for (const bookmarkId of tabBookmarkIds) {
            ctx.assertActive();
            let bookmark = null;
            try {
                bookmark = await this._gateway.get(bookmarkId);
            } catch {
                bookmark = null;
            }
            ctx.assertActive();
            if (!bookmark || bookmark.url == null) continue;
            try {
                await this._writeBookmark(ctx, 'remove', bookmarkId);
            } catch { /* already removed concurrently */ }
        }
        // Remove group folders deepest-first, then the session folder itself.
        const groupFolderIds = [...folderMeta.keys()].filter(bookmarkId => bookmarkId !== sessionFolderBookmarkId);
        groupFolderIds.sort((left, right) => {
            const leftDepth = depthByContainerId?.get(folderMeta.get(left)?.logicalId) ?? 0;
            const rightDepth = depthByContainerId?.get(folderMeta.get(right)?.logicalId) ?? 0;
            return rightDepth - leftDepth;
        });
        const orderedFolderIds = sessionFolderBookmarkId ? [...groupFolderIds, sessionFolderBookmarkId] : groupFolderIds;
        for (const folderId of orderedFolderIds) {
            ctx.assertActive();
            const meta = folderMeta.get(folderId) ?? { type: 'folder', logicalId: sessionId, container: null };
            let folder = null;
            try {
                folder = await this._gateway.get(folderId);
            } catch {
                folder = null;
            }
            ctx.assertActive();
            if (!folder || folder.url != null) continue;
            let children = [];
            try {
                children = await this._gateway.getChildren(folderId);
            } catch {
                children = [];
            }
            ctx.assertActive();
            const destinationParentId = outerParentId ?? folder.parentId ?? null;
            for (const child of children) {
                if (sessionBookmarkIds.has(child.id)) continue;
                if (!destinationParentId || destinationParentId === folderId) continue;
                try {
                    await this._writeBookmark(ctx, 'move', child.id, { parentId: destinationParentId });
                } catch { /* preservation check below reports remaining children */ }
            }
            let remaining = [];
            try {
                remaining = await this._gateway.getChildren(folderId);
            } catch {
                remaining = [];
            }
            ctx.assertActive();
            if (remaining.length > 0) {
                await this._upsertPendingConflict({
                    type: meta.type,
                    logicalId: meta.logicalId,
                    bookmarkId: folderId,
                    localSnapshot: { operation: 'delete', sessionId },
                    externalSnapshot: { remainingChildCount: remaining.length, remainingChildIds: remaining.map(child => child.id) },
                    baseSnapshot: meta.container ?? null
                });
                continue;
            }
            try {
                await this._writeBookmark(ctx, 'remove', folderId);
            } catch { /* folder vanished concurrently */ }
        }
    }

    /**
     * Rebuilds a complete bookmark mirror for one session from current domain state after explicit restore-bookmark
     * on a session-folder conflict. O(N_session) is acceptable because this runs only on explicit user confirmation.
     */
    async _rebuildSessionMirrorFromDomain(sessionId, conflict, ctx) {
        ctx.assertActive();
        // Domain session state is action-time durable; rebuild from the committed repository state directly.
        ctx.assertActive();
        const tree = await this._readSessionTreeFromDomain(sessionId);
        ctx.assertActive();
        const treeLogicalIds = new Set([...tree.allLogicalIds, ...tree.groupIds]);
        const sessionLogicalIds = new Set([sessionId, ...tree.allLogicalIds, ...tree.groupIds]);
        const oldContainerIds = new Set([sessionId, ...tree.groupIds]);
        const allLinksBefore = await this._shadowStore.readAll('shadowLinks');
        for (const link of allLinksBefore) {
            if (sessionLogicalIds.has(link.logicalId)) sessionLogicalIds.add(link.logicalId);
        }
        const oldOutbox = await this._shadowStore.readAll('exportOutbox');
        const outboxSeqByLogicalId = new Map();
        for (const row of oldOutbox) {
            if (sessionLogicalIds.has(row.logicalId) && Number.isFinite(row.seq)) {
                outboxSeqByLogicalId.set(row.logicalId, row.seq);
            }
        }
        // A prior cancelled rebuild persisted each created bookmark's mapping immediately. Validate those mappings
        // against live bookmarks so a retry reuses the exact same bookmarks instead of clearing and duplicating them.
        const reusableLinks = new Map();
        const staleBookmarkIds = [];
        for (const link of allLinksBefore) {
            if (!sessionLogicalIds.has(link.logicalId)) continue;
            if (!treeLogicalIds.has(link.logicalId)) {
                staleBookmarkIds.push(link.bookmarkId);
                continue;
            }
            let bookmark = null;
            try {
                bookmark = await this._gateway.get(link.bookmarkId);
            } catch {
                bookmark = null;
            }
            ctx.assertActive();
            const kindMatches = bookmark && (link.kind === 'group' ? bookmark.url == null : bookmark.url != null);
            if (kindMatches) reusableLinks.set(link.logicalId, { link, bookmark });
            else staleBookmarkIds.push(link.bookmarkId);
        }
        const allContainersBefore = await this._shadowStore.readAll('shadowContainers');
        const reusableContainers = new Map();
        const staleContainerIds = [];
        for (const container of allContainersBefore) {
            if (!oldContainerIds.has(container.containerId)) continue;
            if (container.status !== 'ok' || !container.bookmarkContainerId) {
                staleContainerIds.push(container.containerId);
                continue;
            }
            let bookmark = null;
            try {
                bookmark = await this._gateway.get(container.bookmarkContainerId);
            } catch {
                bookmark = null;
            }
            ctx.assertActive();
            if (bookmark && bookmark.url == null) reusableContainers.set(container.containerId, { record: container, bookmark });
            else staleContainerIds.push(container.containerId);
        }
        // 1. Clear only stale shadowLinks and shadowContainers entries belonging to this session; validated mappings
        // from an interrupted rebuild stay in place for reuse below.
        if (staleBookmarkIds.length > 0 || staleContainerIds.length > 0) {
            await this._shadowStore.runTransaction(['shadowLinks', 'shadowContainers'], 'readwrite', tx => {
                for (const bookmarkId of staleBookmarkIds) tx.delete('shadowLinks', bookmarkId);
                for (const containerId of staleContainerIds) tx.delete('shadowContainers', containerId);
            });
        }
        // 2. Reuse a validated root session folder or create a fresh one; persist the root shadowContainers mapping
        // immediately after the create and before assertActive so cancellation cannot orphan a new root folder.
        // A mirror rebuild is a repair path: live-verify the root so a deleted/moved root is replaced in this pass.
        const session = await this._shadowStore.read('sessions', sessionId);
        const rootFolderId = await this._getRootFolder(ctx, { forceVerify: true });
        ctx.assertActive();
        let reusableRoot = reusableContainers.get(sessionId) ?? null;
        if (reusableRoot && reusableRoot.bookmark.parentId !== rootFolderId) reusableRoot = null;
        const rootTitle = this._formatSessionTitle(session ?? { sessionId });
        let createdRoot = reusableRoot?.bookmark ?? null;
        if (!createdRoot) {
            createdRoot = await this._writeBookmark(ctx, 'create', { parentId: rootFolderId, title: rootTitle });
        }
        this._rememberVerifiedFolder(createdRoot, ctx);
        const now = this._clock();
        const containerOrders = new Map();
        const rootRecord = {
            containerId: sessionId,
            bookmarkContainerId: createdRoot.id,
            baseOrderHash: await computeBookmarkOrderHash([]),
            status: 'ok',
            updatedAt: now
        };
        await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
            tx.put('shadowContainers', rootRecord);
        });
        ctx.assertActive();
        // 3. Read group/tab nodes via getContainerPage recursively and recreate/reuse folder/bookmark mirror + bases.
        const createChildren = async (containerId, parentFolderId) => {
            const orderedBookmarkIds = [];
            let afterLabel = null;
            for (let guard = 0; guard < 100000; guard++) {
                ctx.assertActive();
                const page = await this._domain.getContainerPage(containerId, { afterLabel, limit: 200 });
                ctx.assertActive();
                const items = Array.isArray(page?.items) ? page.items : [];
                for (const node of items) {
                    ctx.assertActive();
                    if (node.kind === 'group') {
                        const title = formatGroupTitle(node.name, node.color);
                        let reusable = reusableLinks.get(node.logicalId) ?? null;
                        if (reusable && (reusable.bookmark.url != null || reusable.bookmark.parentId !== parentFolderId)) reusable = null;
                        let folder = reusable?.bookmark ?? null;
                        if (!folder) {
                            folder = await this._writeBookmark(ctx, 'create', { parentId: parentFolderId, title });
                        }
                        this._rememberVerifiedFolder(folder, ctx);
                        const linkNow = this._clock();
                        const link = {
                            bookmarkId: folder.id,
                            logicalId: node.logicalId,
                            kind: 'group',
                            baseTitle: folder.title ?? title,
                            baseUrl: null,
                            baseParentBookmarkId: folder.parentId ?? parentFolderId,
                            lastExportedRevision: node.revision ?? 0,
                            updatedAt: linkNow
                        };
                        const containerRecord = {
                            containerId: node.logicalId,
                            bookmarkContainerId: folder.id,
                            baseOrderHash: await computeBookmarkOrderHash([]),
                            status: 'ok',
                            updatedAt: linkNow
                        };
                        const previousLinkBookmarkId = reusableLinks.get(node.logicalId)?.link.bookmarkId ?? null;
                        // Persist the mapping immediately after a finished create and before assertActive; retry after
                        // cancellation reuses this folder instead of creating a duplicate.
                        await this._shadowStore.runTransaction(['shadowLinks', 'shadowContainers'], 'readwrite', tx => {
                            if (previousLinkBookmarkId && previousLinkBookmarkId !== folder.id) tx.delete('shadowLinks', previousLinkBookmarkId);
                            tx.put('shadowLinks', link);
                            tx.put('shadowContainers', containerRecord);
                        });
                        ctx.assertActive();
                        orderedBookmarkIds.push(folder.id);
                        await createChildren(node.logicalId, folder.id);
                    } else {
                        const title = node.title ?? '';
                        const url = node.url ?? '';
                        let reusable = reusableLinks.get(node.logicalId) ?? null;
                        if (reusable && (reusable.bookmark.url == null || reusable.bookmark.parentId !== parentFolderId)) reusable = null;
                        let bookmark = reusable?.bookmark ?? null;
                        if (!bookmark) {
                            bookmark = await this._writeBookmark(ctx, 'create', { parentId: parentFolderId, title, url });
                        }
                        const linkNow = this._clock();
                        const link = {
                            bookmarkId: bookmark.id,
                            logicalId: node.logicalId,
                            kind: 'tab',
                            baseTitle: bookmark.title ?? node.title ?? '',
                            baseUrl: bookmark.url ?? node.url ?? null,
                            baseParentBookmarkId: bookmark.parentId ?? parentFolderId,
                            lastExportedRevision: node.revision ?? 0,
                            updatedAt: linkNow
                        };
                        const previousLinkBookmarkId = reusableLinks.get(node.logicalId)?.link.bookmarkId ?? null;
                        // Persist the mapping immediately after a finished create and before assertActive.
                        await this._shadowStore.runTransaction(['shadowLinks'], 'readwrite', tx => {
                            if (previousLinkBookmarkId && previousLinkBookmarkId !== bookmark.id) tx.delete('shadowLinks', previousLinkBookmarkId);
                            tx.put('shadowLinks', link);
                        });
                        ctx.assertActive();
                        orderedBookmarkIds.push(bookmark.id);
                    }
                }
                if (!page?.hasMoreAfter || items.length === 0) break;
                afterLabel = items[items.length - 1].label;
            }
            containerOrders.set(containerId, orderedBookmarkIds);
        };
        await createChildren(sessionId, createdRoot.id);
        // 4. Mark root status ok, refresh every recreated container's baseOrderHash, and resolve the conflict.
        const containersNow = await this._shadowStore.readAll('shadowContainers');
        const containerById = new Map(containersNow.map(container => [container.containerId, container]));
        const updates = [];
        for (const [containerId, bookmarkIds] of containerOrders) {
            const record = containerById.get(containerId);
            if (!record) continue;
            record.baseOrderHash = await computeBookmarkOrderHash(bookmarkIds);
            record.status = 'ok';
            record.updatedAt = this._clock();
            updates.push(record);
        }
        for (let offset = 0; offset < updates.length; offset += 200) {
            const slice = updates.slice(offset, offset + 200);
            await this._shadowStore.runTransaction(['shadowContainers'], 'readwrite', tx => {
                for (const record of slice) tx.put('shadowContainers', record);
            });
        }
        // Clear only superseded outbox rows (same seq as captured before mirror rebuild) inside the exclusive gate.
        await this._runDomainExclusive(async () => {
            const clearLogicalIds = [];
            for (const [logicalId, expectedSeq] of outboxSeqByLogicalId) {
                const current = await this._shadowStore.read('exportOutbox', logicalId);
                if (current && current.seq === expectedSeq) clearLogicalIds.push(logicalId);
            }
            if (clearLogicalIds.length === 0 && !conflict) return;
            const resolvedAt = this._clock();
            const stores = conflict ? ['exportOutbox', 'shadowConflicts'] : ['exportOutbox'];
            await this._shadowStore.runTransaction(stores, 'readwrite', tx => {
                for (const logicalId of clearLogicalIds) tx.delete('exportOutbox', logicalId);
                if (conflict) {
                    tx.put('shadowConflicts', {
                        ...conflict,
                        status: 'resolved',
                        resolution: 'restore-bookmark',
                        resolvedAt
                    });
                }
            });
        });
        return createdRoot.id;
    }

    /**
     * Resolves one pending shadow conflict. delete-logical requires explicit confirmed:true; restore-bookmark reuses
     * a still-existing bookmark or creates a new one at the logical node's current position and persists its shadow link;
     * dismiss-keep-detached keeps the logical record without a bookmark and never exports into missing folders.
     */
    async resolveConflict(conflictId, choice, { confirmed = false } = {}) {
        if (this._isMaintenanceFenced()) {
            // Admin message paths must fail fast with a retryable code instead of queueing behind a maintenance fence
            // that stays active for the whole migration or an error-retry stall.
            throw makeServiceError('Bookmark conflict resolution is temporarily unavailable while legacy bookmark import is pending; retry after migration completes or disable Smart Bookmark Shadow.', 'BOOKMARK_SHADOW_BUSY', { retryable: true });
        }
        return this._runExclusive(async () => {
            const conflict = await this._shadowStore.read('shadowConflicts', conflictId);
            if (!conflict) throw makeServiceError(`Conflict not found: ${conflictId}`, 'CONFLICT_NOT_FOUND');
            if (conflict.status === 'resolved') {
                return { conflictId, choice: conflict.resolution ?? choice, status: 'resolved', alreadyResolved: true };
            }
            if (choice === 'delete-logical') {
                if (confirmed !== true) throw makeServiceError('delete-logical requires confirmed: true', 'CONFIRMATION_REQUIRED');
                const now = this._clock();
                if (conflict.type === 'session-folder') {
                    const sessionId = conflict.logicalId;
                    // Read the committed session tree BEFORE computing the cleanup ID sets. Every accepted action is
                    // already committed to primary records, so a node moved into this session is present in
                    // sessionLogicalIds and its shadowLinks row is cleaned together with deleteSession's tombstones.
                    let tree;
                    if (sessionId) tree = await this._readSessionTreeFromDomain(sessionId);
                    else tree = { allLogicalIds: [], groupIds: [], depthByContainerId: new Map() };
                    const sessionContainerIds = new Set([sessionId, ...tree.groupIds].filter(Boolean));
                    const sessionLogicalIds = new Set([...tree.allLogicalIds, ...tree.groupIds]);
                    // Session-folder conflicts MUST use the explicit deleteSession contract, never deleteNodes([sessionId]).
                    await this._domain.deleteSession(sessionId);
                    // C-INT defense: this confirmed delete-logical flow manages bookmark cleanup directly, so delete the
                    // session's shadow mappings AND all its outbox rows (including the delete tombstones deleteSession just
                    // committed) atomically. No stale tombstone may survive to hit a future re-import of these bookmarks.
                    const cleanupState = await this._runDomainExclusive(async () => {
                        const currentLinks = await this._shadowStore.readAll('shadowLinks');
                        const currentContainers = await this._shadowStore.readAll('shadowContainers');
                        const currentOutbox = await this._shadowStore.readAll('exportOutbox');
                        const deletedLinks = currentLinks.filter(link => sessionLogicalIds.has(link.logicalId));
                        const deletedContainers = currentContainers.filter(container => sessionContainerIds.has(container.containerId));
                        const bookmarkIdsToRemove = [...new Set([
                            conflict.bookmarkId,
                            ...deletedLinks.map(link => link.bookmarkId),
                            ...deletedContainers.map(container => container.bookmarkContainerId)
                        ].filter(Boolean))];
                        // Outbox keyPath is logicalId: scope cleanup strictly to logical IDs that belonged to the deleted
                        // session/containers (including the delete tombstones deleteSession just generated). Matching by a
                        // shared or stale row.bookmarkId would drop another live session's pending upsert row.
                        const outboxRowsToDelete = currentOutbox.filter(row => sessionLogicalIds.has(row.logicalId)
                            || sessionContainerIds.has(row.logicalId));
                        await this._shadowStore.runTransaction(['shadowLinks', 'shadowContainers', 'exportOutbox', 'shadowConflicts'], 'readwrite', tx => {
                            for (const link of deletedLinks) tx.delete('shadowLinks', link.bookmarkId);
                            for (const container of deletedContainers) tx.delete('shadowContainers', container.containerId);
                            for (const row of outboxRowsToDelete) tx.delete('exportOutbox', row.logicalId);
                            tx.put('shadowConflicts', { ...conflict, status: 'resolved', resolution: 'delete-logical', resolvedAt: now });
                        });
                        return { deletedLinks, deletedContainers, bookmarkIdsToRemove };
                    });
                    if (this._enabled) {
                        const ctx = this._makeContext({ label: 'session-delete-logical' });
                        try {
                            await this._cleanupDeletedSessionBookmarks({
                                sessionId,
                                sessionFolderBookmarkId: conflict.bookmarkId,
                                deletedLinks: cleanupState.deletedLinks,
                                deletedContainers: cleanupState.deletedContainers,
                                bookmarkIdsToRemove: cleanupState.bookmarkIdsToRemove,
                                depthByContainerId: tree.depthByContainerId,
                                ctx
                            });
                        } finally {
                            this._endContext(ctx);
                        }
                    }
                    await this._refreshStatusCache();
                    return { conflictId, choice, status: 'resolved' };
                }
                const receipt = conflict.logicalId ? await this._domain.deleteNodes([conflict.logicalId]) : null;
                if (receipt && receipt.materialized && typeof receipt.materialized.then === 'function') await receipt.materialized;
                const expectedOutbox = conflict.logicalId ? await this._shadowStore.read('exportOutbox', conflict.logicalId) : null;
                const expectedSeq = expectedOutbox?.seq ?? null;
                await this._runDomainExclusive(async () => {
                    const currentOutbox = conflict.logicalId ? await this._shadowStore.read('exportOutbox', conflict.logicalId) : null;
                    const currentLinks = await this._shadowStore.readAll('shadowLinks');
                    const bookmarkIds = new Set([conflict.bookmarkId, ...currentLinks.filter(link => link.logicalId === conflict.logicalId).map(link => link.bookmarkId)].filter(Boolean));
                    await this._shadowStore.runTransaction(['shadowLinks', 'exportOutbox', 'shadowConflicts'], 'readwrite', tx => {
                        for (const bookmarkId of bookmarkIds) tx.delete('shadowLinks', bookmarkId);
                        // Conditional seq check: a newer outbox edit committed after the conditional delete survives.
                        if (conflict.logicalId && currentOutbox && expectedSeq !== null && currentOutbox.seq === expectedSeq) {
                            tx.delete('exportOutbox', conflict.logicalId);
                        }
                        tx.put('shadowConflicts', { ...conflict, status: 'resolved', resolution: 'delete-logical', resolvedAt: now });
                    });
                });
                await this._refreshStatusCache();
                return { conflictId, choice, status: 'resolved' };
            }
            if (choice === 'dismiss-keep-detached') {
                const now = this._clock();
                if (conflict.type === 'session-folder') {
                    // Missing-folder status stays intact; no child export runs because export skips missing containers.
                    const resolved = {
                        ...conflict,
                        status: 'resolved',
                        resolution: 'dismiss-keep-detached',
                        resolutionState: 'resolved-detached',
                        detached: true,
                        resolvedAt: now
                    };
                    await this._shadowStore.runTransaction(['shadowConflicts'], 'readwrite', tx => {
                        tx.put('shadowConflicts', resolved);
                    });
                    await this._refreshStatusCache();
                    return { conflictId, choice, status: 'resolved', resolutionState: 'resolved-detached' };
                }
                await this._runDomainExclusive(async () => {
                    const currentOutbox = conflict.logicalId ? await this._shadowStore.read('exportOutbox', conflict.logicalId) : null;
                    const currentLinks = await this._shadowStore.readAll('shadowLinks');
                    const bookmarkIds = new Set([
                        conflict.bookmarkId,
                        ...currentLinks.filter(link => link.logicalId === conflict.logicalId).map(link => link.bookmarkId)
                    ].filter(Boolean));
                    await this._shadowStore.runTransaction(['shadowLinks', 'exportOutbox', 'shadowConflicts'], 'readwrite', tx => {
                        for (const bookmarkId of bookmarkIds) tx.delete('shadowLinks', bookmarkId);
                        // Never delete newer outbox work: preserve flags/revision and only clear the stale bookmark mapping.
                        if (conflict.logicalId && currentOutbox) {
                            tx.put('exportOutbox', { ...currentOutbox, bookmarkId: null });
                        }
                        tx.put('shadowConflicts', { ...conflict, status: 'resolved', resolution: 'dismiss-keep-detached', resolvedAt: now });
                    });
                });
                await this._refreshStatusCache();
                return { conflictId, choice, status: 'resolved' };
            }
            if (choice === 'restore-bookmark') {
                if (!this._enabled) throw makeServiceError('Cannot restore bookmark while bookmark shadow is disabled', 'SHADOW_DISABLED');
                if (conflict.type === 'session-folder') {
                    if (!conflict.logicalId) throw makeServiceError(`Session-folder conflict ${conflictId} has no sessionId`, 'LOGICAL_NOT_FOUND');
                    const ctx = this._makeContext({ label: 'restore-session' });
                    try {
                        const rootBookmarkId = await this._rebuildSessionMirrorFromDomain(conflict.logicalId, conflict, ctx);
                        await this._refreshStatusCache();
                        return { conflictId, choice, status: 'resolved', bookmarkId: rootBookmarkId };
                    } finally {
                        this._endContext(ctx);
                    }
                }
                const node = conflict.logicalId ? await this._domain.getNode(conflict.logicalId) : null;
                if (!node) throw makeServiceError(`Logical node not found for conflict ${conflictId}`, 'LOGICAL_NOT_FOUND');
                const ctx = this._makeContext({ label: 'restore-bookmark' });
                try {
                    ctx.assertActive();
                    // Explicit restore is a repair path: live-verify the root so a moved/deleted root folder is
                    // replaced under the bookmarks bar instead of restoring into the external tree.
                    ctx.forceVerifyRoot = true;
                    const folderId = await this._ensureContainerFolder(node.containerId, ctx);
                    if (!folderId) throw makeServiceError('Container folder is unavailable for restore', 'CONTAINER_NOT_FOUND');
                    const oldLink = await this._shadowStore.getByIndex('shadowLinks', 'byLogicalId', node.logicalId);
                    const oldConflictLink = conflict.bookmarkId ? await this._shadowStore.read('shadowLinks', conflict.bookmarkId) : null;
                    const existingContainer = node.kind === 'group' ? await this._shadowStore.read('shadowContainers', node.logicalId) : null;
                    const outboxBefore = await this._shadowStore.read('exportOutbox', node.logicalId);
                    const expectedSeq = outboxBefore?.seq ?? null;
                    const anchor = await this._resolveAnchorForNode(node, folderId, ctx);
                    ctx.assertActive();
                    // Prefer an existing live bookmark from link/conflict/container over creating a duplicate.
                    const candidateIds = [...new Set([
                        oldLink?.bookmarkId,
                        oldConflictLink?.bookmarkId,
                        conflict.bookmarkId,
                        existingContainer?.bookmarkContainerId
                    ].filter(Boolean))];
                    let existingBookmark = null;
                    for (const candidateId of candidateIds) {
                        let candidate = null;
                        try {
                            candidate = await this._gateway.get(candidateId);
                        } catch {
                            candidate = null;
                        }
                        ctx.assertActive();
                        if (!candidate) continue;
                        if (node.kind === 'group' ? candidate.url == null : candidate.url != null) {
                            existingBookmark = candidate;
                            break;
                        }
                    }
                    const desired = this._desiredContent(node);
                    const persistRestoredMapping = async bookmark => {
                        const now = this._clock();
                        const newLink = {
                            bookmarkId: bookmark.id,
                            logicalId: node.logicalId,
                            kind: node.kind,
                            baseTitle: bookmark.title ?? desired.title,
                            baseUrl: node.kind === 'group' ? null : (bookmark.url ?? desired.url ?? null),
                            baseParentBookmarkId: bookmark.parentId ?? folderId,
                            lastExportedRevision: node.revision ?? 0,
                            updatedAt: now
                        };
                        const containerRecord = node.kind === 'group' ? {
                            containerId: node.logicalId,
                            bookmarkContainerId: bookmark.id,
                            baseOrderHash: existingContainer?.baseOrderHash ?? await computeBookmarkOrderHash([]),
                            status: 'ok',
                            updatedAt: now
                        } : null;
                        // Persist the new shadowLinks mapping BEFORE any conditional outbox acknowledgement and,
                        // for creates, BEFORE assertActive so cancellation right after gateway.create never orphans.
                        await this._shadowStore.runTransaction(['shadowLinks', 'shadowContainers'], 'readwrite', tx => {
                            if (oldLink && oldLink.bookmarkId !== bookmark.id) tx.delete('shadowLinks', oldLink.bookmarkId);
                            if (oldConflictLink && oldConflictLink.bookmarkId !== bookmark.id) tx.delete('shadowLinks', oldConflictLink.bookmarkId);
                            tx.put('shadowLinks', newLink);
                            if (containerRecord) tx.put('shadowContainers', containerRecord);
                        });
                    };
                    let bookmark;
                    let mappingPersisted = false;
                    if (existingBookmark) {
                        bookmark = existingBookmark;
                        if (node.kind === 'group') {
                            if ((bookmark.title ?? '') !== desired.title) {
                                bookmark = await this._writeBookmark(ctx, 'update', bookmark.id, { title: desired.title });
                                ctx.assertActive();
                            }
                        } else {
                            const changes = {};
                            if ((bookmark.title ?? '') !== desired.title) changes.title = desired.title;
                            if ((bookmark.url ?? null) !== desired.url) changes.url = desired.url ?? '';
                            if (Object.keys(changes).length > 0) {
                                bookmark = await this._writeBookmark(ctx, 'update', bookmark.id, changes);
                                ctx.assertActive();
                            }
                        }
                        let destinationIndex = null;
                        if (bookmark.parentId !== folderId) {
                            destinationIndex = await this._computeRequestedIndex(bookmark, anchor, folderId, ctx);
                        } else if (anchor.anchorBookmarkId) {
                            const anchorBookmark = anchor.anchorBookmark ?? await this._gateway.get(anchor.anchorBookmarkId);
                            ctx.assertActive();
                            if (anchorBookmark.parentId !== folderId) throw new Error(`Anchor bookmark ${anchor.anchorBookmarkId} left target folder`);
                            const oldIndex = bookmark.index;
                            const anchorPosWithoutMover = anchorBookmark.index - (oldIndex < anchorBookmark.index ? 1 : 0);
                            const desiredFinal = anchor.relation === 'after' ? anchorPosWithoutMover + 1 : anchorPosWithoutMover;
                            if (oldIndex !== desiredFinal) destinationIndex = await this._computeRequestedIndex(bookmark, anchor, folderId, ctx);
                        }
                        if (destinationIndex !== null) {
                            bookmark = await this._writeBookmark(ctx, 'move', bookmark.id, { parentId: folderId, index: destinationIndex });
                            ctx.assertActive();
                        }
                    } else {
                        let index;
                        if (anchor.anchorBookmarkId) {
                            const anchorNode = anchor.anchorBookmark ?? await this._gateway.get(anchor.anchorBookmarkId);
                            ctx.assertActive();
                            if (anchorNode.parentId !== folderId) throw new Error(`Anchor bookmark ${anchor.anchorBookmarkId} left target folder`);
                            index = anchor.relation === 'before' ? anchorNode.index : anchorNode.index + 1;
                        } else if (anchor.relation === 'before') {
                            index = 0;
                        }
                        const details = { parentId: folderId, title: desired.title };
                        if (node.kind === 'tab') details.url = desired.url ?? node.url ?? '';
                        if (index !== undefined) details.index = index;
                        bookmark = await this._writeBookmark(ctx, 'create', details);
                        // Persist the created bookmark's mapping immediately before the cancellation assert; a retry
                        // finds oldLink by logicalId and reuses this bookmark instead of creating a second one.
                        await persistRestoredMapping(bookmark);
                        mappingPersisted = true;
                        ctx.assertActive();
                    }
                    if (!mappingPersisted) await persistRestoredMapping(bookmark);
                    // Conditional outbox cleanup inside domain.runExclusive; never delete newer outbox work.
                    await this._runDomainExclusive(async () => {
                        const currentOutbox = await this._shadowStore.read('exportOutbox', node.logicalId);
                        const resolvedAt = this._clock();
                        await this._shadowStore.runTransaction(['exportOutbox', 'shadowConflicts'], 'readwrite', tx => {
                            if (currentOutbox && expectedSeq !== null && currentOutbox.seq === expectedSeq) {
                                tx.delete('exportOutbox', node.logicalId);
                            }
                            tx.put('shadowConflicts', { ...conflict, status: 'resolved', resolution: 'restore-bookmark', resolvedAt });
                        });
                    });
                    ctx.touched.add(node.containerId);
                    ctx.cleanSuccess = true;
                    await this._refreshTouchedContainerHashes(ctx);
                    await this._refreshStatusCache();
                    return { conflictId, choice, status: 'resolved', bookmarkId: bookmark.id };
                } finally {
                    this._endContext(ctx);
                }
            }
            throw new RangeError(`Unsupported conflict resolution choice: ${choice}`);
        });
    }

    async dispose() {
        if (this._disposePromise) return this._disposePromise;
        this._disposed = true;
        this._cancelActivePasses();
        this._clearAllTimers();
        if (this._maintenanceFence) {
            const fence = this._maintenanceFence;
            this._maintenanceFence = null;
            fence.release();
        }
        for (const unsubscribe of this._unsubscribers) {
            try {
                unsubscribe();
            } catch { /* listener removal is best effort during teardown */ }
        }
        this._unsubscribers = [];
        // Await both active operation work and inbox serial work; allSettled prevents cancellation cleanup hanging dispose.
        this._disposePromise = Promise.allSettled([this._operationTail, this._inboxQueue]).then(() => undefined);
        return this._disposePromise;
    }
}

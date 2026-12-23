// Pure Smart Bookmark Shadow planners.
// This milestone intentionally contains only side-effect-free decisions and simulations: no chrome.bookmarks calls, no IndexedDB access, and no BookmarkShadowCoordinator.
// The later integration lane composes these functions inside the coordinator, repository and importer; keeping them pure makes conflict and ordering rules exhaustively testable.

const OUTBOX_FLAG_KEYS = ['dirtyContent', 'dirtyPosition', 'dirtyGroupMeta'];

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

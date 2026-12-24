// Bookmark-facing foundation for the InfiniTabs core redesign.
// This module wraps the injected chrome.bookmarks API, returns frozen plain snapshots, wraps every failure with operation context and a preserved cause, and keeps Chromium's bookmark-specific pre-removal move-index semantics explicit instead of reusing native tab final-index semantics.
// No IndexedDB or logical-repository code lives here; later integration lanes inject this gateway into BookmarkShadowCoordinator and the importer.

/**
 * Error raised for any failed BookmarkGateway operation or unavailable bookmark API.
 * The original Chrome error is preserved in `cause`; `operation`, `bookmarkId`, `parentId` and `eventName` carry actionable context without swallowing failures.
 */
export class BookmarkGatewayError extends Error {
    constructor(message, { operation = null, bookmarkId = null, parentId = null, eventName = null, cause = null } = {}) {
        super(message, cause ? { cause } : undefined);
        this.name = 'BookmarkGatewayError';
        this.operation = operation;
        this.bookmarkId = bookmarkId;
        this.parentId = parentId;
        this.eventName = eventName;
    }
}

function assertParentId(value, name) {
    if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} must be a non-empty string`);
}

function assertNonNegativeInteger(value, name) {
    if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError(`${name} must be an integer`);
    if (value < 0) throw new RangeError(`${name} must be at least 0`);
}

/**
 * Computes the effective resulting index of a Chromium bookmark move from a destination index expressed in Chromium's pre-removal coordinate space.
 * Chromium measures `requestedIndex` against the destination children before the moved node is removed: for a same-parent move with `currentIndex < requestedIndex`, the source occupied one slot before the insertion point, so the resulting post-removal index is `requestedIndex - 1`; all other cases keep `requestedIndex`.
 * `destinationLength` is the optional number of children in the destination parent before removal. When supplied, `requestedIndex` is clamped to the pre-removal bounds [0, destinationLength] before applying Chromium's rule so callers can validate boundaries before invoking `chrome.bookmarks.move`; for same-parent moves `currentIndex` must also be a valid pre-removal child index (< destinationLength) and otherwise a RangeError is thrown. Cross-parent moves are not bounded by `destinationLength` because the source lives in another parent.
 * The return value is the expected POST-removal index of the moved node (what Chromium reports as the moved node's `index`), matching real Chromium behavior; it is not an additional adjustment to pass back into `bookmarks.move`. `BookmarkGateway.move` deliberately forwards the caller's API destination index unchanged (in pre-removal coordinates).
 * @param {{ currentParentId: string, currentIndex: number, destinationParentId: string, requestedIndex: number, destinationLength?: number }} input
 * @returns {number}
 */
export function computeBookmarkMoveIndex({ currentParentId, currentIndex, destinationParentId, requestedIndex, destinationLength } = {}) {
    assertParentId(currentParentId, 'currentParentId');
    assertParentId(destinationParentId, 'destinationParentId');
    assertNonNegativeInteger(currentIndex, 'currentIndex');
    assertNonNegativeInteger(requestedIndex, 'requestedIndex');
    let clampedRequestedIndex = requestedIndex;
    const sameParent = currentParentId === destinationParentId;
    if (destinationLength !== undefined) {
        assertNonNegativeInteger(destinationLength, 'destinationLength');
        // Same-parent source indices occupy slots 0..destinationLength - 1; a currentIndex at or beyond the stated length is inconsistent pre-removal state and would make the forward adjustment meaningless.
        if (sameParent && currentIndex >= destinationLength) {
            throw new RangeError(`currentIndex must be less than destinationLength for same-parent moves; got currentIndex=${currentIndex} destinationLength=${destinationLength}`);
        }
        clampedRequestedIndex = Math.min(requestedIndex, destinationLength);
    }
    return sameParent && currentIndex < clampedRequestedIndex ? clampedRequestedIndex - 1 : clampedRequestedIndex;
}

function cloneAndFreeze(value, seen = new WeakMap()) {
    // Chrome API nodes are plain JSON-like trees. Deep-clone them into fresh plain objects, drop undefined values, and freeze every level so callers cannot mutate browser-owned or cached state through a snapshot.
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (Array.isArray(value)) {
        const copy = value.map(item => cloneAndFreeze(item, seen));
        seen.set(value, copy);
        return Object.freeze(copy);
    }
    const copy = {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const entry = value[key];
        if (entry === undefined) continue;
        copy[key] = cloneAndFreeze(entry, seen);
    }
    return Object.freeze(copy);
}

function pickDefined(source, keys) {
    const result = {};
    for (const key of keys) {
        if (source[key] !== undefined) result[key] = source[key];
    }
    return result;
}

/**
 * Thin, promise-based gateway over an injected `chrome` object's `bookmarks` API.
 * All read methods return frozen plain snapshots; all mutating methods return frozen snapshots of the affected node where Chrome does, and never call getSubTree implicitly.
 */
export class BookmarkGateway {
    constructor({ chrome } = {}) {
        if (!chrome || typeof chrome !== 'object') throw new TypeError('BookmarkGateway requires a chrome object');
        this.chrome = chrome;
    }

    _bookmarks() {
        return this.chrome?.bookmarks;
    }

    async _invoke(operation, args, context = {}) {
        const bookmarks = this._bookmarks();
        if (!bookmarks || typeof bookmarks[operation] !== 'function') {
            throw new BookmarkGatewayError(`BookmarkGateway.${operation} failed: chrome.bookmarks.${operation} is unavailable`, { operation, ...context });
        }
        try {
            return await bookmarks[operation](...args);
        } catch (error) {
            const details = [];
            if (context.bookmarkId !== undefined && context.bookmarkId !== null) details.push(`bookmarkId=${context.bookmarkId}`);
            if (context.parentId !== undefined && context.parentId !== null) details.push(`parentId=${context.parentId}`);
            const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
            const causeMessage = error instanceof Error ? error.message : String(error);
            throw new BookmarkGatewayError(`BookmarkGateway.${operation} failed for chrome.bookmarks.${operation}${suffix}: ${causeMessage}`, { operation, ...context, cause: error instanceof Error ? error : null });
        }
    }

    _snapshotResult(result, operation, context) {
        if (result === null || result === undefined) {
            throw new BookmarkGatewayError(`BookmarkGateway.${operation} failed: chrome.bookmarks.${operation} returned no bookmark node`, { operation, ...context });
        }
        return cloneAndFreeze(result);
    }

    _unwrapResult(result, operation, context) {
        if (!Array.isArray(result) || result.length === 0) {
            throw new BookmarkGatewayError(`BookmarkGateway.${operation} failed: chrome.bookmarks.${operation} returned no bookmark node`, { operation, ...context });
        }
        return cloneAndFreeze(result[0]);
    }

    /**
     * Reads one bookmark node by ID (`get(id)` returns a single frozen snapshot) or an ordered list of IDs (`get(idList)` returns a frozen array of frozen snapshots), accepting either overload to mirror chrome.bookmarks.get.
     */
    async get(idOrIdList) {
        if (Array.isArray(idOrIdList)) {
            const ids = [...idOrIdList];
            const result = await this._invoke('get', [ids]);
            if (!Array.isArray(result)) {
                throw new BookmarkGatewayError('BookmarkGateway.get failed: chrome.bookmarks.get returned a non-array result', { operation: 'get' });
            }
            return Object.freeze(result.map(node => cloneAndFreeze(node)));
        }
        const result = await this._invoke('get', [idOrIdList], { bookmarkId: idOrIdList });
        return this._unwrapResult(result, 'get', { bookmarkId: idOrIdList });
    }

    async getChildren(id) {
        const result = await this._invoke('getChildren', [id], { bookmarkId: id });
        if (!Array.isArray(result)) {
            throw new BookmarkGatewayError('BookmarkGateway.getChildren failed: chrome.bookmarks.getChildren returned a non-array result', { operation: 'getChildren', bookmarkId: id });
        }
        return Object.freeze(result.map(node => cloneAndFreeze(node)));
    }

    /**
     * Reads a full bookmark subtree. Allowed only on importer/restore paths and explicit user restore; ordinary move/update/read helpers never call it.
     */
    async getSubTree(id) {
        const result = await this._invoke('getSubTree', [id], { bookmarkId: id });
        return this._unwrapResult(result, 'getSubTree', { bookmarkId: id });
    }

    async create(details) {
        if (!details || typeof details !== 'object') throw new BookmarkGatewayError('BookmarkGateway.create failed: details must be an object', { operation: 'create' });
        const payload = pickDefined(details, ['parentId', 'index', 'title', 'url']);
        const result = await this._invoke('create', [payload], { parentId: payload.parentId });
        return this._snapshotResult(result, 'create', { parentId: payload.parentId });
    }

    async update(id, changes) {
        if (!changes || typeof changes !== 'object') throw new BookmarkGatewayError('BookmarkGateway.update failed: changes must be an object', { operation: 'update', bookmarkId: id });
        const payload = pickDefined(changes, ['title', 'url']);
        const result = await this._invoke('update', [id, payload], { bookmarkId: id });
        return this._snapshotResult(result, 'update', { bookmarkId: id });
    }

    /**
     * Moves a bookmark using Chromium's pre-removal destination-index semantics. Callers that compute a desired position should clamp and understand boundary indices with computeBookmarkMoveIndex before calling (its return value is the expected post-removal index, not a replacement argument); this method deliberately forwards the caller's API destination index unchanged without applying native tab final-destination logic.
     */
    async move(id, destination) {
        if (!destination || typeof destination !== 'object') throw new BookmarkGatewayError('BookmarkGateway.move failed: destination must be an object', { operation: 'move', bookmarkId: id });
        const payload = pickDefined(destination, ['parentId', 'index']);
        const result = await this._invoke('move', [id, payload], { bookmarkId: id, parentId: payload.parentId });
        return this._snapshotResult(result, 'move', { bookmarkId: id, parentId: payload.parentId });
    }

    async remove(id) {
        await this._invoke('remove', [id], { bookmarkId: id });
    }

    /**
     * Registers a bookmark event listener and returns an idempotent unsubscribe function. Missing event APIs fail with BookmarkGatewayError instead of silently dropping subscriptions.
     */
    subscribe(eventName, listener) {
        if (typeof listener !== 'function') throw new TypeError(`${eventName} subscription requires a function listener`);
        const event = this._bookmarks()?.[eventName];
        if (!event || typeof event.addListener !== 'function') {
            throw new BookmarkGatewayError(`BookmarkGateway.subscribe failed: chrome.bookmarks.${eventName} is unavailable`, { operation: 'subscribe', eventName });
        }
        event.addListener(listener);
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            if (typeof event.removeListener === 'function') event.removeListener(listener);
        };
    }

    onCreated(listener) { return this.subscribe('onCreated', listener); }
    onChanged(listener) { return this.subscribe('onChanged', listener); }
    onMoved(listener) { return this.subscribe('onMoved', listener); }
    onRemoved(listener) { return this.subscribe('onRemoved', listener); }
    onChildrenReordered(listener) { return this.subscribe('onChildrenReordered', listener); }
    onImportBegan(listener) { return this.subscribe('onImportBegan', listener); }
    onImportEnded(listener) { return this.subscribe('onImportEnded', listener); }
}

/**
 * Stable Chromium bookmark folder IDs used by desktop roots. Runtime discovery prefers the actual children of the
 * bookmark root ('0') because some Chromium builds omit Mobile Bookmarks ('3').
 */
export const TOP_LEVEL_BOOKMARK_FOLDER_IDS = Object.freeze(['1', '2', '3']);

/** Returns true when parentId is one of Chromium's stable top-level bookmark folders. */
export function isTopLevelBookmarkFolderParent(parentId) {
    return parentId !== undefined && parentId !== null && TOP_LEVEL_BOOKMARK_FOLDER_IDS.includes(String(parentId));
}

/**
 * Lists the actual top-level bookmark folder IDs present in this profile by reading the bookmark root's children.
 * Falls back to Bookmarks bar + Other Bookmarks IDs for minimal mocks when root discovery is unavailable.
 */
export async function discoverTopLevelBookmarkFolderIds(gateway) {
    if (!gateway || typeof gateway.getChildren !== 'function') {
        throw new TypeError('discoverTopLevelBookmarkFolderIds requires a BookmarkGateway-compatible gateway');
    }
    try {
        const children = await gateway.getChildren('0');
        const ids = (Array.isArray(children) ? children : [])
            .filter(child => child && child.url == null && child.id !== undefined && child.id !== null)
            .map(child => String(child.id));
        if (ids.length > 0) return ids;
    } catch {
        // Minimal injected gateways may only implement fixed top-level IDs; fall back to the standard desktop folders.
    }
    return ['1', '2'];
}

/**
 * Discovers existing InfiniTabs bookmark roots under the profile's top-level bookmark folders in O(root children) calls
 * (never a whole-tree getSubTree scan). Exact current-title folders are returned before legacy LazyTabs folders; within
 * each title the actual top-level order is preserved (Bookmarks bar, then Other Bookmarks/Mobile if present).
 * @returns {Promise<{ rootId: string|null, candidates: Array<object> }>}
 */
export async function discoverBookmarkRootFolders(gateway, {
    rootTitle = 'InfiniTabs Sessions',
    oldTitle = 'LazyTabs Sessions',
    topLevelFolderIds = null
} = {}) {
    if (!gateway || typeof gateway.getChildren !== 'function') {
        throw new TypeError('discoverBookmarkRootFolders requires a BookmarkGateway-compatible gateway');
    }
    const folderIds = Array.isArray(topLevelFolderIds) && topLevelFolderIds.length > 0
        ? topLevelFolderIds
        : await discoverTopLevelBookmarkFolderIds(gateway);
    const matches = [];
    for (const parentId of folderIds) {
        const children = await gateway.getChildren(parentId);
        for (const child of Array.isArray(children) ? children : []) {
            if (!child || (child.url !== undefined && child.url !== null)) continue;
            if (child.title !== rootTitle && child.title !== oldTitle) continue;
            matches.push({ ...child, parentId: child.parentId ?? parentId });
        }
    }
    const exact = matches.filter(candidate => candidate.title === rootTitle);
    const legacy = matches.filter(candidate => candidate.title === oldTitle);
    const ordered = [...exact, ...legacy];
    return { rootId: ordered[0]?.id ?? null, candidates: ordered };
}

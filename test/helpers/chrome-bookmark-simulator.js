// Stateful in-memory Chrome bookmarks simulator for exact unit tests.
// It mirrors the parts of chrome.bookmarks used by BookmarkGateway and the bookmark planners:
// generated string bookmark IDs, Chromium's pre-removal move-index semantics, plain snapshots,
// and deterministic event records plus listener dispatch for onCreated/onChanged/onMoved/onRemoved/onChildrenReordered.
// It is test-only infrastructure and is never imported by production modules.

export class SimulatedBookmarkEvent {
    // A tiny Event-like wrapper matching the addListener/removeListener surface of chrome.bookmarks events.
    constructor(type) {
        this.type = type;
        this.listeners = new Set();
    }

    addListener(listener) {
        if (typeof listener !== 'function') throw new TypeError(`${this.type}.addListener requires a function`);
        this.listeners.add(listener);
    }

    removeListener(listener) {
        this.listeners.delete(listener);
    }

    hasListener(listener) {
        return this.listeners.has(listener);
    }

    emit(...args) {
        // Copy listeners first so a listener that unsubscribes itself during dispatch behaves like Chrome events.
        for (const listener of [...this.listeners]) listener(...args);
    }
}

export class ChromeBookmarkSimulator {
    // The simulator exposes the same async method names as chrome.bookmarks so it can be injected directly as { bookmarks: simulator }.
    constructor(options = {}) {
        this.idPrefix = options.idPrefix ?? 'bm-';
        this.nextId = options.idStart ?? 1;
        this.now = typeof options.now === 'function' ? options.now : () => Date.now();
        this._nodes = new Map();
        this.events = [];
        this.onCreated = new SimulatedBookmarkEvent('onCreated');
        this.onChanged = new SimulatedBookmarkEvent('onChanged');
        this.onMoved = new SimulatedBookmarkEvent('onMoved');
        this.onRemoved = new SimulatedBookmarkEvent('onRemoved');
        this.onChildrenReordered = new SimulatedBookmarkEvent('onChildrenReordered');
        this._createDefaultRoots();
    }

    _createDefaultRoots() {
        // Mirror Chromium's stable built-in tree IDs: 0 root, 1 bookmarks bar, 2 other bookmarks, 3 mobile bookmarks.
        const timestamp = this.now();
        this._nodes.set('0', { id: '0', title: '', children: ['1', '2', '3'], dateAdded: timestamp });
        this._nodes.set('1', { id: '1', parentId: '0', title: 'Bookmarks bar', children: [], dateAdded: timestamp });
        this._nodes.set('2', { id: '2', parentId: '0', title: 'Other bookmarks', children: [], dateAdded: timestamp });
        this._nodes.set('3', { id: '3', parentId: '0', title: 'Mobile bookmarks', children: [], dateAdded: timestamp });
    }

    _requireNode(id) {
        const node = this._nodes.get(id);
        if (!node) throw new Error("Can't find bookmark for id.");
        return node;
    }

    _requireFolder(id) {
        const node = this._nodes.get(id);
        if (!node || !Array.isArray(node.children)) throw new Error("Can't find parent bookmark for id.");
        return node;
    }

    _indexInParent(node) {
        if (node.parentId === undefined) return undefined;
        const parent = this._nodes.get(node.parentId);
        return parent && Array.isArray(parent.children) ? parent.children.indexOf(node.id) : undefined;
    }

    _snapshot(id, { includeChildren = false, omitPlacement = false } = {}) {
        // Return fresh plain objects (never internal node references) so callers cannot mutate simulator state accidentally.
        const node = this._requireNode(id);
        const snapshot = { id: node.id };
        if (!omitPlacement && node.parentId !== undefined) {
            snapshot.parentId = node.parentId;
            snapshot.index = this._indexInParent(node);
        }
        snapshot.title = node.title;
        if (node.url !== undefined) snapshot.url = node.url;
        snapshot.dateAdded = node.dateAdded;
        if (Array.isArray(node.children)) snapshot.dateGroupModified = node.dateGroupModified ?? node.dateAdded;
        snapshot.syncing = false;
        if (includeChildren && Array.isArray(node.children)) {
            snapshot.children = node.children.map(childId => this._snapshot(childId, { includeChildren: true }));
        }
        return snapshot;
    }

    _recordEvent(type, record, event, listenerArgs) {
        // Record every event as a plain object for assertions, then dispatch the Chrome-shaped arguments to listeners.
        this.events.push({ type, ...record });
        event.emit(...listenerArgs);
    }

    clearEvents() {
        this.events.length = 0;
    }

    _isDescendant(candidateId, ancestorId) {
        // Walk parent links upward from candidate; bookmark trees are shallow but this remains O(depth).
        let current = this._nodes.get(candidateId);
        while (current) {
            if (current.id === ancestorId) return true;
            if (current.parentId === undefined) return false;
            current = this._nodes.get(current.parentId);
        }
        return false;
    }

    async get(idOrIdList) {
        const ids = Array.isArray(idOrIdList) ? idOrIdList : [idOrIdList];
        return ids.map(id => this._snapshot(id));
    }

    async getChildren(id) {
        const node = this._requireFolder(id);
        return node.children.map(childId => this._snapshot(childId));
    }

    async getSubTree(id) {
        this._requireNode(id);
        return [this._snapshot(id, { includeChildren: true })];
    }

    async getTree() {
        return [this._snapshot('0', { includeChildren: true })];
    }

    async create(details) {
        if (!details || typeof details !== 'object') throw new TypeError('create requires a details object');
        const parent = this._requireFolder(details.parentId);
        if (details.title !== undefined && typeof details.title !== 'string') throw new TypeError('title must be a string');
        if (details.url !== undefined && typeof details.url !== 'string') throw new TypeError('url must be a string');
        if (details.index !== undefined) {
            if (typeof details.index !== 'number' || !Number.isInteger(details.index)) throw new TypeError('index must be an integer');
            if (details.index < 0) throw new Error('Value must be at least 0.');
            if (details.index > parent.children.length) throw new Error('Index out of bounds.');
        }
        const index = details.index ?? parent.children.length;
        const id = `${this.idPrefix}${this.nextId++}`;
        const timestamp = this.now();
        const node = { id, parentId: parent.id, title: details.title ?? '', dateAdded: timestamp };
        if (details.url !== undefined) {
            node.url = details.url;
        } else {
            node.children = [];
            node.dateGroupModified = timestamp;
        }
        this._nodes.set(id, node);
        parent.children.splice(index, 0, id);
        const bookmark = this._snapshot(id);
        this._recordEvent('created', { bookmarkId: id, bookmark }, this.onCreated, [id, bookmark]);
        return bookmark;
    }

    async update(id, changes) {
        const node = this._requireNode(id);
        if (!changes || typeof changes !== 'object') throw new TypeError('update requires a changes object');
        const changeInfo = {};
        if (Object.prototype.hasOwnProperty.call(changes, 'title') && changes.title !== undefined) {
            if (typeof changes.title !== 'string') throw new TypeError('title must be a string');
            node.title = changes.title;
            changeInfo.title = changes.title;
        }
        if (Object.prototype.hasOwnProperty.call(changes, 'url') && changes.url !== undefined) {
            if (Array.isArray(node.children)) throw new Error("Can't set URL of a bookmark folder.");
            if (typeof changes.url !== 'string') throw new TypeError('url must be a string');
            node.url = changes.url;
            changeInfo.url = changes.url;
        }
        if (Array.isArray(node.children)) node.dateGroupModified = this.now();
        const bookmark = this._snapshot(id);
        this._recordEvent('changed', { bookmarkId: id, changeInfo, bookmark }, this.onChanged, [id, changeInfo]);
        return bookmark;
    }

    async move(id, destination) {
        const node = this._requireNode(id);
        if (node.parentId === undefined) throw new Error("Can't modify the root bookmark.");
        if (!destination || typeof destination !== 'object') throw new TypeError('move requires a destination object');
        const oldParentId = node.parentId;
        const oldParent = this._requireFolder(oldParentId);
        const oldIndex = oldParent.children.indexOf(id);
        const destinationParentId = destination.parentId ?? oldParentId;
        const newParent = this._requireFolder(destinationParentId);
        if (destinationParentId === id || this._isDescendant(destinationParentId, id)) throw new Error("Can't move a folder into itself or a descendant.");
        const sameParent = destinationParentId === oldParentId;
        // Chromium measures the destination index against the destination children before the source is removed.
        // That pre-removal array has destinationParent.children.length entries; when moving forward inside the same parent, the source occupies one slot before the insertion point.
        const destinationPreRemovalLength = newParent.children.length;
        let requestedIndex;
        if (destination.index === undefined) {
            requestedIndex = destinationPreRemovalLength;
        } else {
            if (typeof destination.index !== 'number' || !Number.isInteger(destination.index)) throw new TypeError('index must be an integer');
            if (destination.index < 0) throw new Error('Value must be at least 0.');
            if (destination.index > destinationPreRemovalLength) throw new Error('Index out of bounds.');
            requestedIndex = destination.index;
        }
        // Apply Chromium's exact adjustment rule: same-parent forward moves shift down by one after removing the source.
        const finalIndex = sameParent && oldIndex < requestedIndex ? requestedIndex - 1 : requestedIndex;
        oldParent.children.splice(oldIndex, 1);
        if (sameParent) {
            oldParent.children.splice(finalIndex, 0, id);
        } else {
            newParent.children.splice(requestedIndex, 0, id);
            node.parentId = destinationParentId;
            const timestamp = this.now();
            oldParent.dateGroupModified = timestamp;
            newParent.dateGroupModified = timestamp;
        }
        const bookmark = this._snapshot(id);
        // Chrome emits onMoved only when the parent or final index actually changes; no-op moves remain silent.
        if (!sameParent || finalIndex !== oldIndex) {
            const moveInfo = { parentId: destinationParentId, index: finalIndex, oldParentId, oldIndex };
            this._recordEvent('moved', { bookmarkId: id, moveInfo, bookmark }, this.onMoved, [id, moveInfo]);
        }
        return bookmark;
    }

    async reorderChildren(parentId, orderedChildIds) {
        // Simulator-only helper for external onChildrenReordered tests; validates that orderedChildIds is a permutation of the current children.
        const parent = this._requireFolder(parentId);
        if (!Array.isArray(orderedChildIds) || orderedChildIds.length !== parent.children.length) throw new RangeError('orderedChildIds must match the current child count');
        const current = new Set(parent.children);
        if (new Set(orderedChildIds).size !== orderedChildIds.length || orderedChildIds.some(id => !current.has(id))) throw new RangeError('orderedChildIds must be a permutation of current children');
        parent.children = [...orderedChildIds];
        const reorderInfo = { childIds: [...orderedChildIds] };
        this._recordEvent('childrenReordered', { bookmarkId: parentId, reorderInfo }, this.onChildrenReordered, [parentId, reorderInfo]);
        return this._snapshot(parentId, { includeChildren: true });
    }

    async remove(id) {
        const node = this._requireNode(id);
        if (node.parentId === undefined) throw new Error("Can't modify the root bookmark.");
        const parent = this._requireFolder(node.parentId);
        if (Array.isArray(node.children) && node.children.length > 0) throw new Error("Can't remove non-empty folder (use recursive to force).");
        const index = parent.children.indexOf(id);
        parent.children.splice(index, 1);
        this._nodes.delete(id);
        // Chrome's removed node snapshot omits parentId and index; removeInfo carries both for the removed child.
        const removedNode = { id: node.id, title: node.title, dateAdded: node.dateAdded, syncing: false };
        if (node.url !== undefined) removedNode.url = node.url;
        const removeInfo = { parentId: parent.id, index, node: removedNode };
        this._recordEvent('removed', { bookmarkId: id, removeInfo }, this.onRemoved, [id, removeInfo]);
    }

    async removeTree(id) {
        const node = this._requireNode(id);
        if (node.parentId === undefined) throw new Error("Can't modify the root bookmark.");
        const collect = (nodeId) => {
            const current = this._requireNode(nodeId);
            const descendants = Array.isArray(current.children) ? [...current.children] : [];
            for (const childId of descendants) collect(childId);
            const parent = this._requireFolder(current.parentId);
            const index = parent.children.indexOf(nodeId);
            parent.children.splice(index, 1);
            this._nodes.delete(nodeId);
            if (Array.isArray(current.children)) current.children = [];
            const removedNode = { id: current.id, title: current.title, dateAdded: current.dateAdded, syncing: false };
            if (current.url !== undefined) removedNode.url = current.url;
            const removeInfo = { parentId: parent.id, index, node: removedNode };
            this._recordEvent('removed', { bookmarkId: nodeId, removeInfo }, this.onRemoved, [nodeId, removeInfo]);
        };
        collect(id);
    }
}

export function createChromeBookmarkSimulator(options) {
    return new ChromeBookmarkSimulator(options);
}

export default ChromeBookmarkSimulator;

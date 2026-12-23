// SidebarSessionView is the incremental, bounded view model for the sidebar tab tree.
// It owns only the loaded pages around the viewport (never the full N-item session), applies
// LOGICAL_NODES_CHANGED deltas to affected rows, and drives a small injected row renderer.
// It is intentionally free of DOM globals so the same class runs in Node tests and in the extension page.

import { parseGroupTitle } from './utils.js';

// Bridge maxPageSize is 200 and GET_LOGICAL_ITEMS caps at 500 ids. Keep local limits conservative
// so the view itself can never request an unbounded page or a full-session array during normal use.
const BRIDGE_MAX_PAGE_SIZE = 200;
const MAX_LOGICAL_ITEM_BATCH = 500;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_CACHED_ITEMS = 2000;
const DEFAULT_OVERSCAN = 20;
const DEFAULT_ROW_HEIGHT = 32;
const DEFAULT_SEARCH_DEBOUNCE_MS = 200;
const DEFAULT_REFRESH_DELAY_MS = 20;
// Group hydration is lazy: a single root-page operation may load at most two visible group pages.
const MAX_GROUP_HYDRATION_FETCHES = 2;
// Initial labels use a spacing of 2^20; it is used for constant-time deep rank estimates and as a fallback step.
const FALLBACK_LABEL_STEP = 1048576;
const MAX_SAFE_LABEL = Number.MAX_SAFE_INTEGER;

/** Defensive fallback renderer so the view stays usable before a DOM adapter is attached. */
class NullRowRenderer {
    renderWindow() { this.count = 0; }
    patchRow() {}
    insertRow() { this.count = (this.count ?? 0) + 1; }
    moveRow() {}
    removeRow() { this.count = Math.max(0, (this.count ?? 0) - 1); }
    getRenderedRowCount() { return this.count ?? 0; }
    getViewport() { return { scrollTop: 0, height: 600 }; }
}

/**
 * Computes a numeric label estimate for a virtual row offset using the loaded label span.
 * This is only used for cursor-based region seeks (afterLabel/beforeLabel); it never scans the
 * container from rank 0 and never asks for more than one bounded page.
 */
function medianLabelStep(items = []) {
    // Median adjacent label gap is robust to a few wider gaps left by local deletions/insertions in a bounded page.
    const gaps = [];
    for (let index = 1; index < items.length; index += 1) {
        const before = items[index - 1]?.label;
        const after = items[index]?.label;
        if (Number.isSafeInteger(before) && Number.isSafeInteger(after) && after > before) {
            gaps.push(after - before);
        }
    }
    if (gaps.length === 0) return FALLBACK_LABEL_STEP;
    gaps.sort((left, right) => left - right);
    return Math.max(1, gaps[Math.floor(gaps.length / 2)]);
}

function estimateLabelFromAnchor(anchorLabel, anchorRow, targetRow, items = []) {
    const step = medianLabelStep(items);
    const estimated = Math.round(anchorLabel + (targetRow - anchorRow) * step);
    return Math.min(MAX_SAFE_LABEL, Math.max(0, Number.isFinite(estimated) ? estimated : 0));
}

/** Constant-time approximate row rank from a container label (labels normally step by 2^20 from one). */
function estimateAbsoluteRowFromLabel(label, maxRows = null) {
    if (!Number.isSafeInteger(label) || label < 0) return 0;
    const estimate = Math.max(0, Math.round(label / FALLBACK_LABEL_STEP) - 1);
    if (Number.isSafeInteger(maxRows) && maxRows > 0) return Math.min(estimate, Math.max(0, maxRows - 1));
    return estimate;
}

/** OR-term matcher matching the sidebar's local search semantics for search-result maintenance. */
function nodeMatchesQuery(node, query) {
    if (!node) return false;
    const regex = /"([^"]+)"|(\S+)/g;
    const terms = [];
    let match;
    while ((match = regex.exec(String(query ?? ''))) !== null) {
        terms.push(((match[1] ?? match[2]) || '').toLowerCase());
    }
    if (terms.length === 0) return false;
    const title = String(node.kind === 'group' ? (node.name ?? '') : (node.title ?? '')).toLowerCase();
    const url = String(node.url ?? '').toLowerCase();
    return terms.some(term => title.includes(term) || url.includes(term));
}

/** Normalizes bridge/repository node records without inventing fields the core contract pins. */
function normalizeNode(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.logicalId !== 'string') return null;
    const node = { ...raw };
    if (node.kind !== 'group') node.kind = node.kind ?? 'tab';
    if (Array.isArray(raw.liveTabIds)) node.liveTabIds = [...raw.liveTabIds];
    return node;
}

function normalizeContainerPage(page, containerId, fallbackChildCount = 0) {
    const items = Array.isArray(page?.items)
        ? page.items.map(normalizeNode).filter(Boolean)
        : [];
    return {
        containerId: page?.containerId ?? containerId,
        items,
        hasMoreBefore: Boolean(page?.hasMoreBefore),
        hasMoreAfter: Boolean(page?.hasMoreAfter),
        childCount: Number.isSafeInteger(page?.childCount) ? page.childCount : fallbackChildCount
    };
}

function groupDisplay(node) {
    if (node.name !== undefined && node.name !== null) {
        return { name: String(node.name), color: String(node.color || 'grey').toLowerCase() };
    }
    const parsed = parseGroupTitle(String(node.title || ''));
    return { name: parsed.name, color: String(node.color || parsed.color || 'grey').toLowerCase() };
}

export class SidebarSessionView {
    /**
     * @param {object} options
     * @param {(message: object) => Promise<any>} options.sendMessage Injected runtime transport.
     * @param {number|string|null} [options.windowId] Target window for queries and delta filtering.
     * @param {(sessionId: string) => string} [options.resolveRootContainerId] Root container resolver; repository convention is root === sessionId.
     * @param {string|null} [options.rootContainerId] Optional fixed root container id override.
     * @param {object} [options.renderer] Injected row renderer adapter (DOM in sidebar.js; fake in Node tests).
     * @param {number} [options.pageSize] Cursor page size, clamped to the bridge's 200 cap.
     * @param {number} [options.maxCachedItems] Hard cap for the loaded row cache rowsByLogicalId.
     * @param {number} [options.overscan] Rows rendered above and below the visible range.
     * @param {number} [options.rowHeight] Fixed logical row height in CSS pixels.
     * @param {number} [options.searchDebounceMs] Debounce for search input (default 200 ms).
     * @param {number} [options.refreshDelayMs] Coalescing delay for a bounded viewport refresh.
     * @param {{ setTimeout: Function, clearTimeout: Function }} [options.timers] Injectable timers for deterministic tests.
     * @param {Function} [options.onSearchUpdated] Called after current-token search results update.
     * @param {Function} [options.onMetaUpdated] Called when sessionMeta changes arrive via delta.
     * @param {Function} [options.onError] Optional error reporter.
     */
    constructor({
        sendMessage,
        windowId = null,
        resolveRootContainerId = null,
        rootContainerId = null,
        renderer = null,
        pageSize = DEFAULT_PAGE_SIZE,
        maxCachedItems = DEFAULT_MAX_CACHED_ITEMS,
        overscan = DEFAULT_OVERSCAN,
        rowHeight = DEFAULT_ROW_HEIGHT,
        listPaddingTop = 0,
        listPaddingBottom = 0,
        searchDebounceMs = DEFAULT_SEARCH_DEBOUNCE_MS,
        refreshDelayMs = DEFAULT_REFRESH_DELAY_MS,
        timers = null,
        onSearchUpdated = null,
        onMetaUpdated = null,
        onError = null
    } = {}) {
        if (typeof sendMessage !== 'function') throw new TypeError('SidebarSessionView requires sendMessage(message)');
        this.sendMessage = sendMessage;
        this.windowId = windowId;
        this.resolveRootContainerId = typeof resolveRootContainerId === 'function'
            ? resolveRootContainerId
            : sessionId => rootContainerId ?? sessionId;
        this.renderer = renderer ?? new NullRowRenderer();
        const numericPageSize = Number(pageSize);
        this.pageSize = Number.isFinite(numericPageSize)
            ? Math.max(1, Math.min(BRIDGE_MAX_PAGE_SIZE, Math.floor(numericPageSize)))
            : DEFAULT_PAGE_SIZE;
        const numericCap = Number(maxCachedItems);
        this.maxCachedItems = Number.isFinite(numericCap) && numericCap >= 1
            ? Math.floor(numericCap)
            : DEFAULT_MAX_CACHED_ITEMS;
        const numericOverscan = Number(overscan);
        this.overscan = Number.isFinite(numericOverscan) && numericOverscan >= 0
            ? Math.floor(numericOverscan)
            : DEFAULT_OVERSCAN;
        const numericRowHeight = Number(rowHeight);
        this.rowHeight = Number.isFinite(numericRowHeight) && numericRowHeight > 0
            ? numericRowHeight
            : DEFAULT_ROW_HEIGHT;
        // The scroll container's CSS top/bottom padding is part of scroll coordinates; layout math includes it explicitly.
        this.listPaddingTop = Number.isFinite(Number(listPaddingTop)) ? Math.max(0, Number(listPaddingTop)) : 0;
        this.listPaddingBottom = Number.isFinite(Number(listPaddingBottom)) ? Math.max(0, Number(listPaddingBottom)) : 0;
        this.viewGeneration = 0;
        this.searchToken = 0;
        this.searchDebounceMs = Number.isFinite(Number(searchDebounceMs)) ? Math.max(0, Number(searchDebounceMs)) : DEFAULT_SEARCH_DEBOUNCE_MS;
        this.refreshDelayMs = Number.isFinite(Number(refreshDelayMs)) ? Math.max(0, Number(refreshDelayMs)) : DEFAULT_REFRESH_DELAY_MS;
        if (timers) {
            this.setTimeoutFn = timers.setTimeout.bind(timers);
            this.clearTimeoutFn = timers.clearTimeout.bind(timers);
        } else {
            // Arrow wrappers preserve the Window receiver required by Chromium's setTimeout/clearTimeout.
            this.setTimeoutFn = (callback, delay) => setTimeout(callback, delay);
            this.clearTimeoutFn = handle => clearTimeout(handle);
        }
        this.onSearchUpdated = onSearchUpdated;
        this.onMetaUpdated = onMetaUpdated;
        this.onError = onError;
        this.#resetState();
    }

    #resetState() {
        this.sessionId = null;
        this.rootContainerId = null;
        // rowsByLogicalId is intentionally the only node cache; it is bounded by maxCachedItems.
        this.rowsByLogicalId = new Map();
        // deletedRevisions keeps a small tombstone set so a late lower-revision upsert/move cannot resurrect a deleted row.
        this.deletedRevisions = new Map();
        this.containers = new Map();
        this.meta = null;
        this.activeLogicalId = null;
        // Selection and keyboard cursor are deliberately separate from the active highlight.
        this.selectedLogicalIds = new Set();
        this.keyboardCursorLogicalId = null;
        this.collapsedGroups = new Set();
        // Live Only is a display preference that survives session reloads; search state and rows do not.
        this.liveOnly = Boolean(this.liveOnly);
        this.rootWindowStartRow = 0;
        this.lastRenderedRows = [];
        this.lastRenderedRange = { startRow: 0, endRow: -1 };
        this.lastTotalHeight = 0;
        this.searchTimer = null;
        this.searchState = {
            query: '',
            active: false,
            results: [],
            resultIds: new Set(),
            nextCursor: null,
            loading: false,
            activeLogicalId: null
        };
        this.refreshTimer = null;
        this.refreshInFlight = false;
        this.refreshQueued = false;
        this.pageLoadsInFlight = new Map();
        this.groupHydrationInFlight = new Set();
        this.staleContainers = new Set();
        this.pendingContainerRefreshes = new Map();
        this.initialAnchorLogicalId = null;
        this._viewportOverride = null;
        this._disposed = false;
    }

    /** Operation epoch guard: every session load increments the generation so stale async replies are inert. */
    #captureOperation() {
        return { generation: this.viewGeneration, sessionId: this.sessionId, rootContainerId: this.rootContainerId };
    }

    #isGenerationCurrent(generation) {
        return !this._disposed && generation === this.viewGeneration;
    }

    #isOperationCurrent(token) {
        return Boolean(token) && !this._disposed
            && token.generation === this.viewGeneration
            && token.sessionId === this.sessionId
            && token.rootContainerId === this.rootContainerId;
    }

    /** Keeps every page request inside both the bridge's page cap and the local row-cache cap. */
    #effectivePageLimit() {
        return Math.max(1, Math.min(this.pageSize, Math.max(1, this.maxCachedItems)));
    }

    /** Display preference setter used by sidebar toggle and MRU sync. */
    setLiveOnly(liveOnly) {
        const next = Boolean(liveOnly);
        if (this.liveOnly === next) return;
        this.liveOnly = next;
        if (!this.sessionId) return;
        if (this.searchState.query && this.searchState.query.trim()) {
            // An active/pending search is a server-side filter too: cancel the old token and rerun immediately.
            this.#cancelSearchTimer();
            const token = ++this.searchToken;
            this.searchState.results = [];
            this.searchState.resultIds = new Set();
            this.searchState.nextCursor = null;
            this.searchState.activeLogicalId = null;
            this.searchState.loading = true;
            this.#renderWindow({ force: true });
            void this.#runSearch(token, { cursor: null, append: false });
            return;
        }
        this.#renderWindow({ force: true });
    }

    /** Returns the current bounded cache size (useful for tests and diagnostics). */
    getCachedRowCount() {
        return this.rowsByLogicalId.size;
    }

    getSessionId() { return this.sessionId; }

    getMeta() { return this.meta ? { ...this.meta } : null; }

    getActiveLogicalId() { return this.activeLogicalId; }

    getSearchResults() {
        return this.searchState.active ? this.searchState.results.slice() : [];
    }

    getSearchQuery() { return this.searchState.query; }

    isSearchActive() { return this.searchState.active; }

    getDomRowCount() {
        const fromRenderer = this.renderer?.getRenderedRowCount?.();
        return Number.isFinite(fromRenderer) ? fromRenderer : this.lastRenderedRows.length;
    }

    getRenderedRows() { return this.lastRenderedRows.slice(); }

    getRowElement(logicalId) {
        return typeof this.renderer?.getElement === 'function' ? this.renderer.getElement(logicalId) : null;
    }

    /** Returns the last loaded NodeRecord for a logical id without making the cache externally mutable. */
    getLoadedNode(logicalId) {
        return this.rowsByLogicalId.get(logicalId) ?? null;
    }

    getRootContainerId() { return this.rootContainerId; }

    /** True when a loaded node is inside one or more collapsed group containers. */
    isLogicalIdCollapsed(logicalId) {
        if (!this.rootContainerId || !logicalId) return false;
        let node = this.rowsByLogicalId.get(logicalId);
        let guard = 0;
        while (node && guard < 32) {
            guard += 1;
            const containerId = node.containerId;
            if (!containerId || containerId === this.rootContainerId) return false;
            if (this.collapsedGroups.has(containerId)) return true;
            node = this.rowsByLogicalId.get(containerId);
        }
        return false;
    }

    setSelectedLogicalIds(ids) {
        const next = new Set(ids ?? []);
        const previous = this.selectedLogicalIds;
        this.selectedLogicalIds = next;
        const affected = new Set([...previous, ...next]);
        for (const logicalId of affected) {
            const was = previous.has(logicalId);
            const is = next.has(logicalId);
            if (was !== is) this.#patchRenderedRowIfPresent(logicalId);
        }
    }

    setKeyboardCursor(logicalId) {
        const previous = this.keyboardCursorLogicalId;
        if (previous === logicalId) return;
        this.keyboardCursorLogicalId = logicalId ?? null;
        if (previous) this.#patchRenderedRowIfPresent(previous);
        if (this.keyboardCursorLogicalId) this.#patchRenderedRowIfPresent(this.keyboardCursorLogicalId);
    }

    toggleGroupCollapsed(groupLogicalId) {
        if (!groupLogicalId) return undefined;
        const nextCollapsed = !this.collapsedGroups.has(groupLogicalId);
        return this.setGroupCollapsed(groupLogicalId, nextCollapsed);
    }

    setGroupCollapsed(groupLogicalId, collapsed) {
        if (!groupLogicalId) return undefined;
        if (collapsed) this.collapsedGroups.add(groupLogicalId);
        else this.collapsedGroups.delete(groupLogicalId);
        if (!collapsed && this.#groupNeedsHydration(groupLogicalId)) {
            // Expanding a previously lazily skipped group loads only that group's bounded first page.
            return this.#loadGroupOnExpand(groupLogicalId);
        }
        this.#renderWindow({ force: true });
        return undefined;
    }

    /** Clears the bound session view back to the explicit no-session state (used by SESSION_META null). */
    clearSession(message = 'No session active for this window. Select one above.') {
        this.viewGeneration += 1;
        this.searchToken += 1;
        this.#cancelPendingTimers();
        this.#resetState();
        this.#renderWindow({ force: true, emptyMessage: message });
        return null;
    }

    isGroupCollapsed(groupLogicalId) { return this.collapsedGroups.has(groupLogicalId); }

    /**
     * Loads session metadata and the first bounded container page (optionally centered on an anchor).
     * It never requests GET_LOGICAL_ITEMS for a full session and never requests the legacy full current-session snapshot.
     */
    async loadInitial({ sessionId = null, anchorLogicalId = null } = {}) {
        // Bump the view epoch first: an overlapping older loadInitial must become inert at every await.
        const generation = ++this.viewGeneration;
        this.searchToken += 1;
        this.#cancelPendingTimers();
        this.#resetState();
        let resolvedSessionId = sessionId;
        let meta = null;
        if (this.windowId !== null && this.windowId !== undefined) {
            try {
                meta = await this.sendMessage({ type: 'GET_SESSION_META', windowId: this.windowId });
            } catch (error) {
                this.onError?.(error);
                console.error('[SidebarSessionView] GET_SESSION_META failed', error);
            }
        }
        if (!this.#isGenerationCurrent(generation)) return null;
        if (meta && typeof meta === 'object' && meta.sessionId) {
            if (!resolvedSessionId || meta.sessionId === resolvedSessionId) resolvedSessionId = meta.sessionId;
            else meta = null;
        }
        // Missing metadata means the window is genuinely unbound; do not synthesize an Empty Session placeholder.
        if (!resolvedSessionId || !meta) {
            this.sessionId = null;
            this.rootContainerId = null;
            this.meta = null;
            this.activeLogicalId = null;
            this.#renderWindow({ force: true, emptyMessage: 'No session active for this window. Select one above.' });
            return null;
        }
        this.sessionId = resolvedSessionId;
        this.rootContainerId = this.resolveRootContainerId(resolvedSessionId);
        this.meta = {
            sessionId: resolvedSessionId,
            name: meta.name ?? '',
            lastActiveLogicalId: meta.lastActiveLogicalId ?? null,
            logicalTabCount: Number.isSafeInteger(meta.logicalTabCount) ? meta.logicalTabCount : 0,
            rootItemCount: Number.isSafeInteger(meta.rootItemCount) ? meta.rootItemCount : 0,
            activeNativeTabId: meta.activeNativeTabId ?? null
        };
        this.activeLogicalId = this.meta.lastActiveLogicalId;
        this.initialAnchorLogicalId = anchorLogicalId;
        const token = this.#captureOperation();

        const request = {
            type: 'GET_CONTAINER_PAGE',
            sessionId: token.sessionId,
            containerId: token.rootContainerId,
            limit: this.#effectivePageLimit()
        };
        if (anchorLogicalId) request.anchorLogicalId = anchorLogicalId;
        else request.direction = 'next';
        let page;
        try {
            page = await this.sendMessage(request);
        } catch (error) {
            this.onError?.(error);
            console.error('[SidebarSessionView] Initial page load failed', error);
            page = null;
        }
        if (!this.#isOperationCurrent(token)) return null;
        const normalized = normalizeContainerPage(page, token.rootContainerId, this.meta.rootItemCount);
        const root = this.#createContainerWindow(normalized);
        this.containers.set(token.rootContainerId, root);
        this.#cachePageItems(normalized.items);
        this.rootWindowStartRow = 0;
        if (anchorLogicalId) this.#positionForAnchor(anchorLogicalId, normalized, { center: true });
        this.#trimCaches();
        await this.#hydrateGroupsBounded(token, { maxFetches: MAX_GROUP_HYDRATION_FETCHES });
        if (!this.#isOperationCurrent(token)) return null;
        this.#trimCaches();
        this.#renderWindow({ force: true });
        return this.getMeta();
    }

    /**
     * Applies one LOGICAL_NODES_CHANGED delta with row-targeted renderer calls.
     * Low-revision updates are ignored; stale/unknown regions schedule at most one coalesced page refresh.
     */
    applyDelta(message) {
        const summary = {
            handled: false,
            activeChanged: false,
            previousActiveLogicalId: this.activeLogicalId,
            activeLogicalId: null,
            metaChanged: false,
            sessionMeta: null,
            patchedRows: 0,
            insertedRows: 0,
            movedRows: 0,
            deletedRows: 0,
            fullRenders: 0,
            needsRefresh: false,
            authoritative: false,
            searchNeedsRerun: false
        };
        if (!message || typeof message !== 'object' || message.type !== 'LOGICAL_NODES_CHANGED') return summary;
        if (!this.sessionId) return summary;
        if (message.windowId !== undefined && message.windowId !== null && this.windowId !== null && this.windowId !== undefined
            && String(message.windowId) !== String(this.windowId)) {
            return summary;
        }
        if (message.sessionId && message.sessionId !== this.sessionId) return summary;
        summary.handled = true;
        // Committed corrective state (journal rollback) overrides optimistic pending state even with an older revision.
        const authoritative = message.corrective === true || message.durabilityState === 'committed';
        summary.authoritative = authoritative;

        // Session metadata arrives with active changes and renames; merge only compact fields.
        if (message.sessionMeta && typeof message.sessionMeta === 'object') {
            const nextMeta = { ...this.meta };
            if (typeof message.sessionMeta.name === 'string') nextMeta.name = message.sessionMeta.name;
            if (message.sessionMeta.lastActiveLogicalId !== undefined) nextMeta.lastActiveLogicalId = message.sessionMeta.lastActiveLogicalId;
            if (Number.isSafeInteger(message.sessionMeta.logicalTabCount)) nextMeta.logicalTabCount = message.sessionMeta.logicalTabCount;
            if (nextMeta.name !== this.meta.name) summary.metaChanged = true;
            this.meta = nextMeta;
            summary.sessionMeta = { ...nextMeta };
            this.onMetaUpdated?.(this.getMeta());
        }

        for (const rawNode of Array.isArray(message.upserts) ? message.upserts : []) {
            this.#applyUpsert(rawNode, summary, { authoritative });
        }
        for (const move of Array.isArray(message.moved) ? message.moved : []) {
            this.#applyMove(move, summary, { authoritative });
        }
        for (const deleted of Array.isArray(message.deleted) ? message.deleted : []) {
            this.#applyDelete(deleted, summary, { authoritative });
        }
        for (const live of Array.isArray(message.liveChanges) ? message.liveChanges : []) {
            this.#applyLiveChange(live, summary, { authoritative });
        }

        if (typeof message.activeLogicalId === 'string' && message.activeLogicalId.length > 0) {
            const nextActive = message.activeLogicalId;
            if (nextActive !== this.activeLogicalId) {
                const previous = this.activeLogicalId;
                this.activeLogicalId = nextActive;
                if (this.meta) this.meta = { ...this.meta, lastActiveLogicalId: nextActive };
                summary.activeChanged = true;
                summary.previousActiveLogicalId = previous;
                summary.activeLogicalId = nextActive;
                summary.patchedRows += this.#patchRenderedRowIfPresent(previous, { active: false });
                summary.patchedRows += this.#patchRenderedRowIfPresent(nextActive, { active: true });
            } else if (this.meta && this.meta.lastActiveLogicalId !== nextActive) {
                this.meta = { ...this.meta, lastActiveLogicalId: nextActive };
                summary.metaChanged = true;
            }
        } else if (this.meta && message.sessionMeta && message.sessionMeta.lastActiveLogicalId !== undefined
            && message.sessionMeta.lastActiveLogicalId !== this.activeLogicalId) {
            // Rename/meta-only deltas can carry a refreshed lastActiveLogicalId; keep the active highlight synchronized.
            const nextActive = message.sessionMeta.lastActiveLogicalId;
            const previous = this.activeLogicalId;
            this.activeLogicalId = nextActive;
            this.meta = { ...this.meta, lastActiveLogicalId: nextActive };
            if (nextActive !== previous) {
                summary.activeChanged = true;
                summary.previousActiveLogicalId = previous;
                summary.activeLogicalId = nextActive;
                summary.patchedRows += this.#patchRenderedRowIfPresent(previous, { active: false });
                summary.patchedRows += this.#patchRenderedRowIfPresent(nextActive, { active: true });
            }
        }

        if (this.searchState.active && this.searchState.query && summary.needsRefresh) {
            // A delta whose row is not in the current search page is resolved by the sidebar's passive search refresh.
            summary.needsRefresh = false;
        }
        if (summary.searchNeedsRerun) this.#scheduleActiveSearchRerun();

        if (summary.needsRefresh) this.#scheduleViewportRefresh();
        if (summary.patchedRows > 0 || summary.insertedRows > 0 || summary.movedRows > 0 || summary.deletedRows > 0
            || summary.movedRows > 0 || summary.fullRenders > 0) {
            this.#trimCaches();
        }
        return summary;
    }

    /** Single revision gate shared by upsert, move, delete and live-change handling. */
    #shouldApplyRevision(logicalId, incomingRevision, knownRevision, { authoritative = false, deletedRevision = undefined, allowEqual = false } = {}) {
        if (authoritative) return true;
        if (deletedRevision !== undefined && incomingRevision <= deletedRevision) return false;
        if (knownRevision >= 0) {
            // Normal deltas are monotonic; an equal-revision pending event is stale after a committed rollback.
            if (allowEqual ? incomingRevision < knownRevision : incomingRevision <= knownRevision) return false;
        }
        return true;
    }

    #adjustContainerChildCount(container, delta) {
        if (!container || !Number.isSafeInteger(container.childCount)) return;
        container.childCount = Math.max(0, container.childCount + delta);
    }

    #adjustGroupNodeCounters(groupLogicalId, { childDelta = 0, tabDelta = 0 } = {}) {
        if (!groupLogicalId) return;
        const update = node => {
            if (!node || node.logicalId !== groupLogicalId || node.kind !== 'group') return;
            if (childDelta && Number.isSafeInteger(node.childCount)) {
                node.childCount = Math.max(0, node.childCount + childDelta);
            }
            if (tabDelta && Number.isSafeInteger(node.logicalTabCount)) {
                node.logicalTabCount = Math.max(0, node.logicalTabCount + tabDelta);
            }
        };
        update(this.rowsByLogicalId.get(groupLogicalId));
        for (const candidate of this.containers.values()) {
            for (const item of candidate.items) update(item);
        }
    }

    /** Updates container and owning parent-group counters for a loaded insertion (root or nested group). */
    #accountContainerInsertion(container, node) {
        if (!container) return;
        this.#adjustContainerChildCount(container, 1);
        if (container.containerId !== this.rootContainerId) {
            const tabDelta = node?.kind === 'tab' ? 1 : (Number.isSafeInteger(node?.logicalTabCount) ? node.logicalTabCount : 0);
            this.#adjustGroupNodeCounters(container.containerId, { childDelta: 1, tabDelta });
        }
    }

    /** Updates container and owning parent-group counters for a loaded removal (root or nested group). */
    #accountContainerRemoval(container, node) {
        if (!container) return;
        this.#adjustContainerChildCount(container, -1);
        if (container.containerId !== this.rootContainerId) {
            const tabDelta = node?.kind === 'tab' ? 1 : (Number.isSafeInteger(node?.logicalTabCount) ? node.logicalTabCount : 0);
            this.#adjustGroupNodeCounters(container.containerId, { childDelta: -1, tabDelta: -tabDelta });
        }
    }

    #findCachedContainerItem(logicalId) {
        for (const container of this.containers.values()) {
            const index = container.items.findIndex(item => item.logicalId === logicalId);
            if (index !== -1) return { container, index, node: container.items[index] };
        }
        return null;
    }

    #applyUpsert(rawNode, summary, { authoritative = false } = {}) {
        const node = normalizeNode(rawNode);
        if (!node) return;
        const logicalId = node.logicalId;
        const cached = this.rowsByLogicalId.get(logicalId);
        const currentItem = cached ? null : this.#findCachedContainerItem(logicalId);
        const known = cached ?? currentItem?.node ?? null;
        const knownRevision = Number.isSafeInteger(known?.revision) ? known.revision : -1;
        const incomingRevision = Number.isSafeInteger(node.revision) ? node.revision : (knownRevision < 0 ? 0 : knownRevision);
        const deletedRevision = this.deletedRevisions.get(logicalId);
        if (!this.#shouldApplyRevision(logicalId, incomingRevision, knownRevision, { authoritative, deletedRevision })) return;
        if (authoritative) this.deletedRevisions.delete(logicalId);
        // Preserve live attachment state when an upsert only carries metadata (bridge upserts omit liveTabIds).
        const merged = {
            ...(known ?? {}),
            ...node,
            liveTabIds: Array.isArray(node.liveTabIds) ? [...node.liveTabIds] : [...(known?.liveTabIds ?? [])]
        };
        const searchIndex = this.searchState.results.findIndex(item => item.logicalId === logicalId);
        if (this.searchState.active && this.searchState.query && (searchIndex !== -1 || nodeMatchesQuery(merged, this.searchState.query))) {
            const stillMatches = nodeMatchesQuery(merged, this.searchState.query)
                && (!this.liveOnly || (merged.liveTabIds?.length ?? 0) > 0);
            if (searchIndex !== -1) {
                if (stillMatches) this.searchState.results[searchIndex] = { ...this.searchState.results[searchIndex], ...merged };
                else {
                    this.searchState.results.splice(searchIndex, 1);
                    this.searchState.resultIds.delete(logicalId);
                    if (this.searchState.activeLogicalId === logicalId) this.searchState.activeLogicalId = null;
                }
            }
            // Metadata that could change search membership/title refreshes the authoritative bounded search snapshot.
            summary.searchNeedsRerun = true;
            if (this.#isLogicalIdRendered(logicalId)) summary.patchedRows += this.#patchRenderedRowIfPresent(logicalId);
        }
        const container = this.containers.get(merged.containerId);
        const existingItemIndex = container ? container.items.findIndex(item => item.logicalId === logicalId) : -1;
        const wasLoaded = Boolean(known) || existingItemIndex >= 0;

        if (wasLoaded && existingItemIndex >= 0) {
            const previous = container.items[existingItemIndex];
            const positionChanged = previous.containerId !== merged.containerId
                || previous.label !== merged.label
                || previous.kind !== merged.kind;
            if (!positionChanged) {
                container.items[existingItemIndex] = merged;
                this.#cacheNode(merged);
                summary.patchedRows += this.#patchRenderedRowIfPresent(logicalId);
                return;
            }
            // Authoritative rollback can move a node back to an older container/label without an explicit moved entry.
            if (currentItem && currentItem.container !== container) {
                currentItem.container.items.splice(currentItem.index, 1);
                this.#accountContainerRemoval(currentItem.container, currentItem.node);
            } else {
                container.items.splice(existingItemIndex, 1);
            }
            this.#cacheNode(merged);
            this.#insertNodeIntoLoadedContainer(merged, container, { anchorLogicalId: null, relation: null });
            if (!currentItem || currentItem.container !== container) this.#accountContainerInsertion(container, merged);
            this.#applyRenderedStructuralChange({ affectedLogicalIds: new Set([logicalId]), summary });
            return;
        }

        if (wasLoaded && known) {
            // Node's previous container is not loaded anymore (or was replaced). If the authoritative target container
            // is loaded, restore/reposition there; otherwise just refresh row data in cache.
            if (currentItem && currentItem.container !== container) {
                currentItem.container.items.splice(currentItem.index, 1);
                this.#accountContainerRemoval(currentItem.container, currentItem.node);
                if (container && container.loaded) {
                    this.#cacheNode(merged);
                    this.#insertNodeIntoLoadedContainer(merged, container, { anchorLogicalId: null, relation: null });
                    this.#accountContainerInsertion(container, merged);
                    this.#applyRenderedStructuralChange({ affectedLogicalIds: new Set([logicalId]), summary });
                    return;
                }
            }
            this.#cacheNode(merged);
            summary.patchedRows += this.#patchRenderedRowIfPresent(logicalId);
            return;
        }

        // Unknown node: insert only when it falls inside a loaded container window; otherwise mark stale.
        if (container && container.loaded) {
            const items = container.items;
            const firstLabel = items.length ? items[0].label : null;
            const lastLabel = items.length ? items[items.length - 1].label : null;
            const label = Number.isSafeInteger(merged.label) ? merged.label : null;
            const insideSpan = label !== null && firstLabel !== null && label >= firstLabel && label <= lastLabel;
            const fitsAfterEnd = label !== null && lastLabel !== null && label > lastLabel && !container.hasMoreAfter;
            const fitsBeforeStart = label !== null && firstLabel !== null && label < firstLabel && !container.hasMoreBefore;
            const fitsEmptyContainer = items.length === 0 && container.childCount === 0;
            if (insideSpan || fitsAfterEnd || fitsBeforeStart || fitsEmptyContainer) {
                const previousCount = this.#flattenRootRows().length;
                this.#insertNodeIntoLoadedContainer(merged, container, { anchorLogicalId: null, relation: null });
                this.#cacheNode(merged);
                // New node increments the real container total and owning group node counters; trimming never does.
                this.#accountContainerInsertion(container, merged);
                this.#applyRenderedStructuralChange({ affectedLogicalIds: new Set([logicalId]), summary });
                if (previousCount === 0 && this.lastRenderedRows.length === 0) {
                    this.#renderWindow({ force: true });
                    summary.fullRenders += 1;
                }
                return;
            }
        }
        // Offscreen or unknown container: never cache N items; mark stale and refresh the viewport once.
        if (container) container.stale = true;
        this.staleContainers.add(merged.containerId);
        if (container && container.loaded) {
            // Adjust bounded container/group counts so the scrollbar estimate reflects an offscreen insertion.
            this.#accountContainerInsertion(container, merged);
        }
        summary.needsRefresh = true;
    }

    #applyMove(move, summary, { authoritative = false } = {}) {
        if (!move || typeof move.logicalId !== 'string') return;
        const logicalId = move.logicalId;
        const currentItem = this.#findCachedContainerItem(logicalId);
        const known = this.rowsByLogicalId.get(logicalId) ?? currentItem?.node ?? null;
        const knownRevision = Number.isSafeInteger(known?.revision) ? known.revision : -1;
        const incomingRevision = Number.isSafeInteger(move.revision) ? move.revision : knownRevision;
        const deletedRevision = this.deletedRevisions.get(logicalId);
        if (!this.#shouldApplyRevision(logicalId, incomingRevision, knownRevision, { authoritative, deletedRevision })) return;
        if (authoritative) this.deletedRevisions.delete(logicalId);
        if (!known) {
            // The move references a row outside the loaded window: mark target stale without fetching N.
            const target = move.containerId ? this.containers.get(move.containerId) : null;
            if (target) target.stale = true;
            this.staleContainers.add(move.containerId ?? this.rootContainerId);
            summary.needsRefresh = true;
            return;
        }
        const previousContainerId = known.containerId;
        const targetContainerId = move.containerId ?? previousContainerId;
        const oldContainer = this.containers.get(previousContainerId);
        const targetContainer = this.containers.get(targetContainerId);
        const anchorLogicalId = move.anchorLogicalId ?? null;
        const relation = move.relation ?? null;
        // No anchor/relation (drop-inside-group or end placement) appends at the true container tail.
        const appendAtEnd = anchorLogicalId === null
            && (relation === null || relation === undefined || relation === 'inside' || move.position === 'inside');
        const movedNode = { ...known, containerId: targetContainerId, revision: incomingRevision };
        const tabDelta = movedNode.kind === 'tab' ? 1 : (Number.isSafeInteger(movedNode.logicalTabCount) ? movedNode.logicalTabCount : 0);

        const dropOptimisticRow = ({ markTargetStale = false } = {}) => {
            if (currentItem) {
                currentItem.container.items.splice(currentItem.index, 1);
                if (currentItem.container !== targetContainer) {
                    this.#accountContainerRemoval(currentItem.container, currentItem.node);
                    if (targetContainerId !== this.rootContainerId) {
                        this.#adjustGroupNodeCounters(targetContainerId, { childDelta: 1, tabDelta });
                    }
                }
            }
            if (this.#isLogicalIdRendered(logicalId)) {
                this.renderer.removeRow(logicalId, { totalHeight: this.#computeTotalHeight() });
                this.lastRenderedRows = this.lastRenderedRows.filter(row => row.logicalId !== logicalId);
                summary.deletedRows += 1;
            }
            this.rowsByLogicalId.delete(logicalId);
            if (markTargetStale) {
                if (targetContainer) targetContainer.stale = true;
                this.staleContainers.add(targetContainerId);
            }
            summary.needsRefresh = true;
        };

        if (!targetContainer || !targetContainer.loaded) {
            // Destination container is outside the loaded window: drop the rendered row, keep no N data.
            dropOptimisticRow({ markTargetStale: true });
            return;
        }
        if (!appendAtEnd && anchorLogicalId) {
            const anchorLoaded = targetContainer.items.some(item => item.logicalId === anchorLogicalId);
            if (!anchorLoaded) {
                // The anchor is outside the loaded window; never guess by scanning: mark stale and coalesce one refresh.
                dropOptimisticRow({ markTargetStale: true });
                return;
            }
        }

        const movingBetweenContainers = currentItem
            ? currentItem.container !== targetContainer
            : previousContainerId !== targetContainerId;
        if (currentItem) {
            currentItem.container.items.splice(currentItem.index, 1);
            if (movingBetweenContainers) this.#accountContainerRemoval(currentItem.container, currentItem.node);
        } else if (oldContainer) {
            const index = oldContainer.items.findIndex(item => item.logicalId === logicalId);
            if (index !== -1) oldContainer.items.splice(index, 1);
        }
        if (oldContainer && oldContainer !== this.containers.get(this.rootContainerId) && movingBetweenContainers) {
            oldContainer.stale = true;
        }

        let tailUnknown = false;
        if (appendAtEnd) {
            const maxLabel = targetContainer.items.reduce((max, item) => (
                Number.isSafeInteger(item.label) && item.label > max ? item.label : max
            ), 0);
            const step = targetContainer.items.length > 1 ? medianLabelStep(targetContainer.items) : FALLBACK_LABEL_STEP;
            movedNode.label = maxLabel > 0 ? Math.min(MAX_SAFE_LABEL, maxLabel + Math.max(1, step)) : FALLBACK_LABEL_STEP;
            tailUnknown = Boolean(targetContainer.hasMoreAfter)
                || !Number.isSafeInteger(targetContainer.childCount)
                || targetContainer.childCount > targetContainer.items.length;
        }
        this.#insertNodeIntoLoadedContainer(movedNode, targetContainer, {
            anchorLogicalId,
            relation,
            appendAtEnd
        });
        if (movingBetweenContainers) this.#accountContainerInsertion(targetContainer, movedNode);
        this.rowsByLogicalId.set(logicalId, movedNode);
        if (tailUnknown) {
            // The loaded page does not contain the true container tail; reload the bounded end page even if already loaded.
            this.pendingContainerRefreshes.set(targetContainerId, { anchorLogicalId: logicalId, preferEnd: true });
            summary.needsRefresh = true;
        }
        // Moving a group carries its loaded descendants; both the header and descendants must be repositioned in DOM order.
        const affected = new Set([logicalId]);
        if (movedNode.kind === 'group') {
            const collect = containerId => {
                const childContainer = this.containers.get(containerId);
                if (!childContainer) return;
                for (const child of childContainer.items) {
                    affected.add(child.logicalId);
                    if (child.kind === 'group') collect(child.logicalId);
                }
            };
            collect(logicalId);
        }
        summary.movedRows += 1;
        this.#applyRenderedStructuralChange({ affectedLogicalIds: affected, summary });
    }

    /**
     * Reconciles the rendered virtual window after a local loaded-model insert/move/delete without
     * rebuilding DOM elements: existing rows are reused, new/removed rows get targeted adapter calls,
     * and moved rows are repositioned with insertBefore against their semantic anchor row.
     */
    #applyRenderedStructuralChange({ affectedLogicalIds = new Set(), summary = null } = {}) {
        const newPlan = this.#computeRenderPlan();
        const newRows = newPlan.rows;
        const newById = new Map(newRows.map(row => [row.logicalId, row]));
        const oldRows = this.lastRenderedRows;
        const oldById = new Map(oldRows.map(row => [row.logicalId, row]));
        const totalHeight = this.#totalHeightForRows(newPlan.totalRows);
        const remainingIds = new Set(oldById.keys());
        for (const [logicalId] of oldById) {
            if (!newById.has(logicalId)) {
                this.renderer.removeRow(logicalId, { totalHeight });
                remainingIds.delete(logicalId);
            }
        }
        // Determine anchors in DOM order before inserting new rows: insert before the next surviving row in new order.
        const newOrder = newRows.map(row => row.logicalId);
        for (let index = 0; index < newRows.length; index += 1) {
            const row = newRows[index];
            if (oldById.has(row.logicalId)) continue;
            let beforeLogicalId = null;
            for (let next = index + 1; next < newRows.length; next += 1) {
                if (remainingIds.has(newRows[next].logicalId)) { beforeLogicalId = newRows[next].logicalId; break; }
            }
            this.renderer.insertRow(row, beforeLogicalId, { totalHeight });
            remainingIds.add(row.logicalId);
            if (summary) summary.insertedRows += 1;
        }
        // Reposition explicitly affected rows using insertBefore against the next non-affected row in the new rendered order.
        const affectedRendered = newOrder.filter(id => affectedLogicalIds.has(id) && oldById.has(id));
        if (affectedRendered.length > 0) {
            const affectedSet = new Set(affectedRendered);
            const anchorAfterBlock = newOrder.slice(newOrder.indexOf(affectedRendered[affectedRendered.length - 1]) + 1)
                .find(id => !affectedSet.has(id) && remainingIds.has(id)) ?? null;
            for (const id of affectedRendered) {
                this.renderer.moveRow(id, anchorAfterBlock);
            }
            for (const id of affectedRendered) {
                const before = oldById.get(id);
                const after = newById.get(id);
                if (!before || !after) continue;
                const descriptorChanged = before.node !== after.node
                    || before.groupColor !== after.groupColor
                    || before.indented !== after.indented
                    || before.active !== after.active
                    || before.selected !== after.selected
                    || before.live !== after.live
                    || before.parentContainerChanged;
                if (descriptorChanged) this.renderer.patchRow(after);
            }
        }
        this.lastRenderedRows = newRows;
        this.lastRenderedRange = newRows.length > 0
            ? { startRow: newRows[0].absoluteRow, endRow: newRows[newRows.length - 1].absoluteRow }
            : { startRow: 0, endRow: -1 };
        this.lastTotalHeight = totalHeight;
        if (typeof this.renderer?.setWindowMetrics === 'function') {
            this.renderer.setWindowMetrics({ totalHeight, windowTop: newPlan.windowTop });
        }
    }

    #applyDelete(deleted, summary, { authoritative = false } = {}) {
        if (!deleted || typeof deleted.logicalId !== 'string') return;
        const logicalId = deleted.logicalId;
        const cached = this.rowsByLogicalId.get(logicalId);
        const currentItem = cached ? null : this.#findCachedContainerItem(logicalId);
        const known = cached ?? currentItem?.node ?? null;
        const knownRevision = Number.isSafeInteger(known?.revision) ? known.revision : -1;
        const incomingRevision = Number.isSafeInteger(deleted.revision) ? deleted.revision : knownRevision;
        const previousDeleted = this.deletedRevisions.get(logicalId);
        if (!this.#shouldApplyRevision(logicalId, incomingRevision, knownRevision, {
            authoritative,
            deletedRevision: previousDeleted
        })) return;
        // Tombstone the next revision so a late pending upsert cannot resurrect a committed/corrective delete;
        // an authoritative committed upsert for the same id clears this tombstone in #applyUpsert.
        const tombstoneRevision = Math.max(incomingRevision, knownRevision >= 0 ? knownRevision + 1 : incomingRevision);
        this.deletedRevisions.set(logicalId, tombstoneRevision);
        // Bound tombstones alongside the cache so long-lived sessions cannot grow them unboundedly.
        if (this.deletedRevisions.size > this.maxCachedItems * 2) {
            const oldest = this.deletedRevisions.keys().next().value;
            if (oldest !== undefined) this.deletedRevisions.delete(oldest);
        }
        const wasRendered = this.#isLogicalIdRendered(logicalId);
        const affectedRows = this.#rowsContainingDeletedSubtree(logicalId);
        const parentContainerId = known?.containerId ?? null;
        const parentContainer = parentContainerId ? this.containers.get(parentContainerId) : null;

        // Single decrement path: remove from container, then adjust that container and owning parent group once.
        if (currentItem) {
            currentItem.container.items.splice(currentItem.index, 1);
            this.#accountContainerRemoval(currentItem.container, currentItem.node);
        } else {
            this.#removeNodeFromContainersWithoutCounters(logicalId);
            if (parentContainer) {
                this.#accountContainerRemoval(parentContainer, known);
            } else {
                // Unknown offscreen deletion: when the root holds only tabs and session metadata reports the new
                // logical tab count, keep the bounded scrollbar estimate coherent without loading the deleted row.
                const root = this.containers.get(this.rootContainerId);
                const rootHasOnlyTabs = root && root.items.every(item => item?.kind === 'tab');
                if (rootHasOnlyTabs && Number.isSafeInteger(this.meta?.logicalTabCount)) {
                    root.childCount = this.meta.logicalTabCount;
                }
            }
        }
        if (known?.kind === 'group') {
            // Prune the group's own container and recursively every descendant cached node/container.
            this.#pruneDeletedGroupSubtree(logicalId);
        }
        this.rowsByLogicalId.delete(logicalId);
        this.searchState.results = this.searchState.results.filter(node => node.logicalId !== logicalId);
        this.searchState.resultIds.delete(logicalId);
        if (this.searchState.activeLogicalId === logicalId) this.searchState.activeLogicalId = null;
        if (this.searchState.active && this.searchState.query) summary.searchNeedsRerun = true;
        const root = this.containers.get(this.rootContainerId);
        if (wasRendered || affectedRows.length > 0) {
            const totalHeight = this.#computeTotalHeight();
            if (affectedRows.length === 0 && wasRendered) {
                this.renderer.removeRow(logicalId, { totalHeight });
                this.lastRenderedRows = this.lastRenderedRows.filter(row => row.logicalId !== logicalId);
                summary.deletedRows += 1;
                this.#syncWindowMetrics();
            } else {
                this.#renderWindow({ force: true });
                summary.fullRenders += 1;
            }
        } else if (root) {
            // Deleted offscreen loaded row changes the bounded scrollbar estimate only; no DOM row is touched.
            this.#syncWindowMetrics();
        }
        this.#trimCaches();
    }

    #rowsContainingDeletedSubtree(logicalId) {
        // Removing a group can remove its loaded children too; collect only rendered descendant rows for targeted cleanup.
        const node = this.rowsByLogicalId.get(logicalId);
        if (!node || node.kind !== 'group') return [];
        const descendants = new Set();
        const visit = containerId => {
            const childContainer = this.containers.get(containerId);
            if (!childContainer) return;
            for (const item of childContainer.items) {
                descendants.add(item.logicalId);
                if (item.kind === 'group') visit(item.logicalId);
            }
        };
        visit(logicalId);
        return [...descendants].filter(id => this.#isLogicalIdRendered(id));
    }

    /** Removes a deleted group container and all cached descendant rows/containers so repeated deletes cannot leak. */
    #pruneDeletedGroupSubtree(groupLogicalId) {
        const container = this.containers.get(groupLogicalId);
        if (container) {
            for (const item of container.items) {
                if (item.kind === 'group') this.#pruneDeletedGroupSubtree(item.logicalId);
                const stillReferenced = this.#isIdReferencedExcluding(item.logicalId, groupLogicalId);
                if (!stillReferenced) this.rowsByLogicalId.delete(item.logicalId);
            }
            this.containers.delete(groupLogicalId);
        }
        if (!this.#isIdReferenced(groupLogicalId)) this.rowsByLogicalId.delete(groupLogicalId);
        for (const staleContainer of [...this.containers.keys()]) {
            if (staleContainer !== this.rootContainerId && !this.rowsByLogicalId.has(staleContainer)) {
                this.containers.delete(staleContainer);
            }
        }
    }

    #isIdReferencedExcluding(logicalId, excludedContainerId) {
        for (const [containerId, container] of this.containers) {
            if (containerId === excludedContainerId) continue;
            if (container.items.some(item => item.logicalId === logicalId)) return true;
        }
        return false;
    }

    #removeNodeFromContainersWithoutCounters(logicalId) {
        for (const container of this.containers.values()) {
            const index = container.items.findIndex(item => item.logicalId === logicalId);
            if (index !== -1) container.items.splice(index, 1);
        }
    }

    #applyLiveChange(entry, summary, { authoritative = false } = {}) {
        if (!entry || typeof entry.logicalId !== 'string') return;
        const logicalId = entry.logicalId;
        const liveTabIds = Array.isArray(entry.liveTabIds) ? [...entry.liveTabIds] : [];
        const known = this.searchState.results.find(node => node.logicalId === logicalId) ?? this.rowsByLogicalId.get(logicalId);
        if (!known) return;
        const knownRevision = Number.isSafeInteger(known.revision) ? known.revision : -1;
        const incomingRevision = Number.isSafeInteger(entry.revision) ? entry.revision : knownRevision;
        if (!this.#shouldApplyRevision(logicalId, incomingRevision, knownRevision, { authoritative, allowEqual: true })) return;
        const wasLive = Boolean(known.liveTabIds?.length);
        known.liveTabIds = liveTabIds;
        const searchNode = this.searchState.results.find(node => node.logicalId === logicalId);
        if (searchNode && searchNode !== known) searchNode.liveTabIds = [...liveTabIds];
        const cached = this.rowsByLogicalId.get(logicalId);
        if (cached) cached.liveTabIds = [...liveTabIds];
        for (const container of this.containers.values()) {
            const item = container.items.find(candidate => candidate.logicalId === logicalId);
            if (item) item.liveTabIds = [...liveTabIds];
        }
        if (this.liveOnly && wasLive !== (liveTabIds.length > 0)) {
            this.#renderWindow({ force: true });
            summary.fullRenders += 1;
            if (this.searchState.active && this.searchState.query) summary.searchNeedsRerun = true;
            return;
        }
        if (this.searchState.active && this.searchState.query && wasLive !== (liveTabIds.length > 0)) {
            summary.searchNeedsRerun = true;
        }
        summary.patchedRows += this.#patchRenderedRowIfPresent(logicalId);
    }

    #createContainerWindow(page) {
        return {
            containerId: page.containerId,
            items: page.items,
            hasMoreBefore: page.hasMoreBefore,
            hasMoreAfter: page.hasMoreAfter,
            childCount: page.childCount,
            loaded: true,
            stale: false
        };
    }

    #cachePageItems(items) {
        for (const item of items) this.#cacheNode(item);
    }

    #cacheNode(node) {
        if (!node || typeof node.logicalId !== 'string') return;
        const existing = this.rowsByLogicalId.get(node.logicalId);
        const merged = {
            ...(existing ?? {}),
            ...node,
            liveTabIds: Array.isArray(node.liveTabIds) ? [...node.liveTabIds] : [...(existing?.liveTabIds ?? [])]
        };
        this.rowsByLogicalId.set(node.logicalId, merged);
    }

    #insertNodeIntoLoadedContainer(node, container, { anchorLogicalId = null, relation = null, appendAtEnd = false } = {}) {
        const items = container.items;
        const existingIndex = items.findIndex(item => item.logicalId === node.logicalId);
        if (existingIndex !== -1) items.splice(existingIndex, 1);
        let insertIndex = -1;
        // A move with no anchor appends at the loaded container tail; this must not be re-sorted by the node's old label.
        if (appendAtEnd) {
            insertIndex = items.length;
        } else if (anchorLogicalId) {
            const anchorIndex = items.findIndex(item => item.logicalId === anchorLogicalId);
            if (anchorIndex !== -1) {
                if (relation === 'before') insertIndex = anchorIndex;
                else if (relation === 'after') insertIndex = anchorIndex + 1;
            }
        }
        if (insertIndex === -1) {
            // Fall back to label ordering inside the bounded loaded window (never a global rank scan).
            const label = Number.isSafeInteger(node.label) ? node.label : null;
            if (label !== null) {
                insertIndex = items.findIndex(item => Number.isSafeInteger(item.label) && item.label > label);
                if (insertIndex === -1) insertIndex = items.length;
            } else {
                insertIndex = items.length;
            }
        }
        items.splice(insertIndex, 0, node);
        return insertIndex;
    }

    /** True when a group has no loaded container page or a stale/placeholder container that needs a bounded fetch. */
    #groupNeedsHydration(groupLogicalId) {
        const node = this.rowsByLogicalId.get(groupLogicalId);
        if (!node || node.kind !== 'group') return false;
        if (this.collapsedGroups.has(groupLogicalId)) return false;
        if (this.groupHydrationInFlight.has(groupLogicalId)) return false;
        const container = this.containers.get(groupLogicalId);
        if (!container || container.stale) return true;
        return false;
    }

    /** Loads one group's first/last bounded page on explicit expansion without multi-group fan-out. */
    async #loadGroupOnExpand(groupLogicalId) {
        const node = this.rowsByLogicalId.get(groupLogicalId);
        if (!node || node.kind !== 'group') return undefined;
        const token = this.#captureOperation();
        const childCount = Number.isSafeInteger(node.childCount) ? node.childCount : 0;
        if (childCount === 0) {
            if (!this.#isOperationCurrent(token)) return undefined;
            this.containers.set(groupLogicalId, {
                containerId: groupLogicalId,
                items: [], hasMoreBefore: false, hasMoreAfter: false, childCount: 0, loaded: true, stale: false
            });
            this.#renderWindow({ force: true });
            return undefined;
        }
        if (this.groupHydrationInFlight.has(groupLogicalId)) return undefined;
        this.groupHydrationInFlight.add(groupLogicalId);
        try {
            const remaining = Math.max(0, this.maxCachedItems - this.rowsByLogicalId.size);
            const limit = Math.max(1, Math.min(this.#effectivePageLimit(), remaining > 0 ? remaining + 1 : 1));
            let page;
            try {
                page = await this.sendMessage({
                    type: 'GET_CONTAINER_PAGE',
                    sessionId: token.sessionId,
                    containerId: groupLogicalId,
                    direction: 'next',
                    limit
                });
            } catch (error) {
                this.onError?.(error);
                console.warn('[SidebarSessionView] Group expand page load failed', groupLogicalId, error);
                return undefined;
            }
            if (!this.#isOperationCurrent(token)) return undefined;
            const normalized = normalizeContainerPage(page, groupLogicalId, childCount);
            const container = this.#createContainerWindow(normalized);
            this.containers.set(groupLogicalId, container);
            this.#cachePageItems(normalized.items);
            this.#trimCaches();
            this.#renderWindow({ force: true });
            return undefined;
        } finally {
            this.groupHydrationInFlight.delete(groupLogicalId);
        }
    }

    /**
     * Hydrates only as many visible group pages as the configured row-cache budget allows.
     * It stops at a small per-operation fetch budget and never eagerly pipelines every group child page.
     */
    async #hydrateGroupsBounded(token, { maxFetches = MAX_GROUP_HYDRATION_FETCHES } = {}) {
        if (!this.#isOperationCurrent(token)) return 0;
        const root = this.containers.get(token.rootContainerId);
        if (!root) return 0;
        let fetches = 0;
        let queue = this.#visibleRenderableItems().filter(item => item?.kind === 'group');
        let depth = 0;
        // Also consider nested groups already present in hydrated containers after each page arrives.
        while (queue.length > 0 && fetches < maxFetches && depth < 12) {
            depth += 1;
            const nextQueue = [];
            for (const item of queue) {
                if (!this.#isOperationCurrent(token)) return fetches;
                if (fetches >= maxFetches) break;
                if (!item || item.kind !== 'group') continue;
                if (this.collapsedGroups.has(item.logicalId)) continue;
                if (this.containers.has(item.logicalId)) continue;
                if (this.groupHydrationInFlight.has(item.logicalId)) continue;
                if (this.rowsByLogicalId.size >= this.maxCachedItems) break;
                this.groupHydrationInFlight.add(item.logicalId);
                try {
                    const childCount = Number.isSafeInteger(item.childCount) ? item.childCount : 0;
                    if (childCount === 0) {
                        this.containers.set(item.logicalId, {
                            containerId: item.logicalId,
                            items: [],
                            hasMoreBefore: false,
                            hasMoreAfter: false,
                            childCount: 0,
                            loaded: true,
                            stale: false
                        });
                        continue;
                    }
                    const remaining = Math.max(1, this.maxCachedItems - this.rowsByLogicalId.size);
                    const limit = Math.max(1, Math.min(this.#effectivePageLimit(), remaining));
                    let page;
                    try {
                        page = await this.sendMessage({
                            type: 'GET_CONTAINER_PAGE',
                            sessionId: token.sessionId,
                            containerId: item.logicalId,
                            direction: 'next',
                            limit
                        });
                    } catch (error) {
                        this.onError?.(error);
                        console.warn('[SidebarSessionView] Group page load failed', item.logicalId, error);
                        continue;
                    }
                    if (!this.#isOperationCurrent(token)) return fetches;
                    fetches += 1;
                    const normalized = normalizeContainerPage(page, item.logicalId, childCount);
                    this.containers.set(item.logicalId, this.#createContainerWindow(normalized));
                    this.#cachePageItems(normalized.items);
                    this.#trimCaches();
                    for (const child of normalized.items) {
                        if (child.kind === 'group') nextQueue.push(child);
                    }
                    if (this.rowsByLogicalId.size >= this.maxCachedItems) break;
                } finally {
                    this.groupHydrationInFlight.delete(item.logicalId);
                }
            }
            queue = nextQueue;
        }
        return fetches;
    }

    /** Items inside the current bounded viewport window (visible + overscan) used to prioritize group hydration. */
    #visibleRenderableItems() {
        const viewport = this.#getViewport();
        const scrollTop = Math.max(0, Number(viewport.scrollTop) || 0);
        const height = Math.max(0, Number(viewport.height) || 0);
        const firstVisible = Math.max(0, Math.floor(scrollTop / this.rowHeight));
        const lastVisible = Math.max(firstVisible, Math.ceil((scrollTop + height) / this.rowHeight) - 1);
        const root = this.containers.get(this.rootContainerId);
        if (!root) return [];
        const items = [];
        let absoluteRow = this.rootWindowStartRow;
        const visit = (containerId, depth) => {
            const container = this.containers.get(containerId);
            if (!container) return;
            for (const item of container.items) {
                if (!item) continue;
                if (absoluteRow >= firstVisible - this.overscan && absoluteRow <= lastVisible + this.overscan) {
                    items.push(item);
                }
                absoluteRow += 1;
                if (item.kind === 'group' && !this.collapsedGroups.has(item.logicalId)) {
                    const childContainer = this.containers.get(item.logicalId);
                    if (childContainer) {
                        const before = absoluteRow;
                        visit(item.logicalId, depth + 1);
                        absoluteRow = before + childContainer.items.length;
                    }
                }
            }
        };
        visit(this.rootContainerId, 0);
        return items;
    }

    // --- Flattened loaded rows ---

    #flattenContainer(containerId, { depth = 0, inheritedColor = null, out = [] } = {}) {
        const container = this.containers.get(containerId);
        if (!container) return out;
        for (const node of container.items) {
            if (!node) continue;
            if (node.kind === 'group') {
                const display = groupDisplay(node);
                const collapsed = this.collapsedGroups.has(node.logicalId);
                const childRows = [];
                if (!collapsed) {
                    this.#flattenContainer(node.logicalId, {
                        depth: depth + 1,
                        inheritedColor: display.color,
                        out: childRows
                    });
                }
                if (this.liveOnly && childRows.length === 0) continue;
                out.push({
                    logicalId: node.logicalId,
                    kind: 'group',
                    node,
                    containerId: node.containerId,
                    groupColor: display.color,
                    displayName: display.name,
                    collapsed,
                    indented: depth > 0,
                    depth
                });
                out.push(...childRows);
            } else {
                if (this.liveOnly && !(node.liveTabIds && node.liveTabIds.length > 0)) continue;
                out.push({
                    logicalId: node.logicalId,
                    kind: 'tab',
                    node,
                    containerId: node.containerId,
                    groupColor: inheritedColor,
                    indented: depth > 0,
                    depth
                });
            }
        }
        return out;
    }

    #flattenRootRows() {
        if (!this.rootContainerId) return [];
        return this.#flattenContainer(this.rootContainerId, { depth: 0, inheritedColor: null, out: [] });
    }

    #estimateTotalRows() {
        const root = this.containers.get(this.rootContainerId);
        if (!root) return 0;
        if (this.liveOnly) return this.#flattenRootRows().length;
        if (!Number.isSafeInteger(root.childCount) || root.childCount < root.items.length) {
            // Fall back to loaded counts when metadata was unavailable in an older/test transport.
            return Math.max(root.items.length, this.#flattenRootRows().length);
        }
        let extra = 0;
        const countedGroups = new Set();
        const countGroupExtra = groupNode => {
            if (!groupNode || groupNode.kind !== 'group' || countedGroups.has(groupNode.logicalId)) return;
            countedGroups.add(groupNode.logicalId);
            if (this.collapsedGroups.has(groupNode.logicalId)) return;
            const groupChildCount = Number.isSafeInteger(groupNode.childCount) ? groupNode.childCount : 0;
            extra += groupChildCount;
            const childContainer = this.containers.get(groupNode.logicalId);
            if (childContainer) {
                for (const child of childContainer.items) {
                    if (child.kind === 'group') countGroupExtra(child);
                }
            }
        };
        for (const container of this.containers.values()) {
            if (container.containerId === this.rootContainerId) continue;
            // Group grandchildren are counted through their parent group nodes.
        }
        for (const item of root.items) {
            if (item.kind === 'group') countGroupExtra(item);
        }
        // Nested group nodes inside loaded group containers are counted when walking the root tree.
        const visitLoadedNestedGroups = (containerId) => {
            const container = this.containers.get(containerId);
            if (!container) return;
            for (const item of container.items) {
                if (item.kind === 'group' && !countedGroups.has(item.logicalId)) {
                    // The parent group's childCount already includes the nested group row itself; only add its own children.
                    countedGroups.add(item.logicalId);
                    if (!this.collapsedGroups.has(item.logicalId)) {
                        const nestedChildren = Number.isSafeInteger(item.childCount) ? item.childCount : 0;
                        extra += nestedChildren;
                        visitLoadedNestedGroups(item.logicalId);
                    }
                }
            }
        };
        for (const item of root.items) {
            if (item.kind === 'group') visitLoadedNestedGroups(item.logicalId);
        }
        return root.childCount + extra;
    }

    #makeRowDescriptor(row, overrides = {}) {
        const logicalId = row.logicalId;
        const isTab = row.kind === 'tab';
        const active = isTab && logicalId === this.activeLogicalId;
        const selected = isTab && this.selectedLogicalIds.has(logicalId);
        const searchMatch = this.searchState.active && logicalId !== undefined
            && this.searchState.resultIds.has(logicalId);
        const searchActiveMatch = this.searchState.active && this.searchState.activeLogicalId === logicalId;
        const keyboardCursor = this.keyboardCursorLogicalId === logicalId;
        return {
            logicalId,
            kind: row.kind,
            node: row.node,
            containerId: row.containerId,
            groupColor: row.groupColor ?? null,
            displayName: row.displayName,
            collapsed: Boolean(row.collapsed),
            indented: Boolean(row.indented),
            active,
            selected,
            live: Boolean(row.node?.liveTabIds?.length),
            searchMatch,
            searchActiveMatch,
            keyboardCursor,
            ...overrides
        };
    }

    #getViewport() {
        if (this._viewportOverride) return this._viewportOverride;
        return this.renderer?.getViewport?.() ?? { scrollTop: 0, height: 600 };
    }

    /** Computes visible+overscan row indices from the renderer viewport for the current mode. */
    #computeRenderPlan() {
        const viewport = this.#getViewport();
        const scrollTop = Math.max(0, Number(viewport.scrollTop) || 0);
        const height = Math.max(0, Number(viewport.height) || 0);
        // Search stays a highlight overlay on the bounded tree viewport so every loaded row remains selectable.
        const searchMode = this.searchState.active;
        const allRows = this.#flattenRootRows();
        const baseRow = this.rootWindowStartRow;
        const estimatedTotalRows = Math.max(allRows.length === 0 ? 0 : baseRow + allRows.length, this.#estimateTotalRows());
        // Scroll coordinates include the viewport's CSS top padding; ignore the padding for row-index math.
        const contentTop = Math.max(0, scrollTop - this.listPaddingTop);
        const firstVisible = Math.floor(contentTop / this.rowHeight);
        const lastVisible = Math.max(firstVisible, Math.ceil((contentTop + height) / this.rowHeight) - 1);
        const renderStart = Math.max(0, firstVisible - this.overscan);
        const renderEnd = lastVisible + this.overscan;
        const rows = [];
        for (let index = 0; index < allRows.length; index += 1) {
            const absoluteRow = baseRow + index;
            if (absoluteRow < renderStart || absoluteRow > renderEnd) continue;
            rows.push({ ...this.#makeRowDescriptor(allRows[index]), absoluteRow });
        }
        // Paint the window at the first rendered row's absolute position (plus list top padding), never at an
        // estimated renderStart when the loaded page begins later than the overscan boundary.
        const windowTop = rows.length > 0
            ? this.listPaddingTop + rows[0].absoluteRow * this.rowHeight
            : this.listPaddingTop + Math.max(0, renderStart) * this.rowHeight;
        const totalRows = Math.max(estimatedTotalRows, rows.length > 0 ? rows[rows.length - 1].absoluteRow + 1 : 0);
        return {
            rows,
            totalRows,
            windowTop,
            firstVisible,
            lastVisible,
            searchMode,
            allRows,
            baseRow
        };
    }

    /** Spacer height in scroll coordinates: rows plus the top/bottom padding owned by the virtual layout. */
    #totalHeightForRows(totalRows) {
        return Math.max(0, totalRows) * this.rowHeight + this.listPaddingTop + this.listPaddingBottom;
    }

    #positionForAnchor(anchorLogicalId, page, { center = true } = {}) {
        const items = Array.isArray(page?.items) ? page.items : [];
        const anchor = items.find(item => item?.logicalId === anchorLogicalId);
        if (!anchor) return;
        const anchorRow = estimateAbsoluteRowFromLabel(anchor.label, this.meta?.rootItemCount ?? null);
        const index = items.findIndex(item => item.logicalId === anchorLogicalId);
        this.rootWindowStartRow = Math.max(0, anchorRow - index);
        const plan = this.#computeRenderPlan();
        const renderedAnchor = plan.rows.find(row => row.logicalId === anchorLogicalId);
        if (renderedAnchor && renderedAnchor.absoluteRow >= plan.firstVisible && renderedAnchor.absoluteRow <= plan.lastVisible) return;
        const viewport = this.#getViewport();
        const height = Math.max(0, Number(viewport.height) || 0);
        const anchorOffset = center ? Math.max(0, anchorRow * this.rowHeight - Math.floor(height / 2)) : Math.max(0, anchorRow * this.rowHeight);
        if (typeof this.renderer?.setScrollTop === 'function') {
            this.renderer.setScrollTop(anchorOffset + this.listPaddingTop);
        }
    }

    #computeTotalHeight() {
        const plan = this.#computeRenderPlan();
        return this.#totalHeightForRows(plan.totalRows);
    }

    #syncWindowMetrics() {
        const plan = this.#computeRenderPlan();
        const totalHeight = this.#totalHeightForRows(plan.totalRows);
        this.lastTotalHeight = totalHeight;
        if (typeof this.renderer?.setWindowMetrics !== 'function') return;
        this.renderer.setWindowMetrics({ totalHeight, windowTop: plan.windowTop });
    }

    #rowShouldBeRendered(rowBase) {
        if (this.lastRenderedRange.endRow < this.lastRenderedRange.startRow) return false;
        // Search flattened rows for a bounded lookup; loaded rows are bounded by cache cap.
        const allRows = this.#flattenRootRows();
        const index = allRows.findIndex(row => row.logicalId === rowBase.logicalId);
        if (index === -1) return false;
        const absoluteRow = this.rootWindowStartRow + index;
        return absoluteRow >= this.lastRenderedRange.startRow && absoluteRow <= this.lastRenderedRange.endRow;
    }

    #compareRowOrder(a, b) {
        const aRows = this.#flattenRootRows();
        const ai = aRows.findIndex(row => row.logicalId === a.logicalId);
        const bi = aRows.findIndex(row => row.logicalId === b.logicalId);
        return ai - bi;
    }

    #isLogicalIdInRenderedRows(logicalId) {
        return this.lastRenderedRows.some(row => row.logicalId === logicalId);
    }

    #isLogicalIdRendered(logicalId) {
        return this.#isLogicalIdInRenderedRows(logicalId);
    }

    #patchRenderedRowIfPresent(logicalId, overrides = {}) {
        if (!logicalId) return 0;
        const rendered = this.lastRenderedRows.find(row => row.logicalId === logicalId);
        if (!rendered) return 0;
        // Recompute fresh descriptor from current model; search results may provide the node when tree cache lacks it.
        const baseRow = this.#flattenRootRows().find(row => row.logicalId === logicalId);
        if (!baseRow) return 0;
        const descriptor = this.#makeRowDescriptor(baseRow, overrides);
        const updated = { ...rendered, ...descriptor, logicalId };
        this.lastRenderedRows = this.lastRenderedRows.map(row => row.logicalId === logicalId ? updated : row);
        this.renderer.patchRow(updated);
        return 1;
    }

    #renderWindow({ force = true, emptyMessage = null } = {}) {
        const plan = this.#computeRenderPlan();
        const totalHeight = this.#totalHeightForRows(plan.totalRows);
        this.lastRenderedRows = plan.rows;
        this.lastTotalHeight = totalHeight;
        // The rendered range tracks the visible+overscan slice actually sent to the renderer.
        this.lastRenderedRange = plan.rows.length > 0
            ? { startRow: plan.rows[0].absoluteRow, endRow: plan.rows[plan.rows.length - 1].absoluteRow }
            : { startRow: 0, endRow: -1 };
        let message = emptyMessage;
        if (message === null) {
            if (!this.sessionId) message = 'No session active for this window. Select one above.';
            else message = 'Empty Session';
        }
        this.renderer.renderWindow({
            rows: plan.rows,
            totalRows: plan.totalRows,
            totalHeight,
            windowTop: plan.windowTop,
            listPaddingTop: this.listPaddingTop,
            listPaddingBottom: this.listPaddingBottom,
            emptyMessage: plan.rows.length === 0 ? message : null,
            isSearch: plan.searchMode,
            stale: this.staleContainers.size > 0
        });
        return plan;
    }

    /** Re-renders the visible bounded window after a display preference change. */
    refreshRendering() {
        this.#renderWindow({ force: true });
    }

    /** Handles a scroll position update; triggers cursor page loads near boundaries or a bounded region seek. */
    handleViewportScroll(viewport = null) {
        if (!this.sessionId) return;
        if (viewport) {
            // Explicit metrics let Node tests and non-DOM adapters drive scroll deterministically.
            this._viewportOverride = {
                scrollTop: Math.max(0, Number(viewport.scrollTop) || 0),
                height: Math.max(0, Number(viewport.height) || 0)
            };
        } else {
            this._viewportOverride = null;
        }
        const plan = this.#computeRenderPlan();
        let regionRequested = false;
        {
            const root = this.containers.get(this.rootContainerId);
            if (root && root.loaded) {
                const loadedStart = this.rootWindowStartRow;
                const loadedEnd = this.rootWindowStartRow + plan.allRows.length - 1;
                const firstVisible = plan.firstVisible;
                const lastVisible = plan.lastVisible;
                const intersectsLoaded = firstVisible <= loadedEnd && lastVisible >= loadedStart;
                if (!intersectsLoaded) {
                    // Large jump into an unknown region: resolve one bounded page around the target virtual row.
                    this.#requestRegionForVirtualRow(firstVisible, lastVisible);
                    regionRequested = true;
                } else {
                    if (root.hasMoreBefore && firstVisible - this.overscan <= loadedStart) {
                        void this.loadPage('prev');
                    }
                    if (root.hasMoreAfter && lastVisible + this.overscan >= loadedEnd) {
                        void this.loadPage('next');
                    }
                }
            }
        }
        if (regionRequested) return;
        this.#renderWindow({ force: true });
    }

    #requestRegionForVirtualRow(targetRow, lastVisibleRow = null) {
        if (!this.sessionId || !this.rootContainerId) return null;
        const root = this.containers.get(this.rootContainerId);
        const key = 'root:region';
        if (this.pageLoadsInFlight.has(key)) return this.pageLoadsInFlight.get(key);
        const token = this.#captureOperation();
        const estimatedRows = this.#estimateTotalRows();
        const totalRows = Math.max(estimatedRows, this.rootWindowStartRow + (root?.items.length ?? 0));
        const safeTarget = Math.max(0, Math.floor(Number(targetRow) || 0));
        const visibleLast = lastVisibleRow === null || lastVisibleRow === undefined
            ? safeTarget
            : Math.max(safeTarget, Math.floor(Number(lastVisibleRow) || 0));
        // Treat the final page span as near-bottom so a normal maximum-scroll position still fetches the container end
        // with one reverse bounded page instead of estimating a label beyond the end and leaving blank virtual rows.
        const nearBottom = totalRows > 0 && (visibleLast >= totalRows - 1 || safeTarget >= Math.max(0, totalRows - Math.min(this.pageSize, 100)));
        const promise = (async () => {
            try {
                let request;
                if (safeTarget <= 0) {
                    request = { direction: 'next', limit: this.#effectivePageLimit() };
                } else if (nearBottom) {
                    // Reverse paging without cursor starts at the container end in the bridge contract.
                    request = { direction: 'prev', limit: this.#effectivePageLimit() };
                } else {
                    // Bounded label estimate from the container's initial GAP spacing; never scans from rank 0.
                    // Label for row k is (k + 1) * GAP, so querying strictly after (safeTarget + 1) * GAP - 1 starts at safeTarget.
                    const afterLabel = Math.max(0, Math.round((safeTarget + 1) * FALLBACK_LABEL_STEP) - 1);
                    request = { direction: 'next', afterLabel, limit: this.#effectivePageLimit() };
                }
                const page = await this.sendMessage({
                    type: 'GET_CONTAINER_PAGE',
                    sessionId: token.sessionId,
                    containerId: token.rootContainerId,
                    ...request
                });
                if (!this.#isOperationCurrent(token)) return;
                const normalized = normalizeContainerPage(page, token.rootContainerId, root?.childCount ?? 0);
                const rootWindow = this.#createContainerWindow(normalized);
                const previousWindowStartRow = this.rootWindowStartRow;
                this.containers.set(token.rootContainerId, rootWindow);
                const requestedBottom = request.direction === 'prev' && request.beforeLabel === undefined;
                const requestedTop = request.direction === 'next' && request.afterLabel === undefined;
                if (requestedBottom) {
                    // Bottom page aligns its last row with the real/estimated end of the container.
                    const total = Number.isSafeInteger(normalized.childCount) && normalized.childCount >= normalized.items.length
                        ? normalized.childCount
                        : totalRows;
                    this.rootWindowStartRow = Math.max(0, total - normalized.items.length);
                } else if (requestedTop) {
                    this.rootWindowStartRow = 0;
                } else if (request.direction === 'prev') {
                    this.rootWindowStartRow = Math.max(0, previousWindowStartRow - normalized.items.length);
                } else {
                    // Place the returned page at its approximate absolute rank derived from its first label.
                    const labelRank = normalized.items.length > 0
                        ? estimateAbsoluteRowFromLabel(normalized.items[0].label, this.meta?.rootItemCount ?? null)
                        : safeTarget;
                    this.rootWindowStartRow = Math.max(0, Math.min(safeTarget, labelRank));
                }
                this.staleContainers.delete(token.rootContainerId);
                this.#cachePageItems(normalized.items);
                this.#pruneOrphanCache();
                await this.#hydrateGroupsBounded(token);
                if (!this.#isOperationCurrent(token)) return;
                this.#trimCaches();
                this.#renderWindow({ force: true });
            } catch (error) {
                this.onError?.(error);
                console.error('[SidebarSessionView] Region page load failed', error);
            } finally {
                this.pageLoadsInFlight.delete(key);
            }
        })();
        this.pageLoadsInFlight.set(key, promise);
        return promise;
    }

    /**
     * Loads one cursor page in the given direction from the root container.
     * Uses afterLabel (next) or beforeLabel (prev) from the first/last loaded item; never scans from rank 0.
     */
    async loadPage(direction) {
        const dir = direction === 'prev' ? 'prev' : 'next';
        if (!this.sessionId || !this.rootContainerId) return null;
        const root = this.containers.get(this.rootContainerId);
        if (!root || !root.loaded) return null;
        if (dir === 'next' && !root.hasMoreAfter) return null;
        if (dir === 'prev' && !root.hasMoreBefore) return null;
        const key = `root:${dir}`;
        if (this.pageLoadsInFlight.has(key)) return this.pageLoadsInFlight.get(key);
        const token = this.#captureOperation();
        const promise = (async () => {
            try {
                const current = this.containers.get(token.rootContainerId);
                if (!current || current.items.length === 0) return null;
                const cursorItem = dir === 'next' ? current.items[current.items.length - 1] : current.items[0];
                const request = {
                    type: 'GET_CONTAINER_PAGE',
                    sessionId: token.sessionId,
                    containerId: token.rootContainerId,
                    direction: dir,
                    limit: this.#effectivePageLimit()
                };
                if (dir === 'next') request.afterLabel = cursorItem.label;
                else request.beforeLabel = cursorItem.label;
                const page = await this.sendMessage(request);
                if (!this.#isOperationCurrent(token)) return null;
                const normalized = normalizeContainerPage(page, token.rootContainerId, current.childCount);
                if (!this.#isOperationCurrent(token)) return null;
                const existingIds = new Set(current.items.map(item => item.logicalId));
                const freshItems = normalized.items.filter(item => !existingIds.has(item.logicalId));
                if (dir === 'next') {
                    current.items = [...current.items, ...freshItems];
                    if (Number.isSafeInteger(normalized.childCount)) current.childCount = Math.max(current.childCount, normalized.childCount);
                    current.hasMoreAfter = normalized.hasMoreAfter;
                    current.hasMoreBefore = current.hasMoreBefore || normalized.hasMoreBefore;
                } else {
                    const prependedCount = freshItems.length;
                    current.items = [...freshItems, ...current.items];
                    if (Number.isSafeInteger(normalized.childCount)) current.childCount = Math.max(current.childCount, normalized.childCount);
                    current.hasMoreBefore = normalized.hasMoreBefore;
                    current.hasMoreAfter = current.hasMoreAfter || normalized.hasMoreAfter;
                    this.rootWindowStartRow = Math.max(0, this.rootWindowStartRow - prependedCount);
                }
                this.#cachePageItems(freshItems);
                this.staleContainers.delete(token.rootContainerId);
                await this.#hydrateGroupsBounded(token);
                if (!this.#isOperationCurrent(token)) return null;
                this.#trimCaches();
                this.#renderWindow({ force: true });
                return { direction: dir, items: freshItems, hasMoreBefore: current.hasMoreBefore, hasMoreAfter: current.hasMoreAfter };
            } catch (error) {
                this.onError?.(error);
                console.error('[SidebarSessionView] loadPage failed', error);
                return null;
            } finally {
                this.pageLoadsInFlight.delete(key);
            }
        })();
        this.pageLoadsInFlight.set(key, promise);
        return promise;
    }

    /** Coalesces stale/offscreen delta refreshes into at most one bounded viewport page seek. */
    #scheduleViewportRefresh() {
        if (this.refreshTimer !== null || this.refreshInFlight) {
            // A delta during an in-flight refresh queues one follow-up pass after it completes.
            if (this.refreshInFlight) this.refreshQueued = true;
            return;
        }
        this.refreshTimer = this.setTimeoutFn(() => {
            this.refreshTimer = null;
            void this.#refreshViewportPageOnce();
        }, this.refreshDelayMs);
    }

    async #refreshViewportPageOnce() {
        if (this.refreshInFlight) { this.refreshQueued = true; return; }
        if (!this.sessionId) return;
        if (this.searchState.active) return;
        const token = this.#captureOperation();
        this.refreshInFlight = true;
        try {
            const anchorRow = this.lastRenderedRows.find(row => row.kind === 'tab') ?? this.lastRenderedRows[0] ?? null;
            let anchorLogicalId = anchorRow?.logicalId ?? null;
            let containerId = anchorRow?.containerId ?? token.rootContainerId;
            if (!anchorLogicalId) {
                const root = this.containers.get(token.rootContainerId);
                const first = root?.items?.[0] ?? null;
                anchorLogicalId = first?.logicalId ?? null;
            }
            if (!anchorLogicalId) return;
            // A drop-inside-group move with an unknown container tail registers a pending target-container end reload.
            let pendingTarget = null;
            for (const [pendingContainerId, pendingRequest] of [...this.pendingContainerRefreshes]) {
                this.pendingContainerRefreshes.delete(pendingContainerId);
                if (!this.containers.has(pendingContainerId)) continue;
                pendingTarget = { containerId: pendingContainerId, ...pendingRequest };
                break;
            }
            const targetContainer = pendingTarget?.containerId ?? (this.containers.get(containerId) ? containerId : token.rootContainerId);
            const preferEnd = Boolean(pendingTarget?.preferEnd);
            const request = preferEnd
                ? { type: 'GET_CONTAINER_PAGE', sessionId: token.sessionId, containerId: targetContainer, direction: 'prev', limit: this.#effectivePageLimit() }
                : { type: 'GET_CONTAINER_PAGE', sessionId: token.sessionId, containerId: targetContainer, anchorLogicalId: pendingTarget?.anchorLogicalId ?? anchorLogicalId, limit: this.#effectivePageLimit() };
            const page = await this.sendMessage(request);
            if (!this.#isOperationCurrent(token)) return;
            const normalized = normalizeContainerPage(page, targetContainer, this.containers.get(targetContainer)?.childCount ?? 0);
            if (!this.#isOperationCurrent(token)) return;
            const container = this.#createContainerWindow(normalized);
            this.containers.set(targetContainer, container);
            if (targetContainer === token.rootContainerId) {
                if (preferEnd) {
                    const total = Number.isSafeInteger(normalized.childCount) && normalized.childCount >= normalized.items.length
                        ? normalized.childCount
                        : this.#estimateTotalRows();
                    this.rootWindowStartRow = Math.max(0, total - normalized.items.length);
                } else {
                    this.rootWindowStartRow = Math.max(0, (anchorRow?.absoluteRow ?? 0) - Math.max(0, normalized.items.findIndex(item => item.logicalId === (pendingTarget?.anchorLogicalId ?? anchorLogicalId))));
                }
            } else if (preferEnd && normalized.items.length > 0) {
                // Keep a moved child visible at the reloaded group end page; place the viewport over that row.
                const anchorIndex = normalized.items.findIndex(item => item.logicalId === pendingTarget?.anchorLogicalId);
                if (anchorIndex !== -1) {
                    const groupAbsolute = this.#absoluteRowOfContainerStart(targetContainer);
                    if (groupAbsolute !== null) {
                        const absoluteRow = groupAbsolute + anchorIndex;
                        const height = Math.max(0, Number(this.#getViewport().height) || 0);
                        const targetScroll = Math.max(0, 10 + absoluteRow * this.rowHeight - Math.floor(height / 2));
                        if (typeof this.renderer?.setScrollTop === 'function') this.renderer.setScrollTop(targetScroll);
                    }
                }
            }
            this.staleContainers.delete(targetContainer);
            this.#cachePageItems(normalized.items);
            await this.#hydrateGroupsBounded(token);
            if (!this.#isOperationCurrent(token)) return;
            this.#pruneOrphanCache();
            this.#trimCaches();
            this.#renderWindow({ force: true });
        } catch (error) {
            this.onError?.(error);
            console.error('[SidebarSessionView] Viewport refresh failed', error);
        } finally {
            this.refreshInFlight = false;
            if (this.refreshQueued) {
                this.refreshQueued = false;
                this.#scheduleViewportRefresh();
            }
        }
    }

    /** Rough absolute row of the first child in a group container from loaded flattened rows, or null. */
    #absoluteRowOfContainerStart(groupLogicalId) {
        const allRows = this.#flattenRootRows();
        const groupIndex = allRows.findIndex(row => row.logicalId === groupLogicalId);
        if (groupIndex === -1) return null;
        return this.rootWindowStartRow + groupIndex + 1;
    }

    /** Removes node cache entries that are no longer referenced by any loaded container page. */
    #pruneOrphanCache() {
        const referenced = new Set();
        for (const container of this.containers.values()) {
            for (const item of container.items) {
                referenced.add(item.logicalId);
                if (item.kind === 'group') referenced.add(item.logicalId);
            }
        }
        for (const id of [...this.rowsByLogicalId.keys()]) {
            if (!referenced.has(id)) this.rowsByLogicalId.delete(id);
        }
    }

    /** Enforces the maxCachedItems bound by trimming far page ends of loaded containers outside the rendered window. */
    #trimCaches() {
        if (this.rowsByLogicalId.size <= this.maxCachedItems) return;
        const protectedIds = new Set(this.lastRenderedRows.map(row => row.logicalId));
        // Protect ancestor group nodes of rendered rows so group headers/colors do not disappear while children render.
        for (const id of [...protectedIds]) {
            let node = this.rowsByLogicalId.get(id);
            let guard = 0;
            while (node && node.containerId !== this.rootContainerId && guard < 20) {
                protectedIds.add(node.containerId);
                node = this.rowsByLogicalId.get(node.containerId);
                guard += 1;
            }
        }
        const dropItem = (container, index) => {
            const [removed] = container.items.splice(index, 1);
            if (!removed) return 0;
            // Trimming the loaded buffer must never alter the true container childCount metadata.
            const flattenOne = this.#flattenContainerForSingle(removed);
            if (!this.#isIdReferenced(removed.logicalId)) this.rowsByLogicalId.delete(removed.logicalId);
            if (removed.kind === 'group') {
                const childContainer = this.containers.get(removed.logicalId);
                if (childContainer) {
                    for (const child of childContainer.items) {
                        if (!this.#isIdReferenced(child.logicalId)) this.rowsByLogicalId.delete(child.logicalId);
                    }
                    this.containers.delete(removed.logicalId);
                }
            }
            return flattenOne;
        };
        let guard = 0;
        while (this.rowsByLogicalId.size > this.maxCachedItems && guard < this.maxCachedItems * 4) {
            guard += 1;
            let trimmed = false;
            // Trim group containers first (their rows are nested inside the root window).
            for (const container of this.containers.values()) {
                if (container === this.containers.get(this.rootContainerId)) continue;
                if (container.items.length === 0) continue;
                const lastIndex = container.items.length - 1;
                if (!protectedIds.has(container.items[lastIndex].logicalId)) {
                    dropItem(container, lastIndex);
                    trimmed = true;
                    break;
                }
                if (!protectedIds.has(container.items[0].logicalId)) {
                    dropItem(container, 0);
                    trimmed = true;
                    break;
                }
            }
            if (trimmed) continue;
            const root = this.containers.get(this.rootContainerId);
            if (!root || root.items.length === 0) break;
            const renderStart = this.lastRenderedRange.startRow;
            const rootStart = this.rootWindowStartRow;
            const preferFront = renderStart > rootStart;
            const tryIndexes = preferFront ? [0, root.items.length - 1] : [root.items.length - 1, 0];
            let removedRootFrontFlatten = 0;
            for (const index of tryIndexes) {
                const item = root.items[index];
                if (!item || protectedIds.has(item.logicalId)) continue;
                const flattenCount = dropItem(root, index);
                if (index === 0) removedRootFrontFlatten = flattenCount;
                root.hasMoreBefore = root.hasMoreBefore || index === 0;
                root.hasMoreAfter = root.hasMoreAfter || index === root.items.length;
                trimmed = true;
                break;
            }
            if (removedRootFrontFlatten > 0) {
                this.rootWindowStartRow = Math.max(0, this.rootWindowStartRow + removedRootFrontFlatten);
            }
            if (!trimmed) break;
        }
        // If the cache is still over cap (e.g., many protected rows), evict oldest unreferenced entries defensively.
        if (this.rowsByLogicalId.size > this.maxCachedItems) {
            for (const id of [...this.rowsByLogicalId.keys()]) {
                if (this.rowsByLogicalId.size <= this.maxCachedItems) break;
                if (protectedIds.has(id)) continue;
                if (this.#isIdReferenced(id)) continue;
                this.rowsByLogicalId.delete(id);
            }
        }
    }

    #flattenContainerForSingle(item) {
        if (!item) return 0;
        if (item.kind !== 'group') return 1;
        if (this.collapsedGroups.has(item.logicalId)) return 1;
        const childContainer = this.containers.get(item.logicalId);
        if (!childContainer) return 1;
        return 1 + this.#flattenContainer(item.logicalId).length;
    }

    #isIdReferenced(logicalId) {
        for (const container of this.containers.values()) {
            if (container.items.some(item => item.logicalId === logicalId)) return true;
        }
        return false;
    }

    // --- Search ---

    #cancelSearchTimer() {
        if (this.searchTimer !== null) {
            this.clearTimeoutFn(this.searchTimer);
            this.searchTimer = null;
        }
    }

    #scheduleActiveSearchRerun() {
        if (!this.searchState.query || !this.searchState.query.trim() || !this.sessionId) return;
        this.#cancelSearchTimer();
        const token = ++this.searchToken;
        this.searchState.loading = true;
        this.searchTimer = this.setTimeoutFn(() => {
            this.searchTimer = null;
            if (token !== this.searchToken) return;
            void this.#runSearch(token, { cursor: null, append: false });
        }, this.searchDebounceMs);
    }

    setSearch(query) {
        const raw = String(query ?? '');
        const trimmed = raw.trim();
        this.#cancelSearchTimer();
        const token = ++this.searchToken;
        if (!trimmed) {
            const wasActive = this.searchState.active;
            this.searchState = {
                query: '',
                active: false,
                results: [],
                resultIds: new Set(),
                nextCursor: null,
                loading: false,
                activeLogicalId: null
            };
            if (wasActive) {
                // Exiting search reloads the current viewport page through one bounded cursor/anchor query.
                void this.#reloadViewportAfterSearch();
            } else {
                this.#renderWindow({ force: true });
            }
            return token;
        }
        this.searchState.query = trimmed;
        this.searchState.loading = false;
        this.searchState.activeLogicalId = null;
        this.searchTimer = this.setTimeoutFn(() => {
            this.searchTimer = null;
            if (token !== this.searchToken) return;
            void this.#runSearch(token, { cursor: null, append: false });
        }, this.searchDebounceMs);
        return token;
    }

    async #reloadViewportAfterSearch() {
        const token = this.#captureOperation();
        const root = this.containers.get(token.rootContainerId);
        if (!token.sessionId || !token.rootContainerId) {
            this.#renderWindow({ force: true });
            return;
        }
        const anchorRow = this.lastRenderedRows.find(row => row.kind === 'tab') ?? this.lastRenderedRows[0] ?? null;
        const anchorLogicalId = anchorRow?.logicalId ?? root?.items?.[0]?.logicalId ?? null;
        try {
            let page;
            if (anchorLogicalId) {
                page = await this.sendMessage({
                    type: 'GET_CONTAINER_PAGE',
                    sessionId: token.sessionId,
                    containerId: token.rootContainerId,
                    anchorLogicalId,
                    limit: this.#effectivePageLimit()
                });
            } else {
                page = await this.sendMessage({
                    type: 'GET_CONTAINER_PAGE',
                    sessionId: token.sessionId,
                    containerId: token.rootContainerId,
                    direction: 'next',
                    limit: this.#effectivePageLimit()
                });
            }
            if (!this.#isOperationCurrent(token)) return;
            const normalized = normalizeContainerPage(page, token.rootContainerId, root?.childCount ?? 0);
            const container = this.#createContainerWindow(normalized);
            this.containers.set(token.rootContainerId, container);
            const anchorIndex = anchorLogicalId ? normalized.items.findIndex(item => item.logicalId === anchorLogicalId) : -1;
            if (anchorIndex !== -1) {
                this.rootWindowStartRow = Math.max(0, (anchorRow?.absoluteRow ?? 0) - anchorIndex);
            } else {
                this.rootWindowStartRow = 0;
            }
            this.#cachePageItems(normalized.items);
            this.#pruneOrphanCache();
            await this.#hydrateGroupsBounded(token);
            if (!this.#isOperationCurrent(token)) return;
            this.#trimCaches();
        } catch (error) {
            this.onError?.(error);
            console.warn('[SidebarSessionView] Reload after search failed', error);
        }
        if (!this.#isOperationCurrent(token)) return;
        this.#renderWindow({ force: true });
    }

    async #runSearch(token, { cursor = null, append = false } = {}) {
        if (!this.sessionId || token !== this.searchToken) return;
        const operation = this.#captureOperation();
        this.searchState.loading = true;
        const queryAtSend = this.searchState.query;
        let response;
        try {
            response = await this.sendMessage({
                type: 'SEARCH_LOGICAL_NODES',
                sessionId: operation.sessionId,
                query: queryAtSend,
                containerId: null,
                liveOnly: Boolean(this.liveOnly),
                cursor: cursor ?? null,
                limit: this.#effectivePageLimit(),
                searchToken: token
            });
        } catch (error) {
            if (token === this.searchToken && this.#isOperationCurrent(operation)) this.searchState.loading = false;
            this.onError?.(error);
            console.warn('[SidebarSessionView] Search failed', error);
            return;
        }
        // Ignore responses for a superseded query token or a previous session epoch.
        if (!this.#isOperationCurrent(operation)) return;
        if (token !== this.searchToken || response?.searchToken !== token) return;
        if (this.searchState.query !== queryAtSend) return;
        const matches = Array.isArray(response?.matches)
            ? response.matches.map(raw => {
                const node = normalizeNode(raw);
                if (!node) return null;
                if (!Array.isArray(raw.liveTabIds) && response.liveByLogicalId && Array.isArray(response.liveByLogicalId[node.logicalId])) {
                    node.liveTabIds = [...response.liveByLogicalId[node.logicalId]];
                }
                if (!Array.isArray(node.liveTabIds)) node.liveTabIds = [];
                return node;
            }).filter(Boolean)
            : [];
        if (append) {
            const existing = new Set(this.searchState.results.map(node => node.logicalId));
            const fresh = matches.filter(node => !existing.has(node.logicalId));
            this.searchState.results = [...this.searchState.results, ...fresh];
        } else {
            this.searchState.results = matches;
            this.searchState.activeLogicalId = null;
        }
        // Bound the retained search result buffer as well, independent of session size.
        if (this.searchState.results.length > this.maxCachedItems) {
            this.searchState.results = this.searchState.results.slice(-this.maxCachedItems);
        }
        this.searchState.resultIds = new Set(this.searchState.results.map(node => node.logicalId));
        this.searchState.nextCursor = response?.nextCursor ?? null;
        this.searchState.loading = false;
        this.searchState.active = true;
        this.#renderWindow({ force: true });
        this.onSearchUpdated?.({
            query: queryAtSend,
            token,
            results: this.getSearchResults(),
            nextCursor: this.searchState.nextCursor
        });
    }

    async loadMoreSearchResults() {
        if (!this.searchState.active || !this.searchState.nextCursor || this.searchState.loading) return null;
        const token = this.searchToken;
        return this.#runSearch(token, { cursor: this.searchState.nextCursor, append: true });
    }

    setSearchActiveLogicalId(logicalId) {
        const previous = this.searchState.activeLogicalId;
        if (previous === logicalId) return;
        this.searchState.activeLogicalId = logicalId ?? null;
        if (previous) this.#patchRenderedRowIfPresent(previous);
        if (this.searchState.activeLogicalId) this.#patchRenderedRowIfPresent(this.searchState.activeLogicalId);
    }

    // --- Locate / reveal ---

    isLogicalIdLoaded(logicalId) {
        return Boolean(this.rowsByLogicalId.get(logicalId))
            || this.#isIdReferenced(logicalId)
            || this.searchState.results.some(node => node.logicalId === logicalId);
    }

    /** Ensures a loaded logical row is inside the rendered virtual window, scrolling the viewport if needed. */
    revealLoadedLogicalId(logicalId) {
        if (!this.lastRenderedRows.some(row => row.logicalId === logicalId)) {
            const allRows = this.#flattenRootRows();
            const index = allRows.findIndex(row => row.logicalId === logicalId);
            if (index === -1) return false;
            const absoluteRow = this.rootWindowStartRow + index;
            const targetScroll = Math.max(0, this.listPaddingTop + absoluteRow * this.rowHeight - this.rowHeight);
            if (typeof this.renderer?.setScrollTop === 'function') this.renderer.setScrollTop(targetScroll);
            this.#renderWindow({ force: true });
        }
        return this.lastRenderedRows.some(row => row.logicalId === logicalId);
    }

    /**
     * Reveals an arbitrary logical tab via bounded anchor page(s): discovers its container chain with
     * GET_LOGICAL_ITEMS for single ids (never N), then loads one anchor page per container level.
     */
    async revealLogicalId(logicalId, { expandGroups = true } = {}) {
        if (!this.sessionId || !logicalId) return false;
        const token = this.#captureOperation();
        if (this.isLogicalIdLoaded(logicalId)) {
            if (this.revealLoadedLogicalId(logicalId)) {
                const row = this.#flattenRootRows().find(candidate => candidate.logicalId === logicalId);
                if (row && this.collapsedGroups.has(row.containerId)) {
                    this.collapsedGroups.delete(row.containerId);
                    this.#renderWindow({ force: true });
                }
                return true;
            }
        }
        const chain = [];
        let currentNode = this.rowsByLogicalId.get(logicalId)
            ?? this.searchState.results.find(node => node.logicalId === logicalId)
            ?? null;
        if (!currentNode) {
            try {
                const response = await this.sendMessage({ type: 'GET_LOGICAL_ITEMS', logicalIds: [logicalId] });
                if (!this.#isOperationCurrent(token)) return false;
                currentNode = normalizeNode(Array.isArray(response?.items) ? response.items[0] : null);
            } catch (error) {
                this.onError?.(error);
                return false;
            }
        }
        if (!currentNode) return false;
        this.#cacheNode(currentNode);
        chain.push({ anchorId: logicalId, containerId: currentNode.containerId });
        let guard = 0;
        while (currentNode.containerId !== token.rootContainerId && guard < 20) {
            guard += 1;
            const groupId = currentNode.containerId;
            let groupNode = this.rowsByLogicalId.get(groupId) ?? this.searchState.results.find(node => node.logicalId === groupId) ?? null;
            if (!groupNode) {
                try {
                    const response = await this.sendMessage({ type: 'GET_LOGICAL_ITEMS', logicalIds: [groupId] });
                    if (!this.#isOperationCurrent(token)) return false;
                    groupNode = normalizeNode(Array.isArray(response?.items) ? response.items[0] : null);
                } catch (error) {
                    this.onError?.(error);
                    break;
                }
            }
            if (!groupNode) break;
            if (expandGroups) this.collapsedGroups.delete(groupId);
            chain.unshift({ anchorId: groupId, containerId: groupNode.containerId, groupNode });
            currentNode = groupNode;
        }
        // Load pages from root down to the target container, each bounded around its anchor label.
        try {
            const rootAnchor = chain.length > 0 ? chain[0].anchorId : logicalId;
            const rootPage = await this.sendMessage({
                type: 'GET_CONTAINER_PAGE',
                sessionId: token.sessionId,
                containerId: token.rootContainerId,
                anchorLogicalId: rootAnchor,
                limit: this.#effectivePageLimit()
            });
            if (!this.#isOperationCurrent(token)) return false;
            const normalizedRoot = normalizeContainerPage(rootPage, token.rootContainerId, this.containers.get(token.rootContainerId)?.childCount ?? 0);
            this.containers.set(token.rootContainerId, this.#createContainerWindow(normalizedRoot));
            const rootAnchorNode = normalizedRoot.items.find(item => item.logicalId === rootAnchor);
            const rootAnchorIndex = normalizedRoot.items.findIndex(item => item.logicalId === rootAnchor);
            const rootAnchorRank = rootAnchorNode
                ? estimateAbsoluteRowFromLabel(rootAnchorNode.label, this.meta?.rootItemCount ?? null)
                : 0;
            this.rootWindowStartRow = rootAnchorIndex !== -1
                ? Math.max(0, rootAnchorRank - rootAnchorIndex)
                : 0;
            this.#cachePageItems(normalizedRoot.items);
            for (const level of chain) {
                if (level === chain[0] && level.containerId === token.rootContainerId) continue;
                if (level.groupNode) this.#cacheNode(level.groupNode);
                const groupPage = await this.sendMessage({
                    type: 'GET_CONTAINER_PAGE',
                    sessionId: token.sessionId,
                    containerId: level.containerId,
                    anchorLogicalId: level.anchorId,
                    limit: this.#effectivePageLimit()
                });
                if (!this.#isOperationCurrent(token)) return false;
                const normalizedGroup = normalizeContainerPage(groupPage, level.containerId, level.groupNode?.childCount ?? 0);
                this.containers.set(level.containerId, this.#createContainerWindow(normalizedGroup));
                this.#cachePageItems(normalizedGroup.items);
            }
            // Ensure group containers loaded from root anchor page have their children refreshed around chain anchors.
            await this.#hydrateGroupsBounded(token, { maxFetches: 1 });
            if (!this.#isOperationCurrent(token)) return false;
            this.#pruneOrphanCache();
            // Re-render and bring the row into the rendered range using the label-derived absolute rank.
            const targetRow = this.#flattenRootRows().findIndex(row => row.logicalId === logicalId);
            if (targetRow !== -1) {
                const absoluteRow = this.rootWindowStartRow + targetRow;
                const viewport = this.#getViewport();
                const desiredTop = Math.max(0, this.listPaddingTop + absoluteRow * this.rowHeight - Math.floor((viewport.height || 600) / 2));
                if (typeof this.renderer?.setScrollTop === 'function') this.renderer.setScrollTop(desiredTop);
            }
            this.#renderWindow({ force: true });
            this.#trimCaches();
            return this.lastRenderedRows.some(row => row.logicalId === logicalId);
        } catch (error) {
            this.onError?.(error);
            console.warn('[SidebarSessionView] Reveal failed', error);
            return false;
        }
    }

    /** Loads the single active native tab mapping metadata for callers needing the bridge's activeNativeTabId. */
    getActiveNativeTabId() {
        return this.meta?.activeNativeTabId ?? null;
    }

    #cancelPendingTimers() {
        if (this.searchTimer !== null) {
            this.clearTimeoutFn(this.searchTimer);
            this.searchTimer = null;
        }
        if (this.refreshTimer !== null) {
            this.clearTimeoutFn(this.refreshTimer);
            this.refreshTimer = null;
        }
        this.refreshQueued = false;
    }

    dispose() {
        this._disposed = true;
        this.#cancelPendingTimers();
        this.searchToken += 1;
        this.pageLoadsInFlight.clear();
    }
}

export default SidebarSessionView;

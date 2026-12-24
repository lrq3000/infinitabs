// Native live-tab synchronization for the InfiniTabs logical core.
// This module owns Chrome tabs/tabGroups listeners, small runtime live maps, reference-counted programmatic
// ownership, per-tab import serialization, per-window move serialization, pending mount tokens, and strict
// unmount checkpoints. It never reads or writes bookmarks; persistent state changes go only through
// LogicalRepository methods (and therefore through MutationPipeline write sets).

import { resolveNativePlacement } from './live-placement.js';

const extensionInternalUrlPattern = /^chrome-extension:\/\/[^/]+\/(?:mru|bridge)[^/]*\.html(?:[?#]|$)/i;

// Upper bound for the background reconciliation of an onCreated tab that arrived while a mount token was still
// unresolved past the short mountTokenTimeoutMs wait. Reaching the cap treats the tab as an ordinary user tab.
const deferredMountHardCapMs = 30000;

// Upper bound on the number of native tab ids passed to repository.clearUnmountPending in one mutation
// transaction. Large startup recoveries issue sequential bounded chunks instead of one unbounded write set.
const clearUnmountPendingBatchSize = 500;

const getTabUrl = tab => {
    if (tab && typeof tab.pendingUrl === 'string' && tab.pendingUrl.length > 0) return tab.pendingUrl;
    if (tab && typeof tab.url === 'string') return tab.url;
    return '';
};

const getExtensionUrl = (chrome, relativePath) => {
    try {
        const value = chrome?.runtime?.getURL?.(relativePath);
        return typeof value === 'string' && value.length > 0 ? value : null;
    } catch {
        return null;
    }
};

const isWorkspaceBridgeUrl = (url, chrome) => {
    if (typeof url !== 'string' || url.length === 0) return false;
    const bridgeUrl = getExtensionUrl(chrome, 'mru/popup.html?bridge=workspace');
    const withoutHash = url.split('#', 1)[0];
    if (bridgeUrl && withoutHash === bridgeUrl) return true;
    return /^chrome-extension:\/\/[^/]+\/mru\/popup\.html\?(?:[^#]*&)?bridge=workspace(?:&|$)/i.test(withoutHash);
};

/**
 * Default internal-tab classifier. Extension-owned MRU/popup pages and workspace bridge tab URLs must never
 * become logical records or live placement neighbors. Tests and callers may pass a stricter predicate.
 */
export function defaultIsInternalTab(tab, chrome = null) {
    if (!tab || typeof tab !== 'object') return true;
    if (tab.internal === true || tab.isInternal === true || tab.internalTab === true || tab.ignored === true) return true;
    const candidates = [tab.url, tab.pendingUrl].filter(candidate => typeof candidate === 'string' && candidate.length > 0);
    if (candidates.length === 0) return false;
    const mruPrefix = getExtensionUrl(chrome, 'mru/');
    for (const url of candidates) {
        if (mruPrefix && url.startsWith(mruPrefix)) return true;
        if (isWorkspaceBridgeUrl(url, chrome)) return true;
        if (extensionInternalUrlPattern.test(url)) return true;
    }
    return false;
}

/**
 * Reference-counted in-flight ownership for native tab IDs. Set-like reads (has, iteration) hide the internal
 * reference counts while add/delete behave like an owned set: concurrent programmatic operations sharing a tab ID
 * each hold one reference and release only their own share in finally blocks.
 */
export class LiveTabOwnership {
    #counts = new Map();

    add(id) {
        this.#counts.set(id, (this.#counts.get(id) || 0) + 1);
        return this;
    }

    delete(id) {
        const count = this.#counts.get(id);
        if (count === undefined) return false;
        if (count > 1) {
            this.#counts.set(id, count - 1);
            return true;
        }
        return this.#counts.delete(id);
    }

    has(id) {
        return this.#counts.has(id);
    }

    get size() {
        return this.#counts.size;
    }

    [Symbol.iterator]() {
        return this.#counts.keys();
    }
}

export class LiveTabSync {
    constructor({
        chrome,
        repository,
        getWindowSession = () => null,
        isInternalTab = defaultIsInternalTab,
        liveGroupLinks = new Map(),
        clock = () => Date.now(),
        sessionService = null,
        ownership = new LiveTabOwnership(),
        ungroupSettleMs = 30,
        mountTokenTimeoutMs = 2000,
        onTabVisited = null,
        mru = null,
        maxNativeSnapshots = 512
    } = {}) {
        if (!chrome || !chrome.tabs) throw new TypeError('LiveTabSync requires a Chrome-like object with tabs APIs');
        if (!repository) throw new TypeError('LiveTabSync requires a LogicalRepository instance');
        if (typeof getWindowSession !== 'function') throw new TypeError('getWindowSession must be a function');
        this.chrome = chrome;
        this.repository = repository;
        this.getWindowSession = getWindowSession;
        this.customInternalTabPredicate = typeof isInternalTab === 'function' && isInternalTab !== defaultIsInternalTab ? isInternalTab : null;
        this.liveGroupLinks = liveGroupLinks instanceof Map ? liveGroupLinks : new Map(Object.entries(liveGroupLinks ?? {}));
        this.clock = typeof clock === 'function' ? clock : () => Date.now();
        this.sessionService = sessionService;
        this.ownership = ownership;
        this.ungroupSettleMs = Number.isFinite(ungroupSettleMs) && ungroupSettleMs >= 0 ? ungroupSettleMs : 30;
        // Bounded wait used by tabs.onCreated to learn which native tab a still-unresolved chrome.tabs.create call
        // belongs to. The default 2000 ms keeps event handling responsive when a create promise hangs.
        this.mountTokenTimeoutMs = Number.isFinite(mountTokenTimeoutMs) && mountTokenTimeoutMs > 0 ? mountTokenTimeoutMs : 2000;
        // Optional MRU visit tracking hooks invoked after a native activation updates lastActiveLogical.
        this.onTabVisited = typeof onTabVisited === 'function' ? onTabVisited : null;
        this.mru = mru && typeof mru.observeLogicalVisit === 'function' ? mru : null;
        // Small bounded LRU of last observed native URL/title per native tab id, updated by create/update/sync events
        // before a close can arrive so unexpected tabs.onRemoved can persist the last-known metadata checkpoint.
        this.maxNativeSnapshots = Number.isFinite(maxNativeSnapshots) && maxNativeSnapshots > 0 ? Math.floor(maxNativeSnapshots) : 512;
        this.lastNativeSnapshots = new Map();

        this.started = false;
        this.listenerGeneration = 0;
        this.listeners = [];
        // Monotonic lifecycle epoch incremented unconditionally by stop(). Deferred mount-candidate continuations
        // capture this value at deferral time and abandon their import whenever the epoch changes, so an awaited
        // chrome.tabs.get or placement query cannot resume after stop() and create a logical record.
        this.stopGeneration = 0;

        // Pending mount tokens are bounded by in-flight mounts. Each token records the exact native Tab object
        // returned by one specific chrome.tabs.create call through createdTabPromise; tabs.onCreated must prove the
        // observed native tab id equals that resolved tab's id before treating it as a mount result. URL matching or
        // positional fallback is never used, so unrelated tabs can never consume a mount token or inherit its attachment.
        this.pendingMountTokens = [];
        this.inFlightMounts = new Map();
        // Native tab IDs whose onCreated was observed while same-window mount tokens still had an unresolved tabId
        // and the short mountTokenTimeoutMs wait expired without proof that the tab is unrelated. Rather than importing
        // an ambiguous native tab under a new logical record, a background continuation waits (bounded by
        // deferredMountHardCapMs) for the slow create calls to settle and reconciles the tab through the same per-tab queue.
        this.deferredMountCandidateTabs = new Map();

        // Operation queues: per native tab (imports/group changes), per window (moves), per tab (metadata writes).
        this.tabQueues = new Map();
        this.windowMoveQueues = new Map();
        this.metadataQueues = new Map();

        // Native group link runtime cache and single-flight logical group creation.
        this.loadedGroupWindows = new Set();
        this.groupLinksLoading = new Map();
        this.groupCreationInFlight = new Map();

        // Closing tabs are strongly suppressed while unmount closes native tabs; ownership additionally covers
        // programmatic grouping/moving so temporary -1 groupId feedback is never applied to the logical tree.
        this.closingTabIds = new Set();
        this.ungroupTimers = new Map();
        // Reference counts of logical IDs with an active unmountLogicalIds call. syncWindowToSession consults this so
        // it never clears unmountPending on a link whose strict unmount checkpoint or tabs.remove is still in flight.
        this.unmountingLogicalIds = new Map();

        // SessionService registers temporary native bridge tab IDs here so session switches can keep a window alive
        // without ever importing, moving, or closing the bridge as a logical tab.
        this.protectedTabIds = new Set();
    }

    setSessionService(sessionService) {
        this.sessionService = sessionService ?? null;
    }

    /**
     * Public internal-tab classifier delegating to the same private logic used by every listener and sync path,
     * including protected native tab IDs (checked before includeBridge/exclude predicates) and the configured
     * custom predicate. Exposed as a prototype method so no constructor property shadows this shared logic.
     */
    isInternalTab(tab, options = {}) {
        return this.#isInternalTab(tab, options);
    }

    /**
     * Awaits the journal durability barrier when present (the handoff contract for strict checkpoints), falling back
     * to materialization only for legacy receipt shapes that do not expose durable.
     */
    async #awaitReceiptDurable(receipt) {
        if (!receipt) return;
        if (receipt.durable && typeof receipt.durable.then === 'function') {
            await receipt.durable;
            return;
        }
        if (receipt.materialized && typeof receipt.materialized.then === 'function') {
            await receipt.materialized;
        }
    }

    getOwnership() {
        return this.ownership;
    }

    /** Registers a native tab ID as a protected internal bridge/helper tab that LiveTabSync must never import or close. */
    addProtectedTabId(nativeTabId) {
        if (nativeTabId !== undefined && nativeTabId !== null) this.protectedTabIds.add(nativeTabId);
        return this;
    }

    /** Removes protection from a native tab ID so explicit later handling can treat it as an ordinary native tab. */
    removeProtectedTabId(nativeTabId) {
        return this.protectedTabIds.delete(nativeTabId);
    }

    isProtectedTabId(nativeTabId) {
        return this.protectedTabIds.has(nativeTabId);
    }

    /**
     * Registers every native listener exactly once. The wrapper captures a generation so a stopped instance ignores
     * callbacks retained by minimal test mocks that do not implement removeListener.
     */
    start() {
        if (this.started) return;
        this.started = true;
        const generation = ++this.listenerGeneration;
        const bind = (target, eventName, handler) => {
            const event = target?.[eventName];
            if (!event || typeof event.addListener !== 'function') return;
            const wrapped = (...args) => {
                if (!this.started || this.listenerGeneration !== generation) return;
                try {
                    const result = handler(...args);
                    if (result && typeof result.catch === 'function') {
                        result.catch(error => console.warn(`[LiveTabSync] ${eventName} listener failed`, error));
                    }
                } catch (error) {
                    console.warn(`[LiveTabSync] ${eventName} listener failed`, error);
                }
            };
            try {
                event.addListener(wrapped);
                this.listeners.push({ event, eventName, handler: wrapped });
            } catch (error) {
                console.warn(`[LiveTabSync] could not register ${eventName} listener`, error);
            }
        };

        bind(this.chrome.tabs, 'onCreated', tab => this.#handleTabCreated(tab));
        bind(this.chrome.tabs, 'onUpdated', (tabId, changeInfo, tab) => this.#handleTabUpdated(tabId, changeInfo ?? {}, tab));
        bind(this.chrome.tabs, 'onRemoved', (tabId, removeInfo) => this.#handleTabRemoved(tabId, removeInfo ?? {}));
        bind(this.chrome.tabs, 'onMoved', (tabId, moveInfo) => this.#handleTabMoved(tabId, moveInfo ?? {}));
        // Chrome fires tabs.onMoved only for moves within one window; a cross-window native move delivers
        // tabs.onAttached with the destination window, so logical migration must listen for that too.
        bind(this.chrome.tabs, 'onAttached', (tabId, attachInfo) => this.#handleTabAttached(tabId, attachInfo ?? {}));
        bind(this.chrome.tabs, 'onActivated', activeInfo => this.#handleTabActivated(activeInfo ?? {}));
        bind(this.chrome.tabGroups, 'onCreated', group => this.#handleTabGroupCreated(group));
        bind(this.chrome.tabGroups, 'onUpdated', group => this.#handleTabGroupUpdated(group));
        bind(this.chrome.tabGroups, 'onRemoved', group => this.#handleTabGroupRemoved(group));
    }

    /**
     * Unsubscribes all listeners when the Chrome event supports removeListener and cancels every pending timer.
     * The generation increment is the fallback for test mocks that only record callbacks and cannot remove them.
     */
    stop() {
        this.started = false;
        this.listenerGeneration += 1;
        // Advance the deferred-import lifecycle epoch synchronously before cancelling candidates so any continuation
        // suspended on an await observes the new epoch as soon as its promise resumes.
        this.stopGeneration += 1;
        for (const entry of this.listeners) {
            try {
                if (entry.event && typeof entry.event.removeListener === 'function') {
                    entry.event.removeListener(entry.handler);
                }
            } catch (error) {
                console.warn(`[LiveTabSync] could not remove ${entry.eventName} listener`, error);
            }
        }
        this.listeners = [];
        this.#cancelAllTimers();
    }

    #cancelAllTimers() {
        for (const timerId of this.ungroupTimers.values()) {
            try { clearTimeout(timerId); } catch { /* Clearing an already-fired timer is harmless. */ }
        }
        this.ungroupTimers.clear();
        for (const tabId of [...this.deferredMountCandidateTabs.keys()]) {
            this.#cancelDeferredMountCandidate(tabId);
        }
    }

    /**
     * Suppresses and forgets a deferred mount-candidate continuation for one native tab id. Used on tabs.onRemoved
     * (a closed tab must never be imported later) and on stop() (a stopped instance must ignore pending work).
     * Clearing the hard-cap timer and waking its waiter prevents leaked timers or hanging continuation promises.
     */
    #cancelDeferredMountCandidate(tabId) {
        const entry = this.deferredMountCandidateTabs.get(tabId);
        if (!entry) return;
        entry.handled = true;
        if (entry.timer !== null) {
            try { clearTimeout(entry.timer); } catch { /* ignore */ }
            entry.timer = null;
        }
        if (this.deferredMountCandidateTabs.get(tabId) === entry) this.deferredMountCandidateTabs.delete(tabId);
        if (typeof entry.cancelWait === 'function') entry.cancelWait();
    }

    #cancelUngroupTimer(tabId) {
        const timerId = this.ungroupTimers.get(tabId);
        if (timerId === undefined) return;
        try { clearTimeout(timerId); } catch { /* ignore */ }
        this.ungroupTimers.delete(tabId);
    }

    #scheduleUngroupTimer(tabId, schedule) {
        this.#cancelUngroupTimer(tabId);
        const timerId = setTimeout(() => {
            this.ungroupTimers.delete(tabId);
            if (!this.started) return;
            schedule();
        }, this.ungroupSettleMs);
        if (timerId && typeof timerId.unref === 'function') timerId.unref();
        this.ungroupTimers.set(tabId, timerId);
    }

    #isInternalTab(tab, { includeBridge = false } = {}) {
        if (!tab) return true;
        // Protected bridge IDs behave like internal helper tabs regardless of URL or includeBridge.
        if (tab.id !== undefined && tab.id !== null && this.protectedTabIds.has(tab.id)) return true;
        if (includeBridge && !this.customInternalTabPredicate) {
            const urls = [tab.url, tab.pendingUrl].filter(url => typeof url === 'string');
            if (urls.some(url => isWorkspaceBridgeUrl(url, this.chrome))) return false;
        }
        if (this.customInternalTabPredicate) return Boolean(this.customInternalTabPredicate(tab));
        return defaultIsInternalTab(tab, this.chrome);
    }

    async #getWindowSession(windowId) {
        try {
            const value = await this.getWindowSession(windowId);
            return typeof value === 'string' && value.length > 0 ? value : null;
        } catch (error) {
            console.warn('[LiveTabSync] getWindowSession failed', windowId, error);
            return null;
        }
    }

    #nativeSnapshot(tab) {
        return {
            nativeTabId: tab.id,
            windowId: tab.windowId,
            nativeGroupId: Number.isInteger(tab.groupId) ? tab.groupId : -1,
            lastKnownIndex: Number.isInteger(tab.index) ? tab.index : 0,
            lastKnownUrl: getTabUrl(tab),
            lastKnownTitle: typeof tab.title === 'string' ? tab.title : ''
        };
    }

    /**
     * Records the last observed URL/title for a native tab id in a bounded LRU map. Accepts either a tab-like object
     * (which may carry id) or a tab id as source, plus an optional changeInfo-shaped patch whose defined url/title
     * override the source tab fields. The oldest entry is evicted when maxNativeSnapshots is exceeded.
     */
    #rememberNativeSnapshot(source, patch = {}) {
        let tabId = null;
        let sourceTab = null;
        if (source && typeof source === 'object') {
            tabId = source.id;
            sourceTab = source;
        } else {
            tabId = source;
        }
        if (tabId === undefined || tabId === null) return null;
        const previous = this.lastNativeSnapshots.get(tabId) ?? { url: '', title: '' };
        const patchUrl = patch && patch.url !== undefined ? patch.url : undefined;
        const sourceUrl = sourceTab ? getTabUrl(sourceTab) : undefined;
        let url = patchUrl !== undefined ? patchUrl : sourceUrl;
        if (typeof url !== 'string') url = previous.url;
        const patchTitle = patch && patch.title !== undefined ? patch.title : undefined;
        const sourceTitle = sourceTab && typeof sourceTab.title === 'string' ? sourceTab.title : undefined;
        let title = patchTitle !== undefined ? patchTitle : sourceTitle;
        if (typeof title !== 'string') title = previous.title;
        const snapshot = { url, title };
        this.lastNativeSnapshots.delete(tabId);
        this.lastNativeSnapshots.set(tabId, snapshot);
        while (this.lastNativeSnapshots.size > this.maxNativeSnapshots) {
            const oldestKey = this.lastNativeSnapshots.keys().next().value;
            this.lastNativeSnapshots.delete(oldestKey);
        }
        return snapshot;
    }

    /**
     * Picks the unmount metadata source: the active live attachment when one is active, otherwise the live
     * attachment whose link was updated most recently (tie-broken by native tab lastAccessed), never simply the
     * lowest numeric native tab id.
     */
    #selectPrimaryLiveAttachment(liveTabs) {
        const active = liveTabs.find(entry => entry.tab && entry.tab.active === true);
        if (active) return active;
        let best = liveTabs[0];
        if (!best) return null;
        let bestUpdatedAt = Number.isFinite(best.link?.updatedAt) ? best.link.updatedAt : -Infinity;
        let bestLastAccessed = Number.isFinite(best.tab?.lastAccessed) ? best.tab.lastAccessed : -Infinity;
        for (const entry of liveTabs) {
            const updatedAt = Number.isFinite(entry.link?.updatedAt) ? entry.link.updatedAt : -Infinity;
            const lastAccessed = Number.isFinite(entry.tab?.lastAccessed) ? entry.tab.lastAccessed : -Infinity;
            if (updatedAt > bestUpdatedAt || (updatedAt === bestUpdatedAt && lastAccessed > bestLastAccessed)) {
                best = entry;
                bestUpdatedAt = updatedAt;
                bestLastAccessed = lastAccessed;
            }
        }
        return best;
    }

    #placementCreateArgs(placement) {
        if (!placement || placement.endOfContainer || !placement.anchorLogicalId) {
            return { anchorLogicalId: null, relation: 'after' };
        }
        return {
            anchorLogicalId: placement.anchorLogicalId,
            relation: placement.relation === 'before' ? 'before' : 'after'
        };
    }

    #placementMovePosition(placement) {
        if (!placement || placement.endOfContainer || !placement.anchorLogicalId) {
            return { endOfContainer: true };
        }
        return {
            anchorLogicalId: placement.anchorLogicalId,
            relation: placement.relation === 'before' ? 'before' : 'after'
        };
    }

    #extractGroupId(value) {
        if (value == null) return null;
        if (typeof value === 'string') return value;
        if (typeof value === 'object') return value.logicalGroupId ?? value.logicalId ?? null;
        return null;
    }

    /**
     * O(G_live) lookup over the small runtime native-group mapping. Supports canonical `${windowId}:${groupId}`
     * keys used by this module as well as Map/object shapes accepted by live-placement callers.
     */
    #lookupGroupLinkSync(windowId, nativeGroupId) {
        const map = this.liveGroupLinks;
        if (!(map instanceof Map)) return null;
        const canonicalKey = `${windowId}:${nativeGroupId}`;
        const canonical = this.#extractGroupId(map.get(canonicalKey));
        if (canonical) return canonical;
        const arrayKey = this.#extractGroupId(map.get(JSON.stringify([windowId, nativeGroupId])));
        if (arrayKey) return arrayKey;
        for (const [key, value] of map) {
            const extracted = this.#extractGroupId(value);
            if (!extracted) continue;
            if (Array.isArray(key) && Number(key[0]) === Number(windowId) && Number(key[1]) === Number(nativeGroupId)) return extracted;
            if (key === canonicalKey) return extracted;
            if (value && typeof value === 'object'
                && Number(value.windowId) === Number(windowId)
                && Number(value.nativeGroupId) === Number(nativeGroupId)) return extracted;
        }
        const inner = map.get(windowId);
        if (inner instanceof Map) {
            const extracted = this.#extractGroupId(inner.get(nativeGroupId));
            if (extracted) return extracted;
        } else if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
            const extracted = this.#extractGroupId(inner[nativeGroupId]);
            if (extracted) return extracted;
        }
        return null;
    }

    #setGroupLink(windowId, nativeGroupId, logicalGroupId) {
        this.liveGroupLinks.set(`${windowId}:${nativeGroupId}`, logicalGroupId);
    }

    #removeGroupLink(windowId, nativeGroupId) {
        this.liveGroupLinks.delete(`${windowId}:${nativeGroupId}`);
        this.liveGroupLinks.delete(JSON.stringify([windowId, nativeGroupId]));
    }

    #findNativeGroupIdForLogical(windowId, logicalGroupId) {
        const map = this.liveGroupLinks;
        if (!(map instanceof Map)) return null;
        for (const [key, value] of map) {
            if (this.#extractGroupId(value) !== logicalGroupId) continue;
            if (typeof key === 'string') {
                if (value && typeof value === 'object' && Number(value.windowId) === Number(windowId) && Number.isInteger(value.nativeGroupId)) {
                    return value.nativeGroupId;
                }
                const match = /^(-?\d+):(-?\d+)$/.exec(key);
                if (match && Number(match[1]) === Number(windowId)) return Number(match[2]);
            }
            if (Array.isArray(key) && Number(key[0]) === Number(windowId) && Number.isInteger(Number(key[1]))) return Number(key[1]);
        }
        const inner = map.get(windowId);
        if (inner instanceof Map) {
            for (const [nativeGroupId, value] of inner) {
                if (this.#extractGroupId(value) === logicalGroupId) return Number(nativeGroupId);
            }
        } else if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
            for (const [nativeGroupId, value] of Object.entries(inner)) {
                if (this.#extractGroupId(value) === logicalGroupId) return Number(nativeGroupId);
            }
        }
        return null;
    }

    async #loadGroupLinksForWindow(windowId) {
        if (this.loadedGroupWindows.has(windowId)) return;
        if (this.groupLinksLoading.has(windowId)) {
            await this.groupLinksLoading.get(windowId);
            return;
        }
        const loading = (async () => {
            let rows = [];
            try {
                if (typeof this.repository.getNativeGroupLinks === 'function') {
                    rows = await this.repository.getNativeGroupLinks(windowId) ?? [];
                }
            } catch (error) {
                console.warn('[LiveTabSync] failed to load native group links', windowId, error);
            }
            for (const link of Array.isArray(rows) ? rows : []) {
                if (!link || link.windowId !== windowId) continue;
                const key = `${windowId}:${link.nativeGroupId}`;
                // Runtime updates made before the lazy load wins over older persisted rows.
                if (!this.liveGroupLinks.has(key) && !this.#lookupGroupLinkSync(windowId, link.nativeGroupId)) {
                    this.liveGroupLinks.set(key, link.logicalGroupId);
                }
            }
            this.loadedGroupWindows.add(windowId);
        })();
        this.groupLinksLoading.set(windowId, loading);
        try {
            await loading;
        } finally {
            if (this.groupLinksLoading.get(windowId) === loading) this.groupLinksLoading.delete(windowId);
        }
    }

    async #getNativeGroupInfo(nativeGroupId, windowId) {
        const tabGroups = this.chrome.tabGroups;
        if (!tabGroups || typeof tabGroups.get !== 'function') return null;
        try {
            const group = await tabGroups.get(nativeGroupId);
            if (!group) return null;
            if (group.windowId !== undefined && group.windowId !== windowId) return null;
            return group;
        } catch {
            return null;
        }
    }

    async #nativeGroupExists(nativeGroupId) {
        const tabGroups = this.chrome.tabGroups;
        if (!tabGroups || typeof tabGroups.get !== 'function') return true;
        try {
            const group = await tabGroups.get(nativeGroupId);
            return Boolean(group);
        } catch {
            return false;
        }
    }

    async #updateNativeGroupAppearance(nativeGroupId, logicalGroup) {
        const tabGroups = this.chrome.tabGroups;
        if (!tabGroups || typeof tabGroups.update !== 'function') return;
        try {
            await tabGroups.update(nativeGroupId, {
                title: typeof logicalGroup.name === 'string' ? logicalGroup.name : '',
                color: typeof logicalGroup.color === 'string' && logicalGroup.color.length > 0 ? logicalGroup.color : 'grey'
            });
        } catch (error) {
            console.warn('[LiveTabSync] failed to update native group appearance', nativeGroupId, error);
        }
    }

    /**
     * Reuses or creates a native Chrome tab group for a logical group container and records the nativeGroupLinks
     * mapping through the repository. Programmatic grouping feedback is suppressed by the caller's ownership hold.
     */
    async #ensureNativeTabGroupForLogicalGroup(windowId, sessionId, logicalGroup, tabId) {
        await this.#loadGroupLinksForWindow(windowId);
        const existingNativeGroupId = this.#findNativeGroupIdForLogical(windowId, logicalGroup.logicalId);
        if (existingNativeGroupId !== null) {
            if (await this.#nativeGroupExists(existingNativeGroupId)) {
                let resolvedGroupId = existingNativeGroupId;
                try {
                    const result = await this.chrome.tabs.group({ groupId: existingNativeGroupId, tabIds: [tabId] });
                    if (Number.isInteger(result)) resolvedGroupId = result;
                } catch (error) {
                    console.warn('[LiveTabSync] failed to add mounted tab to existing native group', existingNativeGroupId, error);
                    throw error;
                }
                await this.#updateNativeGroupAppearance(resolvedGroupId, logicalGroup);
                return resolvedGroupId;
            }
            // The old native group vanished; drop the stale link before creating a fresh native group.
            this.#removeGroupLink(windowId, existingNativeGroupId);
            try {
                const deleteReceipt = await this.repository.deleteNativeGroupLink(windowId, existingNativeGroupId);
                if (deleteReceipt?.materialized) await deleteReceipt.materialized;
            } catch (error) {
                console.warn('[LiveTabSync] failed to remove stale native group link', existingNativeGroupId, error);
            }
        }
        const result = await this.chrome.tabs.group({ tabIds: [tabId] });
        let nativeGroupId = Number.isInteger(result) ? result : null;
        if (nativeGroupId === null) {
            const latest = await this.chrome.tabs.get(tabId).catch(() => null);
            if (latest && Number.isInteger(latest.groupId) && latest.groupId !== -1) nativeGroupId = latest.groupId;
        }
        if (nativeGroupId === null || nativeGroupId === -1) throw new Error('chrome.tabs.group did not return a native group id');
        await this.#updateNativeGroupAppearance(nativeGroupId, logicalGroup);
        const linkReceipt = await this.repository.upsertNativeGroupLink({
            windowId,
            nativeGroupId,
            sessionId,
            logicalGroupId: logicalGroup.logicalId,
            updatedAt: this.clock()
        });
        this.#setGroupLink(windowId, nativeGroupId, logicalGroup.logicalId);
        if (linkReceipt?.materialized) await linkReceipt.materialized;
        return nativeGroupId;
    }

    async #refreshLogicalGroupMetadata(windowId, nativeGroupId, logicalGroupId, groupOverride = null) {
        const info = groupOverride ?? await this.#getNativeGroupInfo(nativeGroupId, windowId);
        if (!info) return;
        const node = await this.repository.getNode(logicalGroupId);
        if (!node || node.kind !== 'group') return;
        const name = typeof info.title === 'string' ? info.title : node.name;
        const color = typeof info.color === 'string' && info.color.length > 0 ? info.color : node.color;
        if (name === node.name && color === node.color) return;
        try {
            const receipt = await this.repository.updateGroupMeta(logicalGroupId, { name, color });
            if (receipt?.materialized) await receipt.materialized;
        } catch (error) {
            console.warn('[LiveTabSync] failed to update logical group metadata', logicalGroupId, error);
        }
    }

    /**
     * Resolves an unknown native group ID to a logical group node, creating it at the native strip position when
     * needed. Single-flight creation prevents concurrent tab events from creating duplicate logical group nodes.
     */
    async #ensureLogicalGroupForNative(windowId, nativeGroupId, sessionId, {
        refreshMeta = true,
        representativeTab = null
    } = {}) {
        if (!Number.isInteger(nativeGroupId) || nativeGroupId === -1) return null;
        if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
        const key = `${windowId}:${nativeGroupId}`;
        await this.#loadGroupLinksForWindow(windowId);
        const existing = this.#lookupGroupLinkSync(windowId, nativeGroupId);
        if (existing) {
            if (refreshMeta) await this.#refreshLogicalGroupMetadata(windowId, nativeGroupId, existing);
            return existing;
        }
        const pending = this.groupCreationInFlight.get(key);
        if (pending) return pending;

        const creation = (async () => {
            const rechecked = this.#lookupGroupLinkSync(windowId, nativeGroupId);
            if (rechecked) {
                if (refreshMeta) await this.#refreshLogicalGroupMetadata(windowId, nativeGroupId, rechecked);
                return rechecked;
            }
            const info = await this.#getNativeGroupInfo(nativeGroupId, windowId);
            const name = typeof info?.title === 'string' ? info.title : '';
            const color = typeof info?.color === 'string' && info.color.length > 0 ? info.color : 'grey';
            let placement = null;
            if (representativeTab) {
                const windowTabs = await this.#collectWindowTabsForPlacement(windowId, representativeTab);
                // A synthetic ungrouped target computes the group folder boundary position in the session root.
                const syntheticTarget = { ...representativeTab, groupId: -1 };
                placement = await this.#resolvePlacement({ nativeTab: syntheticTarget, windowTabs, sessionId });
            }
            const createArgs = this.#placementCreateArgs(placement);
            const containerId = placement?.containerId ?? sessionId;
            const receipt = await this.repository.createGroup({
                sessionId,
                containerId,
                name,
                color,
                anchorLogicalId: createArgs.anchorLogicalId,
                relation: createArgs.relation
            });
            if (receipt?.materialized) await receipt.materialized;
            const logicalGroupId = receipt.value.logicalId;
            this.#setGroupLink(windowId, nativeGroupId, logicalGroupId);
            const linkReceipt = await this.repository.upsertNativeGroupLink({
                windowId,
                nativeGroupId,
                sessionId,
                logicalGroupId,
                updatedAt: this.clock()
            });
            if (linkReceipt?.materialized) await linkReceipt.materialized;
            return logicalGroupId;
        })();
        this.groupCreationInFlight.set(key, creation);
        try {
            return await creation;
        } finally {
            if (this.groupCreationInFlight.get(key) === creation) this.groupCreationInFlight.delete(key);
        }
    }

    async #collectWindowTabsForPlacement(windowId, targetTab) {
        let rawTabs = [];
        try {
            const result = await this.chrome.tabs.query({ windowId });
            if (Array.isArray(result)) rawTabs = result;
        } catch (error) {
            console.warn('[LiveTabSync] failed to query window tabs for placement', windowId, error);
        }
        const byId = new Map();
        for (const tab of rawTabs) {
            if (!tab || tab.id === undefined || tab.id === null) continue;
            if (targetTab && tab.id === targetTab.id) continue;
            if (this.#isInternalTab(tab)) continue;
            byId.set(tab.id, tab);
        }
        if (targetTab && targetTab.id !== undefined && targetTab.id !== null) byId.set(targetTab.id, targetTab);
        return [...byId.values()].sort((left, right) => {
            const leftIndex = Number.isFinite(left.index) ? left.index : Number.MAX_SAFE_INTEGER;
            const rightIndex = Number.isFinite(right.index) ? right.index : Number.MAX_SAFE_INTEGER;
            if (leftIndex !== rightIndex) return leftIndex - rightIndex;
            return Number(left.id) - Number(right.id);
        });
    }

    #resolvePlacement({ nativeTab, windowTabs, sessionId }) {
        return resolveNativePlacement({
            nativeTab,
            windowTabs,
            sessionId,
            getNode: logicalId => this.repository.getNode(logicalId),
            getGroupNode: logicalId => this.repository.getNode(logicalId),
            liveByNativeTabId: this.repository.liveByNativeTabId,
            liveGroupLinks: this.liveGroupLinks,
            sessionRootContainerId: sessionId
        });
    }

    /**
     * Per-tab promise queue: chains after predecessor settlement with error isolation so one failed import cannot
     * block future events for the tab. The map entry is removed only when it is still the current chain, and callers
     * inside the queue never re-enter this same tab's queue.
     */
    #enqueueTabQueue(tabId, operation) {
        const previous = this.tabQueues.get(tabId);
        const run = (previous ? previous.catch(() => {}) : Promise.resolve()).then(operation);
        const tracked = run.finally(() => {
            if (this.tabQueues.get(tabId) === tracked) this.tabQueues.delete(tabId);
        });
        tracked.catch(error => console.warn('[LiveTabSync] per-tab queued operation failed', tabId, error));
        this.tabQueues.set(tabId, tracked);
        return tracked;
    }

    #enqueueWindowMoveQueue(windowId, operation) {
        const previous = this.windowMoveQueues.get(windowId);
        const run = (previous ? previous.catch(() => {}) : Promise.resolve()).then(operation);
        const tracked = run.finally(() => {
            if (this.windowMoveQueues.get(windowId) === tracked) this.windowMoveQueues.delete(windowId);
        });
        tracked.catch(error => console.warn('[LiveTabSync] per-window move operation failed', windowId, error));
        this.windowMoveQueues.set(windowId, tracked);
        return tracked;
    }

    #enqueueMetadataQueue(tabId, operation) {
        const previous = this.metadataQueues.get(tabId);
        const run = (previous ? previous.catch(() => {}) : Promise.resolve()).then(operation);
        const tracked = run.finally(() => {
            if (this.metadataQueues.get(tabId) === tracked) this.metadataQueues.delete(tabId);
        });
        tracked.catch(error => console.warn('[LiveTabSync] tab metadata update failed', tabId, error));
        this.metadataQueues.set(tabId, tracked);
        return tracked;
    }

    /**
     * Waits until every metadata write queued for a native tab has settled. Unmount calls this before its durable
     * final metadata checkpoint so no older navigation/title write can execute after the checkpoint.
     */
    async flushTabMetadata(tabId) {
        while (true) {
            const current = this.metadataQueues.get(tabId);
            if (!current) return;
            try { await current; } catch { /* The queue wrapper already logged the failed write. */ }
            if (this.metadataQueues.get(tabId) === current) return;
        }
    }

    #createMountToken(windowId, logicalId, expectedUrl) {
        let resolveCreatedTab;
        let rejectCreatedTab;
        const createdTabPromise = new Promise((resolve, reject) => {
            resolveCreatedTab = resolve;
            rejectCreatedTab = reject;
        });
        // A token whose create call fails may never be observed by tabs.onCreated; suppress unhandled rejection noise
        // while keeping the original createdTabPromise rejection state inspectable.
        createdTabPromise.catch(() => {});
        const settled = createdTabPromise.then(tab => tab, () => null);
        return {
            tokenId: `${this.clock()}:${Math.random().toString(36).slice(2)}`,
            windowId,
            logicalId,
            expectedUrl: typeof expectedUrl === 'string' ? expectedUrl : '',
            tabId: null,
            createdTab: null,
            createdTabPromise,
            settled,
            resolveCreatedTab,
            rejectCreatedTab,
            attachPromise: null,
            released: false
        };
    }

    /**
     * Waits for a specific mount token's chrome.tabs.create call to resolve its exact native tab, with a bounded
     * safety timeout cleared as soon as the token settles. Returns { tab, timedOut } so callers can distinguish a
     * create that resolved to another tab (or failed) from one that is still genuinely unresolved after the timeout.
     */
    #waitForTokenCreatedTab(token) {
        if (token.createdTab) return Promise.resolve({ tab: token.createdTab, timedOut: false });
        return new Promise(resolve => {
            let finished = false;
            const timer = setTimeout(() => {
                if (finished) return;
                finished = true;
                resolve({ tab: null, timedOut: true });
            }, this.mountTokenTimeoutMs);
            if (timer && typeof timer.unref === 'function') timer.unref();
            token.settled.then(tab => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                resolve({ tab: tab && typeof tab === 'object' ? tab : null, timedOut: false });
            });
        });
    }

    /**
     * Resolves whether a tabs.onCreated observation belongs to a pending mount. A token is a match only when its
     * known tabId equals the observed native id, or its createdTabPromise resolves to a native tab with that exact id.
     * Unrelated tabs return { token: null, unresolvedTokens: [] } and fall through to normal unmapped placement; no URL
     * or positional matching occurs. When the bounded wait expires while same-window tokens are still unresolved,
     * unresolvedTokens reports them so the caller can defer the ambiguous tab instead of importing it immediately.
     */
    async #resolveMountTokenForCreatedTab(tab) {
        if (!tab || tab.id === undefined || tab.id === null) return { token: null, unresolvedTokens: [] };
        const candidates = this.pendingMountTokens.filter(token => !token.released && token.windowId === tab.windowId);
        if (candidates.length === 0) return { token: null, unresolvedTokens: [] };
        for (const token of candidates) {
            if (token.tabId !== null && token.tabId === tab.id) return { token, unresolvedTokens: [] };
        }
        const unresolved = candidates.filter(token => token.tabId === null);
        if (unresolved.length === 0) return { token: null, unresolvedTokens: [] };
        const resolved = await Promise.all(unresolved.map(async token => ({
            token,
            outcome: await this.#waitForTokenCreatedTab(token)
        })));
        for (const entry of resolved) {
            if (entry.outcome.tab && entry.outcome.tab.id === tab.id) return { token: entry.token, unresolvedTokens: [] };
        }
        // A concurrent create resolution may have populated tabId while the waits above were pending.
        for (const token of unresolved) {
            if (token.tabId !== null && token.tabId === tab.id) return { token, unresolvedTokens: [] };
        }
        // Only tokens whose bounded wait timed out while still unresolved (not resolved to another tab id, not
        // released by a failed/finished mount) are ambiguous with respect to the observed native tab.
        const unresolvedTokens = resolved
            .filter(entry => entry.outcome.timedOut && !entry.token.released && entry.token.tabId === null)
            .map(entry => entry.token);
        return { token: null, unresolvedTokens };
    }

    #releasePendingMountToken(token) {
        if (!token) return;
        const index = this.pendingMountTokens.indexOf(token);
        if (index === -1) {
            // Only the mount invocation that registered a token releases it; never remove another mount's token.
            if (token.released) return;
            token.released = true;
            return;
        }
        token.released = true;
        this.pendingMountTokens.splice(index, 1);
    }

    /**
     * Reads a native tab by id and, when tabs.get throws or returns nothing, confirms absence with one
     * chrome.tabs.query({}) fallback so a transient tabs.get rejection is never mistaken for confirmed closure.
     * Returns { exists: true, tab }, { exists: false } when confirmed gone, or { exists: null, error } when liveness
     * cannot be established.
     */
    async #locateNativeTab(tabId) {
        let lastError = null;
        let getReturnedAbsent = false;
        try {
            const tab = await this.chrome.tabs.get(tabId);
            if (tab && typeof tab === 'object') return { exists: true, tab };
            getReturnedAbsent = true;
        } catch (error) {
            lastError = error;
        }
        if (this.chrome?.tabs && typeof this.chrome.tabs.query === 'function') {
            try {
                const allTabs = await this.chrome.tabs.query({});
                if (Array.isArray(allTabs)) {
                    const found = allTabs.find(tab => tab && tab.id === tabId);
                    if (found) return { exists: true, tab: found };
                    return { exists: false };
                }
            } catch (error) {
                // Query failed too: fall through to the uncertainty rules below.
                if (!getReturnedAbsent) return { exists: null, error: lastError ?? error };
            }
        }
        if (getReturnedAbsent) return { exists: false };
        return { exists: null, error: lastError };
    }

    /**
     * Single guarded entry point for every liveLinks attach/refresh write. Concurrent unmountLogicalIds closes
     * native tabs and detaches their links while event handlers may still hold pre-await tab snapshots, so an
     * unguarded attachLive could resurrect a link for a closed native tab. This helper therefore:
     *   1. rejects a closing native tab or an actively unmounting logical id before any native write,
     *   2. never steals a live link currently owned by another logical record,
     *   3. re-reads the native tab after the closing check and writes ONLY the fresh returned snapshot,
     *   4. re-checks closing/stop state immediately before attachLive,
     *   5. after attachLive resolves, reconciles a racing unmount exclusively on confirmed native absence: an open
     *      native tab (unmount still in flight or failed) keeps its link instead of suffering a false detach.
     * allowMoveRefresh lets move/group/unbound-window refresh callers fall back to the supplied snapshot when both
     * tabs.get and the tabs.query liveness fallback are transiently uncertain (exists === null). Initial attaches pass
     * false so an unconfirmed native tab is never linked from a stale snapshot. Returns a status object instead of
     * throwing for expected skip/conflict states; attachLive failures are reported as { ok: false, reason: 'error' }.
     */
    async #guardedAttachLive(nativeTabOrId, logicalId, { allowMoveRefresh = true } = {}) {
        const providedTab = nativeTabOrId && typeof nativeTabOrId === 'object' ? nativeTabOrId : null;
        const nativeTabId = providedTab ? providedTab.id : nativeTabOrId;
        if (nativeTabId === undefined || nativeTabId === null) {
            return { ok: false, reason: 'invalid', nativeTabId: nativeTabId ?? null, logicalId };
        }
        const stopGeneration = this.stopGeneration;
        // Closing suppression covers both the native close set and active unmountLogicalIds calls for this logical id.
        const isSuppressed = () => this.#isMappingClosing(nativeTabId, [logicalId]);
        if (isSuppressed()) return { ok: false, reason: 'closing', nativeTabId, logicalId };
        const mappedBefore = this.repository.liveByNativeTabId.get(nativeTabId);
        if (mappedBefore !== undefined && mappedBefore !== logicalId) {
            return { ok: false, reason: 'mapped-other', nativeTabId, logicalId, mappedLogicalId: mappedBefore };
        }
        const located = await this.#locateNativeTab(nativeTabId);
        if (located.exists === false) {
            // Confirmed absent native tab: never write a link, even when a caller still holds a stale snapshot.
            return { ok: false, reason: 'absent', nativeTabId, logicalId };
        }
        let freshTab = null;
        if (located.exists === true && located.tab) {
            // Fresh native facts win over the caller's snapshot possibly captured before an awaited repository read.
            freshTab = located.tab;
        } else if (allowMoveRefresh && providedTab) {
            // Both tabs.get and tabs.query were uncertain/unavailable (transient API failure): move/group refresh may
            // fall back to the supplied live snapshot, still protected by the closing and stop-generation re-checks.
            freshTab = providedTab;
        } else {
            return { ok: false, reason: 'uncertain', nativeTabId, logicalId };
        }
        // Re-check lifecycle and closing state after the liveness await, immediately before the repository write.
        if (this.stopGeneration !== stopGeneration) return { ok: false, reason: 'closing', nativeTabId, logicalId, stopped: true };
        if (isSuppressed()) return { ok: false, reason: 'closing', nativeTabId, logicalId };
        const mappedNow = this.repository.liveByNativeTabId.get(nativeTabId);
        if (mappedNow !== undefined && mappedNow !== logicalId) {
            return { ok: false, reason: 'mapped-other', nativeTabId, logicalId, mappedLogicalId: mappedNow };
        }
        try {
            const attachReceipt = await this.repository.attachLive(this.#nativeSnapshot(freshTab), logicalId);
            // #awaitReceiptDurable waits for durable when exposed, otherwise materialized, matching both legacy and
            // strict journal receipt shapes.
            await this.#awaitReceiptDurable(attachReceipt);
        } catch (error) {
            return { ok: false, reason: 'error', nativeTabId, logicalId, error };
        }
        // Post-write verification always confirms actual native liveness: an unmountLogicalIds call can complete
        // entirely during the attachLive await and clear its tracking sets, so isSuppressed() alone would miss the
        // completed-unmount race. On confirmed native absence remove only the link of this exact logicalId.
        const stopChanged = this.stopGeneration !== stopGeneration;
        const closingNow = isSuppressed();
        const postLocated = await this.#locateNativeTab(nativeTabId);
        if (postLocated.exists === false) {
            await this.#guardedDetachLive(nativeTabId, { expectedLogicalId: logicalId, requireNativeAbsent: false });
            return { ok: false, reason: 'closing', nativeTabId, logicalId, tab: freshTab };
        }
        if (closingNow || stopChanged) {
            // A still-open native tab (unmount pending or failed) keeps its fresh link; never detach on isClosing()
            // alone. Report a closing skip so callers do not claim the attach completed.
            return { ok: false, reason: 'closing', nativeTabId, logicalId, tab: freshTab, retained: true };
        }
        const mappedAfter = this.repository.liveByNativeTabId.get(nativeTabId);
        if (mappedAfter !== logicalId) {
            return { ok: false, reason: mappedAfter ? 'mapped-other' : 'not-mapped', nativeTabId, logicalId, mappedLogicalId: mappedAfter ?? null };
        }
        return { ok: true, nativeTabId, logicalId, tab: freshTab };
    }

    /**
     * Single guarded entry point for every liveLinks detach operation. When requireNativeAbsent is true (default)
     * the native tab must be confirmed gone through #locateNativeTab before detachLive runs, so a transient or
     * failed unmount can never strip the link of a still-open native tab. When expectedLogicalId is supplied, the
     * current liveByNativeTabId owner must match it both before and after the liveness await; detachLive repeats the
     * ownership check atomically under the repository mutation lock and the replaceLiveLinks fallback is avoided
     * for rows owned by another logical record. Returns { ok, detached, ... } without throwing for expected skips.
     */
    async #guardedDetachLive(nativeTabId, { expectedLogicalId = null, requireNativeAbsent = true } = {}) {
        if (nativeTabId === undefined || nativeTabId === null) {
            return { ok: false, reason: 'invalid', nativeTabId: nativeTabId ?? null, logicalId: expectedLogicalId };
        }
        const currentMapped = this.repository.liveByNativeTabId.get(nativeTabId);
        if (currentMapped === undefined) {
            // No live link exists for this native tab any more: nothing to detach.
            return { ok: true, detached: false, reason: 'no-link', nativeTabId, logicalId: expectedLogicalId };
        }
        if (expectedLogicalId !== null && currentMapped !== expectedLogicalId) {
            return { ok: false, reason: 'not-owner', nativeTabId, logicalId: expectedLogicalId, mappedLogicalId: currentMapped };
        }
        if (requireNativeAbsent) {
            const located = await this.#locateNativeTab(nativeTabId);
            if (located.exists !== false) {
                // Open or uncertain native tab: keep the live link attached.
                return { ok: false, reason: located.exists === true ? 'native-open' : 'uncertain', nativeTabId, logicalId: expectedLogicalId };
            }
        }
        // Enforce exact ownership immediately before every detach, regardless of requireNativeAbsent: an optional
        // absence await may have allowed another logical record to attach to this same native id, and an onRemoved
        // caller passes requireNativeAbsent:false (Chrome's removal event is authoritative), so the ownership check
        // must never be conditional on the liveness branch. detachLive repeats the check atomically under the
        // repository mutation lock for real repositories.
        const mappedBeforeDetach = this.repository.liveByNativeTabId.get(nativeTabId);
        if (mappedBeforeDetach === undefined) {
            return { ok: true, detached: false, reason: 'no-link', nativeTabId, logicalId: expectedLogicalId };
        }
        if (expectedLogicalId !== null && mappedBeforeDetach !== expectedLogicalId) {
            return { ok: false, reason: 'not-owner', nativeTabId, logicalId: expectedLogicalId, mappedLogicalId: mappedBeforeDetach };
        }
        try {
            const detachReceipt = expectedLogicalId !== null
                ? await this.repository.detachLive(nativeTabId, { expectedLogicalId })
                : await this.repository.detachLive(nativeTabId);
            if (detachReceipt?.materialized) await detachReceipt.materialized;
            return { ok: true, detached: true, nativeTabId, logicalId: expectedLogicalId };
        } catch (error) {
            return { ok: false, reason: 'error', nativeTabId, logicalId: expectedLogicalId, error };
        }
    }

    /**
     * Single-flight attachment shared by focusOrMountLogicalTab and tabs.onCreated. The first caller creates and
     * stores token.attachPromise synchronously; the other awaits the same promise, guaranteeing one logical live
     * attachment and one native group assignment for a mounted logical tab.
     */
    #attachMountedTab(token, nativeTab) {
        if (token.attachPromise) return token.attachPromise;
        if (!nativeTab || nativeTab.id === undefined || nativeTab.id === null) {
            return Promise.reject(new Error('Cannot attach a mount token without a native tab id'));
        }
        if (token.tabId !== null && token.tabId !== nativeTab.id) {
            return Promise.reject(new Error(`Mount token ${token.tokenId} belongs to native tab ${token.tabId}, not ${nativeTab.id}`));
        }
        token.tabId = nativeTab.id;
        const attachment = (async () => {
            const tabId = nativeTab.id;
            this.ownership.add(tabId);
            try {
                const alreadyMapped = this.repository.liveByNativeTabId.get(tabId);
                if (alreadyMapped === token.logicalId) return { action: 'attached', tabId, logicalId: token.logicalId };
                if (alreadyMapped && alreadyMapped !== token.logicalId) return { action: 'mapped-other', tabId, logicalId: alreadyMapped };
                const node = await this.repository.getNode(token.logicalId);
                if (!node || node.kind !== 'tab') throw new Error(`Logical tab not found for mount: ${token.logicalId}`);
                let current = nativeTab;
                try {
                    const latest = await this.chrome.tabs.get(tabId);
                    if (!latest) throw new Error('missing tab');
                    current = { ...nativeTab, ...latest };
                } catch {
                    throw new Error(`Native tab ${tabId} disappeared before attachment`);
                }
                let nativeGroupId = Number.isInteger(current.groupId) ? current.groupId : -1;
                if (node.containerId && node.containerId !== node.sessionId) {
                    const container = await this.repository.getNode(node.containerId);
                    if (container && container.kind === 'group') {
                        const groupedNativeId = await this.#ensureNativeTabGroupForLogicalGroup(token.windowId, node.sessionId, container, tabId);
                        const refreshed = await this.chrome.tabs.get(tabId).catch(() => null);
                        if (refreshed) current = { ...current, ...refreshed };
                        nativeGroupId = Number.isInteger(current.groupId) && current.groupId !== -1 ? current.groupId : groupedNativeId;
                    }
                }
                // Guarded attach re-reads the native tab and refuses a closing/unmounting target instead of writing
                // a stale snapshot; initial mount attaches never fall back on uncertain liveness.
                const attachResult = await this.#guardedAttachLive({
                    ...current,
                    windowId: current.windowId ?? token.windowId,
                    groupId: nativeGroupId
                }, token.logicalId, { allowMoveRefresh: false });
                if (!attachResult.ok) {
                    if (attachResult.reason === 'error') {
                        console.warn('[LiveTabSync] failed to attach mounted native tab', tabId, token.logicalId, attachResult.error);
                    }
                    return { action: 'skipped', reason: attachResult.reason, tabId, logicalId: token.logicalId };
                }
                return { action: 'attached', tabId, logicalId: token.logicalId };
            } finally {
                this.ownership.delete(tabId);
            }
        })();
        token.attachPromise = attachment;
        return attachment;
    }

    /**
     * Focuses an existing live native tab when possible; otherwise mounts the saved logical tab in a new native tab.
     * Concurrent calls for the same (windowId, logicalId) share one in-flight promise so double clicks create at most
     * one native tab.
     * options.mountInWindow (boolean, default false) scopes focus reuse to live attachments already present in the
     * target windowId. Workspace restore uses it while old windows still hold live attachments for the same logical tab:
     * links whose native tab exists in another window are ignored untouched (never focused or detached; that old window
     * closes afterwards and its onRemoved event detaches the link), while confirmed-absent stale links are still cleaned
     * and a fresh native tab is mounted in the target window for the same logical record. The logical repository supports
     * multiple native live links per logicalId, so the temporary coexistence of the old-window and target-window links is valid.
     */
    async focusOrMountLogicalTab(windowId, logicalId, options = {}) {
        if (typeof logicalId !== 'string' || logicalId.length === 0) throw new TypeError('logicalId must be a non-empty string');
        const key = `${windowId}:${logicalId}`;
        const existing = this.inFlightMounts.get(key);
        if (existing) return existing;
        const operation = this.#focusOrMountLogicalTabInternal(windowId, logicalId, options);
        this.inFlightMounts.set(key, operation);
        try {
            return await operation;
        } finally {
            if (this.inFlightMounts.get(key) === operation) this.inFlightMounts.delete(key);
        }
    }

    async #focusOrMountLogicalTabInternal(windowId, logicalId, options = {}) {
        const mountInWindow = options.mountInWindow === true;
        const links = await this.repository.getLiveLinksForLogical(logicalId);
        const orderedLinks = [...(links || [])].sort((left, right) => {
            const leftSameWindow = left.windowId === windowId ? 0 : 1;
            const rightSameWindow = right.windowId === windowId ? 0 : 1;
            return leftSameWindow - rightSameWindow || left.nativeTabId - right.nativeTabId;
        });
        for (const link of orderedLinks) {
            const located = await this.#locateNativeTab(link.nativeTabId);
            if (located.exists === true && located.tab) {
                const nativeTab = located.tab;
                const targetWindowId = nativeTab.windowId ?? link.windowId ?? windowId;
                if (mountInWindow && targetWindowId !== windowId) {
                    // This live attachment belongs to another window (typically an old window that workspace restore
                    // will close after every replacement is mounted). Leave both the tab and its live link untouched so
                    // no focus is stolen and no old-window attachment is detached early; the caller's tabs.onRemoved
                    // (or closed-window cleanup) detaches it later. Continue to stale-link cleanup and mounting below.
                    continue;
                }
                try {
                    await this.chrome.tabs.update(link.nativeTabId, { active: true });
                    if (this.chrome.windows && typeof this.chrome.windows.update === 'function') {
                        try { await this.chrome.windows.update(targetWindowId, { focused: true }); } catch { /* Focusing the window is best effort. */ }
                    }
                    // tabs.onActivated can fire before the async activation handler sees a stable binding or can be
                    // suppressed for a background window; persist the requested activation explicitly so the sidebar
                    // highlight and MRU visit reflect focusOrMountLogicalTab deterministically.
                    await this.#recordActiveLogical(targetWindowId, logicalId);
                    return { action: 'focused', tabId: link.nativeTabId, logicalId, windowId: targetWindowId };
                } catch (error) {
                    // The native tab exists (tabs.get succeeded); only activation failed. Keep the live link intact and
                    // never fall through to mounting a duplicate native tab for the same logical record.
                    console.warn('[LiveTabSync] failed to focus existing live tab', link.nativeTabId, error);
                    return {
                        action: 'focus-failed',
                        tabId: link.nativeTabId,
                        logicalId,
                        error: error instanceof Error ? error.message : String(error)
                    };
                }
            }
            if (located.exists === null) {
                if (mountInWindow && link.windowId !== windowId) {
                    // Liveness of an attachment recorded in another window is uncertain and irrelevant to the target
                    // window scope. Leave it untouched so a transient failure on an old window cannot block mounting in
                    // the replacement window; the target-window attachment below is still guarded by its own liveness checks.
                    continue;
                }
                // Liveness is uncertain because both tabs.get and the query fallback failed; preserve the live link
                // rather than treating a transient rejection as closure and mounting a duplicate.
                const message = located.error instanceof Error ? located.error.message : 'unable to confirm native tab liveness';
                console.warn('[LiveTabSync] unable to confirm live tab state before focus/mount', link.nativeTabId, located.error);
                return { action: 'focus-failed', tabId: link.nativeTabId, logicalId, error: message };
            }
            // Confirmed absent native tab: clean up the stale live link so a later mount is not blocked. The guarded
            // detach repeats the absence and ownership checks before detachLive.
            const detachResult = await this.#guardedDetachLive(link.nativeTabId, { expectedLogicalId: logicalId });
            if (!detachResult.ok && detachResult.reason === 'error') {
                console.warn('[LiveTabSync] failed to clean stale live link before mount', link.nativeTabId, detachResult.error);
            }
        }

        const node = await this.repository.getNode(logicalId);
        if (!node) return { action: 'skipped', reason: 'not-found', logicalId };
        if (node.kind !== 'tab') return { action: 'skipped', reason: 'not-a-tab', logicalId };
        const sessionId = await this.#getWindowSession(windowId);
        if (!sessionId) return { action: 'skipped', reason: 'no-session', logicalId, windowId };
        if (node.sessionId !== sessionId) {
            // Session binding/switching is an explicit session-service decision; never mount across sessions implicitly.
            if (options.allowSessionSwitch && this.sessionService && typeof this.sessionService.bindWindowToSession === 'function') {
                await this.sessionService.bindWindowToSession(windowId, node.sessionId);
            } else {
                return { action: 'skipped', reason: 'session-mismatch', logicalId, windowId, sessionId, nodeSessionId: node.sessionId };
            }
        }

        const token = this.#createMountToken(windowId, logicalId, node.url ?? '');
        this.pendingMountTokens.push(token);
        try {
            let createdTab;
            try {
                createdTab = await this.chrome.tabs.create({ windowId, url: node.url, active: true });
            } catch (error) {
                // Native creation failure leaves the logical node unchanged; the token is released in finally.
                token.rejectCreatedTab(error);
                console.warn('[LiveTabSync] failed to create native tab for mount', logicalId, error);
                throw error;
            }
            if (!createdTab || createdTab.id === undefined || createdTab.id === null) {
                const error = new Error('chrome.tabs.create did not return a native tab with an id');
                token.rejectCreatedTab(error);
                throw error;
            }
            // Publish the exact native tab identity before awaiting attachment so tabs.onCreated can disambiguate
            // this mount from unrelated tabs created in the same window while create was in flight.
            token.tabId = createdTab.id;
            token.createdTab = createdTab;
            token.resolveCreatedTab(createdTab);
            const attachment = await this.#attachMountedTab(token, createdTab);
            // Never report mounted for logicalId unless the shared attachment actually mapped this native tab to it.
            // Another owner may have attached the created native tab first (mapped-other); report an honest conflict
            // with the observed mapping instead of a false mounted result.
            const actualMappedLogicalId = this.repository.liveByNativeTabId.get(createdTab.id) ?? null;
            if (attachment?.action === 'mapped-other' || (actualMappedLogicalId !== null && actualMappedLogicalId !== logicalId)) {
                return {
                    action: 'conflict',
                    reason: 'already-mapped-other',
                    tabId: createdTab.id,
                    logicalId,
                    mappedLogicalId: actualMappedLogicalId ?? attachment?.logicalId ?? null,
                    windowId: createdTab.windowId ?? windowId
                };
            }
            if (actualMappedLogicalId !== logicalId) {
                return {
                    action: 'skipped',
                    reason: 'mount-not-attached',
                    tabId: createdTab.id,
                    logicalId,
                    mappedLogicalId: actualMappedLogicalId,
                    windowId: createdTab.windowId ?? windowId
                };
            }
            // The active:true creation event can race ahead of the live-link attachment above, causing
            // tabs.onActivated to miss the mapping; record the mounted tab as active after the mapping exists.
            await this.#recordActiveLogical(createdTab.windowId ?? windowId, logicalId);
            return { action: 'mounted', tabId: createdTab.id, logicalId, windowId: createdTab.windowId ?? windowId };
        } finally {
            this.#releasePendingMountToken(token);
        }
    }

    /**
     * Imports one unmapped native tab as a new logical tab (or attaches it to a pending mount token), preserving the
     * repository's two-step create/attach contract: node creation materializes first, then the live link materializes.
     * This uses two small journal entries and zero bookmark API calls.
     */
    async #createLogicalTabForNative(tab, sessionId, { guard = null } = {}) {
        this.#rememberNativeSnapshot(tab);
        const windowId = tab.windowId;
        if (guard && !guard()) return null;
        if (Number.isInteger(tab.groupId) && tab.groupId !== -1) {
            await this.#ensureLogicalGroupForNative(windowId, tab.groupId, sessionId, {
                refreshMeta: true,
                representativeTab: tab
            });
            if (guard && !guard()) return null;
        }
        const windowTabs = await this.#collectWindowTabsForPlacement(windowId, tab);
        if (guard && !guard()) return null;
        // The placement query may have been computed before an external close whose tabs.onRemoved is not observed yet,
        // so a guarded deferred import confirms native liveness again after the query await.
        if (guard) {
            const locatedAfterQuery = await this.#locateNativeTab(tab.id);
            if (!guard()) return null;
            if (locatedAfterQuery.exists !== true || !locatedAfterQuery.tab) return null;
        }
        const placement = await this.#resolvePlacement({ nativeTab: tab, windowTabs, sessionId });
        if (guard && !guard()) return null;
        const createArgs = this.#placementCreateArgs(placement);
        const url = getTabUrl(tab) || '';
        const title = typeof tab.title === 'string' && tab.title.length > 0 ? tab.title : (url || 'New Tab');
        if (guard) {
            // Reconfirm native liveness immediately before the durable logical-record write so a close that has not
            // delivered tabs.onRemoved yet cannot create a post-close node.
            const locatedBeforeCreate = await this.#locateNativeTab(tab.id);
            if (!guard()) return null;
            if (locatedBeforeCreate.exists !== true || !locatedBeforeCreate.tab) return null;
        }
        const createReceipt = await this.repository.createTab({
            sessionId,
            containerId: placement.containerId,
            url,
            title,
            anchorLogicalId: createArgs.anchorLogicalId,
            relation: createArgs.relation
        });
        if (createReceipt?.materialized) await createReceipt.materialized;
        const logicalId = createReceipt.value.logicalId;
        if (guard && !guard()) {
            // The native tab closed or the sync stopped while record creation was in flight: delete the just-created
            // logical node so no post-close leftover record remains.
            await this.#cleanupCreatedLogicalTab(logicalId, tab.id);
            return null;
        }
        const locatedLatest = await this.#locateNativeTab(tab.id);
        if (guard && !guard()) {
            await this.#cleanupCreatedLogicalTab(logicalId, tab.id);
            return null;
        }
        const latest = locatedLatest.exists === true ? locatedLatest.tab : null;
        if (!latest) {
            if (guard) {
                // Guarded deferred import: the native tab disappeared mid-import, so remove the newly created node
                // instead of keeping an import artifact for a closed tab.
                await this.#cleanupCreatedLogicalTab(logicalId, tab.id);
                return null;
            }
            // The native tab disappeared mid-import; keep the just-created saved logical node unmounted instead of writing a stale live link.
            return logicalId;
        }
        if (guard && !guard()) {
            await this.#cleanupCreatedLogicalTab(logicalId, tab.id);
            return null;
        }
        this.#rememberNativeSnapshot(latest);
        // Second small journal write set attaches the native live link; still zero bookmark calls. Initial imports
        // use allowMoveRefresh:false so a tab that vanished mid-import never receives a stale-snapshot link.
        const attachResult = await this.#guardedAttachLive(latest, logicalId, { allowMoveRefresh: false });
        if (attachResult.reason === 'error' && attachResult.error) throw attachResult.error;
        if (!attachResult.ok) {
            if (guard && !guard()) {
                // Stop/close arrived while the guarded attach was awaiting: deleteNodes also removes liveLinks for this node.
                await this.#cleanupCreatedLogicalTab(logicalId, tab.id);
                return null;
            }
            // The native tab disappeared or started closing before the guarded write; keep the just-created saved
            // logical node unmounted instead of writing a stale live link.
            return logicalId;
        }
        if (guard && !guard()) {
            // Stop/close arrived while attachLive was awaiting: deleteNodes also removes liveLinks for this node.
            await this.#cleanupCreatedLogicalTab(logicalId, tab.id);
            return null;
        }
        // When a newly observed native tab is the active tab (initial extension startup, external creation, or a
        // guarded import), tabs.onActivated may have arrived before this mapping existed; record it once attached.
        if (latest.active === true) await this.#recordActiveLogical(latest.windowId ?? windowId, logicalId);
        return logicalId;
    }

    /**
     * Removes a logical node created by a guarded deferred import whose native tab closed or whose sync stopped
     * during an await. deleteNodes also removes the node's liveLinks rows and is safe for unexported nodes.
     */
    async #cleanupCreatedLogicalTab(logicalId, tabId) {
        if (!logicalId) return;
        try {
            const deleteReceipt = await this.repository.deleteNodes([logicalId]);
            await this.#awaitReceiptDurable(deleteReceipt);
            if (deleteReceipt?.materialized) await deleteReceipt.materialized;
        } catch (error) {
            console.warn('[LiveTabSync] failed to clean up logical tab created for closed or stopped native tab', tabId, logicalId, error);
        }
    }

    async #importCreatedTab(initialTab) {
        const tabId = initialTab.id;
        const located = await this.#locateNativeTab(tabId);
        if (!located.tab) return;
        const current = located.tab;
        this.#rememberNativeSnapshot(current);
        if (this.#isInternalTab(current)) return;
        if (this.repository.liveByNativeTabId.get(tabId)) return;

        const mountMatch = await this.#resolveMountTokenForCreatedTab(current);
        if (mountMatch.token) {
            try {
                await this.#attachMountedTab(mountMatch.token, current);
            } catch (error) {
                console.warn('[LiveTabSync] pending mount attachment failed in onCreated', tabId, error);
            }
            return;
        }
        if (mountMatch.unresolvedTokens.length > 0) {
            // Same-window mount creates were still unresolved after the bounded wait: this native tab may be one of
            // their results. Return from the per-tab queue promptly and reconcile in the background instead of
            // importing an ambiguous tab under a fresh logical record that would race the mount attachment.
            this.#deferCreatedTabForUnresolvedMount(current, mountMatch.unresolvedTokens);
            return;
        }

        const sessionId = await this.#getWindowSession(current.windowId);
        if (!sessionId) return;
        // Re-read native facts after the session lookup and token wait because the tab may have closed or moved.
        const locatedLatest = await this.#locateNativeTab(tabId);
        if (!locatedLatest.tab) return;
        const latest = locatedLatest.tab;
        this.#rememberNativeSnapshot(latest);
        if (this.#isInternalTab(latest)) return;
        if (this.repository.liveByNativeTabId.get(tabId)) return;
        const lateMountMatch = await this.#resolveMountTokenForCreatedTab(latest);
        if (lateMountMatch.token) {
            try { await this.#attachMountedTab(lateMountMatch.token, latest); } catch (error) {
                console.warn('[LiveTabSync] late pending mount attachment failed in onCreated', tabId, error);
            }
            return;
        }
        if (lateMountMatch.unresolvedTokens.length > 0) {
            this.#deferCreatedTabForUnresolvedMount(latest, lateMountMatch.unresolvedTokens);
            return;
        }
        await this.#createLogicalTabForNative(latest, sessionId);
    }

    /**
     * Starts the background reconciliation continuation for a tabs.onCreated observation that could not be classified
     * as mount-owned or user-owned within mountTokenTimeoutMs. The continuation is intentionally not awaited by the
     * per-tab queue: it waits for the unresolved mount tokens' createdTabPromise (bounded by deferredMountHardCapMs),
     * then either does nothing because a mount owns the tab, or enqueues the normal user-tab import on tabQueues.
     */
    #deferCreatedTabForUnresolvedMount(tab, unresolvedTokens) {
        const tabId = tab.id;
        if (tabId === undefined || tabId === null) return;
        if (this.deferredMountCandidateTabs.has(tabId)) return;
        // Capture the current stop epoch so a later stop() (which advances stopGeneration) invalidates this entry
        // even if a continuation is already past the handled/map checks and suspended on an awaited Chrome call.
        const entry = { timer: null, handled: false, cancelWait: null, generation: this.stopGeneration };
        this.deferredMountCandidateTabs.set(tabId, entry);
        const hardCap = new Promise(resolve => {
            // Waking this promise early on tab removal or stop lets the continuation observe entry.handled and exit.
            entry.cancelWait = resolve;
            entry.timer = setTimeout(() => {
                if (entry.handled) return;
                resolve('hard-cap');
            }, deferredMountHardCapMs);
            if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
        });
        const waitForTokenResolution = token => {
            if (token.createdTab) return Promise.resolve(token.createdTab);
            return token.createdTabPromise.then(
                value => (value && typeof value === 'object' ? value : null),
                () => null
            );
        };
        const cleanup = () => {
            if (entry.timer !== null) {
                try { clearTimeout(entry.timer); } catch { /* ignore */ }
                entry.timer = null;
            }
            if (this.deferredMountCandidateTabs.get(tabId) === entry) this.deferredMountCandidateTabs.delete(tabId);
        };
        // One shared liveness predicate for the continuation, the deferred import and the guarded record creation:
        // the entry must still be the live candidate, not cancelled, from the current stop epoch, and the native tab
        // must not be in the closing-suppression set.
        const isCandidateActive = () => !entry.handled
            && entry.generation === this.stopGeneration
            && this.deferredMountCandidateTabs.get(tabId) === entry;
        const isNativeCandidateActive = () => isCandidateActive() && !this.closingTabIds.has(tabId);
        const continuation = (async () => {
            try {
                await Promise.race([
                    Promise.all(unresolvedTokens.map(waitForTokenResolution)),
                    hardCap
                ]);
                // The tab was closed or the sync stopped while waiting: never import a removed tab.
                if (!isCandidateActive()) return;
                // A resolved token belonging to this exact native tab proves the mount path owns it; the mount method
                // or its shared attachment helper attaches it to token.logicalId, so user-tab import must do nothing.
                if (unresolvedTokens.some(token => token.tabId === tabId || token.createdTab?.id === tabId)) return;
                if (this.repository.liveByNativeTabId.get(tabId)) return;
                await this.#enqueueTabQueue(tabId, () => {
                    if (!isNativeCandidateActive()) return undefined;
                    return this.#importDeferredCreatedTab(tabId, entry, isNativeCandidateActive);
                });
            } catch (error) {
                console.warn('[LiveTabSync] deferred mount candidate reconciliation failed', tabId, error);
            } finally {
                cleanup();
            }
        })();
        entry.continuation = continuation;
    }

    /**
     * Runs the normal unmapped user-tab import for a deferred mount candidate once mount tokens resolved elsewhere
     * or the hard cap elapsed. Executes inside the same per-tab queue as sync/events and re-validates mapping,
     * ownership, token ownership and native liveness before creating any logical record.
     */
    async #importDeferredCreatedTab(tabId, entry, guard = null) {
        const isActive = typeof guard === 'function'
            ? guard
            : () => Boolean(entry) && !entry.handled && entry.generation === this.stopGeneration && !this.closingTabIds.has(tabId);
        if (!isActive()) return;
        if (this.repository.liveByNativeTabId.get(tabId)) return;
        if (this.ownership.has(tabId)) return;
        if (this.pendingMountTokens.some(token => !token.released && (token.tabId === tabId || token.createdTab?.id === tabId))) return;
        const located = await this.#locateNativeTab(tabId);
        // Re-check lifecycle state after every await so stop() or tabs.onRemoved during chrome.tabs.get aborts the import.
        if (!isActive()) return;
        if (located.exists !== true || !located.tab) return;
        const current = located.tab;
        if (current.id !== tabId) return;
        this.#rememberNativeSnapshot(current);
        if (this.#isInternalTab(current)) return;
        if (this.repository.liveByNativeTabId.get(tabId)) return;
        if (this.ownership.has(tabId)) return;
        if (this.pendingMountTokens.some(token => !token.released && (token.tabId === tabId || token.createdTab?.id === tabId))) return;
        const sessionId = await this.#getWindowSession(current.windowId);
        if (!isActive()) return;
        if (!sessionId) return;
        // Re-read native facts after the session lookup because the tab may have closed, moved, or been mounted meanwhile.
        const locatedLatest = await this.#locateNativeTab(tabId);
        if (!isActive()) return;
        if (locatedLatest.exists !== true || !locatedLatest.tab) return;
        const latest = locatedLatest.tab;
        if (latest.id !== tabId) return;
        this.#rememberNativeSnapshot(latest);
        if (this.#isInternalTab(latest)) return;
        if (this.repository.liveByNativeTabId.get(tabId)) return;
        if (this.ownership.has(tabId)) return;
        if (this.pendingMountTokens.some(token => !token.released && (token.tabId === tabId || token.createdTab?.id === tabId))) return;
        if (!isActive()) return;
        // Pass the lifecycle guard through record creation so every await (placement query, create, attach, liveness
        // reads) re-validates stop/close state and a late completion cleans up any created node.
        await this.#createLogicalTabForNative(latest, sessionId, { guard: isActive });
    }

    #handleTabCreated(tab) {
        if (!tab || tab.id === undefined || tab.id === null) return;
        if (tab.windowId === undefined || tab.windowId === null) return;
        if (this.#isInternalTab(tab)) return;
        this.#rememberNativeSnapshot(tab);
        // Synchronously enter the per-tab queue before any await so a concurrent syncWindowToSession cannot create a second logical node for this native id.
        this.#enqueueTabQueue(tab.id, () => this.#importCreatedTab(tab));
    }

    #handleTabUpdated(tabId, changeInfo, tab) {
        if (tabId === undefined || tabId === null) return;
        if (this.protectedTabIds.has(tabId)) return;
        if (tab && this.#isInternalTab(tab)) return;
        // Remember latest native URL/title synchronously at receipt so a later unexpected close can checkpoint it even
        // when this update carried no url/title changeInfo (for example favicon/status or group-only updates).
        const snapshotSource = tab && typeof tab === 'object' ? { ...tab, id: tabId } : { id: tabId };
        this.#rememberNativeSnapshot(snapshotSource, { url: changeInfo.url, title: changeInfo.title });
        // Ownership must be sampled synchronously at event receipt, before any await or queued callback runs.
        const closingAtReceipt = this.closingTabIds.has(tabId);
        const ownedForGroupAtReceipt = changeInfo.groupId !== undefined ? this.ownership.has(tabId) : false;

        if (changeInfo.groupId !== undefined && changeInfo.groupId !== -1) {
            this.#cancelUngroupTimer(tabId);
        }

        const logicalId = this.repository.liveByNativeTabId.get(tabId);
        if (logicalId && !closingAtReceipt
            && (changeInfo.url !== undefined || changeInfo.title !== undefined || changeInfo.favIconUrl !== undefined)) {
            const metadata = {};
            if (changeInfo.url !== undefined) metadata.url = changeInfo.url;
            if (changeInfo.title !== undefined) metadata.title = changeInfo.title;
            if (changeInfo.favIconUrl !== undefined) metadata.favIconUrl = changeInfo.favIconUrl;
            const urlChanged = metadata.url !== undefined;
            this.#enqueueMetadataQueue(tabId, async () => {
                if (this.closingTabIds.has(tabId)) return;
                const logicalIdNow = this.repository.liveByNativeTabId.get(tabId);
                if (!logicalIdNow) return;
                const receipt = await this.repository.updateTabMetadata(logicalIdNow, metadata);
                // URL updates are awaited by the queue before unmount checkpoints; title/favicon noise stays non-blocking.
                if (urlChanged && receipt?.materialized) await receipt.materialized;
            });
        }

        if (changeInfo.groupId === undefined) return;
        if (ownedForGroupAtReceipt || closingAtReceipt) return;
        const expectedGroupId = changeInfo.groupId;
        const schedule = () => {
            this.#enqueueTabQueue(tabId, () => this.#processGroupChange(tabId, expectedGroupId));
        };
        if (expectedGroupId === -1 && this.ungroupSettleMs > 0) {
            // Ungroup events can precede tabs.onRemoved when a tab is closing; defer briefly, then re-read native facts.
            this.#scheduleUngroupTimer(tabId, schedule);
        } else {
            schedule();
        }
    }

    /**
     * Migrates an already-live logical tab into a destination window's bound session while preserving the same
     * logical identity. Placement runs inside destinationSessionId so the moved node lands in that session's root or
     * group container, then attachLive re-reads the native tab so liveLinks.windowId/sessionId reflect the destination.
     * Every await before attachLive re-checks the closing guard because unmountLogicalIds can start and even complete
     * while group placement, native queries, moveNodes, or liveness reads are pending; returning null tells the caller
     * to count the tab as skipped and guarantees no liveLinks row is created or kept for an unmounted native tab.
     */
    async #migrateLogicalTabToDestinationSession(current, logicalId, node, destinationSessionId, isClosing = null) {
        const windowId = current.windowId;
        const nativeGroupId = Number.isInteger(current.groupId) ? current.groupId : -1;
        const closingGuard = typeof isClosing === 'function'
            ? isClosing
            : () => this.#isMappingClosing(current.id, [logicalId]);
        // #isMappingAborted also detects an unmount that finished during an await and already cleared its tracking sets,
        // which is why checking only closingGuard() here would miss the completed-unmount race.
        const isMigrationAborted = () => this.#isMappingAborted(current.id, [logicalId], logicalId, closingGuard);
        if (isMigrationAborted()) return null;
        if (nativeGroupId !== -1) {
            await this.#ensureLogicalGroupForNative(windowId, nativeGroupId, destinationSessionId, {
                refreshMeta: false,
                representativeTab: current
            });
            if (isMigrationAborted()) return null;
        }
        const windowTabs = await this.#collectWindowTabsForPlacement(windowId, current);
        if (isMigrationAborted()) return null;
        let placement = await this.#resolvePlacement({ nativeTab: current, windowTabs, sessionId: destinationSessionId });
        if (isMigrationAborted()) return null;
        // A stale cross-session native group mapping can resolve a container owned by the source session; fall back
        // to the destination session root so the logical node still migrates deterministically to the destination.
        if (placement?.containerId && placement.containerId !== destinationSessionId) {
            const containerNode = await this.repository.getNode(placement.containerId);
            if (isMigrationAborted()) return null;
            if (!containerNode || containerNode.sessionId !== destinationSessionId) {
                placement = { containerId: destinationSessionId, anchorLogicalId: null, relation: 'after', endOfContainer: true };
            }
        }
        // Guard before moving the logical node and again after moveNodes materialization, since both the move plan and
        // its materialized receipt are asynchronous side effects that can overlap an unmount of this native tab.
        if (isMigrationAborted()) return null;
        const position = this.#placementMovePosition(placement);
        const moveReceipt = await this.repository.moveNodes([logicalId], placement.containerId, position);
        if (moveReceipt?.materialized) await moveReceipt.materialized;
        if (isMigrationAborted()) return null;
        const located = await this.#locateNativeTab(current.id);
        // Never fall back to the stale native snapshot when the tab is no longer confirmed live: the guarded attach
        // would recreate a liveLinks row for a tab that unmountLogicalIds (or the user) already closed.
        if (isMigrationAborted() || located.exists !== true) return null;
        // The guarded helper re-reads the native tab, re-checks closing/stop state around attachLive, and reconciles
        // a racing unmount only on confirmed native absence (retaining the link while an open tab's unmount is pending
        // or later fails). It also reports a closing skip so this migration returns null.
        const attachResult = await this.#guardedAttachLive(current.id, logicalId, { allowMoveRefresh: true });
        if (!attachResult.ok) {
            if (attachResult.reason === 'error') throw attachResult.error;
            return null;
        }
        return attachResult.tab ?? { ...current, ...located.tab };
    }

    /**
     * Refreshes only the native snapshot fields of a live link when a window is unbound (logical session unchanged).
     * Delegates to the shared guarded attach with allowMoveRefresh:true: a confirmed-absent native tab is rejected
     * (the stale current snapshot is NEVER used to recreate a link), while a transient double liveness failure
     * (tabs.get and tabs.query both uncertain) may fall back to the supplied current snapshot.
     */
    async #refreshLiveLinkSnapshot(current, logicalId) {
        return this.#guardedAttachLive(current, logicalId, { allowMoveRefresh: true });
    }

    /**
     * Returns true when the native tab is closing or any of the supplied mapped logical ids has an active
     * unmountLogicalIds call. Used to suppress stale-window refresh and migration while strict unmount is in flight.
     */
    #isMappingClosing(tabId, logicalIds) {
        if (this.closingTabIds.has(tabId)) return true;
        for (const logicalId of logicalIds) {
            if (logicalId && (this.unmountingLogicalIds.get(logicalId) ?? 0) > 0) return true;
        }
        return false;
    }

    /**
     * True when an existing native-to-logical mapping is closing or is no longer the exact mapping captured before an
     * await. #isMappingClosing only sees an unmount still in flight: unmountLogicalIds deletes closingTabIds and
     * unmountingLogicalIds in its finally block, so a strict unmount that completes during an awaited repository read
     * or native move becomes invisible to it. Comparing liveByNativeTabId against the expected logical id closes that
     * completed-unmount gap because detachLive removes or replaces the mapping row, preventing a late sync path from
     * migrating or refreshing a closed native tab and resurrecting its live link.
     */
    #isMappingAborted(tabId, logicalIds, expectedLogicalId, isClosing = null) {
        const closing = typeof isClosing === 'function'
            ? isClosing()
            : this.#isMappingClosing(tabId, logicalIds);
        if (closing) return true;
        return this.repository.liveByNativeTabId.get(tabId) !== expectedLogicalId;
    }

    /**
     * Reconciles an existing live mapping during sync: the same logical node may have been moved by the user into a
     * window bound to another session, so migrate the existing logical node rather than blindly counting it attached
     * or creating a duplicate logical record in this session.
     */
    async #ensureExistingMappingInSession(tab, logicalId, sessionId) {
        // A native tab already in closingTabIds (owned by unmountLogicalIds) or a logical id with an active unmount
        // must never be refreshed or counted attached: attachLive would overwrite the strict checkpoint's
        // unmountPending/lifecycle state mid-unmount. Report a closing skip so syncWindowToSession counts it skipped.
        const mappedLogicalId = this.repository.liveByNativeTabId.get(tab.id) ?? logicalId;
        const isClosing = () => this.#isMappingClosing(tab.id, [logicalId, mappedLogicalId]);
        // Re-validate both active closing state and survival of this exact mapping around every await below, because
        // a completed unmount (or a replaced mapping) is no longer reported by isClosing() alone.
        const isMappingAborted = () => this.#isMappingAborted(tab.id, [logicalId, mappedLogicalId], mappedLogicalId);
        if (isMappingAborted()) return 'skipped-closing';
        const node = await this.repository.getNode(logicalId);
        // Single post-getNode guard for both same-session refresh and cross-session migration: unmountLogicalIds may
        // have started and finished while getNode was pending, so the closed native tab must be skipped here.
        if (isMappingAborted()) return 'skipped-closing';
        if (!node || node.kind !== 'tab') return 'skipped';
        if (node.sessionId === sessionId) {
            // The logical node already belongs to this session, but the native tab may have moved to another window
            // without an observed onMoved event (or the stored row may be missing). Refresh the existing liveLinks
            // row through attachLive so its windowId reflects the current native window; attachLive updates the row
            // keyed by nativeTabId and therefore never duplicates it.
            let existingLinks = [];
            try {
                const links = await this.repository.getLiveLinksForLogical(logicalId);
                if (Array.isArray(links)) existingLinks = links;
            } catch (error) {
                console.warn('[LiveTabSync] failed to read live links for existing mapping refresh', logicalId, error);
            }
            // Re-check after the live-link read await because unmount could have started or completed while it was pending.
            if (isMappingAborted()) return 'skipped-closing';
            const storedLink = existingLinks.find(link => link && link.nativeTabId === tab.id) ?? null;
            if (!storedLink || storedLink.windowId !== tab.windowId) {
                // Re-check immediately before the guarded write as another guard against closing state changing during the read.
                if (isMappingAborted()) return 'skipped-closing';
                try {
                    // The shared guarded attach re-reads the native tab, refuses a closing/unmounting target before the
                    // write, and reconciles a write racing a completed unmount only on confirmed native absence.
                    const attachResult = await this.#guardedAttachLive({
                        ...tab,
                        groupId: Number.isInteger(tab.groupId) ? tab.groupId : -1
                    }, logicalId, { allowMoveRefresh: true });
                    if (!attachResult.ok) {
                        if (attachResult.reason === 'error') {
                            // A failed attachLive leaves the stored row untouched (still old windowId); never report attached.
                            console.warn('[LiveTabSync] failed to refresh stale live link window for existing mapping', logicalId, attachResult.error);
                            return 'failed-refresh';
                        }
                        return 'skipped-closing';
                    }
                } catch (error) {
                    // Unexpected failure outside attachLive (for example malformed native snapshot): never report attached.
                    console.warn('[LiveTabSync] failed to refresh stale live link window for existing mapping', logicalId, error);
                    return 'failed-refresh';
                }
            }
            return 'attached';
        }
        try {
            const migrated = await this.#migrateLogicalTabToDestinationSession(tab, logicalId, node, sessionId, isClosing);
            return migrated ? 'attached' : 'skipped-closing';
        } catch (error) {
            console.warn('[LiveTabSync] failed to migrate existing live tab into target session', logicalId, error);
            return 'skipped';
        }
    }

    async #processGroupChange(tabId, expectedGroupId) {
        if (this.closingTabIds.has(tabId) || this.ownership.has(tabId)) return;
        const located = await this.#locateNativeTab(tabId);
        if (!located.tab) return;
        const current = located.tab;
        this.#rememberNativeSnapshot(current);
        if (this.closingTabIds.has(tabId) || this.ownership.has(tabId)) return;
        if (this.#isInternalTab(current)) return;
        // Ignore stale event snapshots: the tab's current native group must still match the event payload.
        const currentGroupId = Number.isInteger(current.groupId) ? current.groupId : -1;
        if (currentGroupId !== expectedGroupId) return;
        const logicalId = this.repository.liveByNativeTabId.get(tabId);
        if (!logicalId) return;
        // Shared abort predicate: closing/unmounting in flight OR a completed unmount/replaced mapping that cleared
        // liveByNativeTabId during an await. Keeps a stale group event from moving or relinking an unmounted node.
        const isMappingAborted = () => this.#isMappingAborted(tabId, [logicalId], logicalId);
        const node = await this.repository.getNode(logicalId);
        if (isMappingAborted()) return;
        if (!node || node.kind !== 'tab') return;
        const sessionId = await this.#getWindowSession(current.windowId);
        if (isMappingAborted()) return;
        if (!sessionId) {
            // Destination window is unbound: keep the logical node in its session and refresh the live link snapshot.
            const refreshResult = await this.#refreshLiveLinkSnapshot(current, logicalId);
            if (!refreshResult.ok && refreshResult.reason === 'error') {
                console.warn('[LiveTabSync] failed to refresh live link after unbound group change', logicalId, refreshResult.error);
            }
            return;
        }
        if (this.closingTabIds.has(tabId) || this.ownership.has(tabId)) return;
        if (node.sessionId !== sessionId) {
            // Group change happened after a cross-window move into a window bound to another session; migrate the
            // existing logical tab into the destination session instead of dropping the event.
            await this.#migrateLogicalTabToDestinationSession(current, logicalId, node, sessionId);
            return;
        }

        let targetContainerId = sessionId;
        if (expectedGroupId !== -1) {
            targetContainerId = await this.#ensureLogicalGroupForNative(current.windowId, expectedGroupId, sessionId, {
                refreshMeta: true,
                representativeTab: current
            });
            if (isMappingAborted()) return;
            if (!targetContainerId) return;
        }
        // Re-read after group resolution awaits so a close or newer native move cannot be overwritten by stale state.
        const locatedLatest = await this.#locateNativeTab(tabId);
        if (locatedLatest.exists !== true || !locatedLatest.tab) return;
        const latest = locatedLatest.tab;
        if (isMappingAborted() || this.ownership.has(tabId)) return;
        if (this.#isInternalTab(latest)) return;
        const latestGroupId = Number.isInteger(latest.groupId) ? latest.groupId : -1;
        if (latestGroupId !== expectedGroupId) return;

        const windowTabs = await this.#collectWindowTabsForPlacement(latest.windowId, latest);
        if (isMappingAborted()) return;
        const placement = await this.#resolvePlacement({ nativeTab: latest, windowTabs, sessionId });
        if (isMappingAborted()) return;
        const containerId = placement.containerId ?? targetContainerId;
        const position = this.#placementMovePosition(placement);
        await this.repository.moveNodes([logicalId], containerId, position);
        if (isMappingAborted()) return;
        // Refresh the small live link row so nativeGroupId/index snapshot follows the native group change. The shared
        // guarded attach re-reads the native tab and rejects a closed/unmounting native tab instead of resurrecting
        // a liveLinks row from the pre-moveNodes snapshot.
        const attachResult = await this.#guardedAttachLive(tabId, logicalId, { allowMoveRefresh: true });
        if (!attachResult.ok && attachResult.reason === 'error') {
            console.warn('[LiveTabSync] failed to refresh live link after group change', logicalId, attachResult.error);
        }
    }

    #handleTabMoved(tabId, moveInfo) {
        if (tabId === undefined || tabId === null) return;
        // Early ownership filtering at receipt: a programmatic move and its feedback events must not queue external moves.
        if (this.protectedTabIds.has(tabId) || this.ownership.has(tabId) || this.closingTabIds.has(tabId)) return;
        const windowId = Number.isInteger(moveInfo.windowId) ? moveInfo.windowId : null;
        if (windowId === null) {
            // Defensive fallback for callers that omit moveInfo.windowId; re-check ownership inside the queued operation.
            void (async () => {
                let tab = null;
                try { tab = await this.chrome.tabs.get(tabId); } catch { tab = null; }
                if (!tab || !Number.isInteger(tab.windowId)) return;
                if (this.ownership.has(tabId) || this.closingTabIds.has(tabId)) return;
                this.#enqueueWindowMoveQueue(tab.windowId, () => this.#processMovedTab(tabId, tab.windowId));
            })().catch(error => console.warn('[LiveTabSync] failed to resolve moved tab window', tabId, error));
            return;
        }
        this.#enqueueWindowMoveQueue(windowId, () => this.#processMovedTab(tabId, windowId));
    }

    /**
     * Cross-window native move follow-up: Chrome emits tabs.onDetached + tabs.onAttached instead of tabs.onMoved.
     * Reuses the same destination-window move queue and guarded migration/refresh path as an in-window onMoved,
     * so a live logical tab dragged between windows keeps its identity and follows its window's session binding.
     * If a browser build also emits onMoved, the second queued pass observes the already-updated state as a no-op.
     */
    #handleTabAttached(tabId, attachInfo) {
        if (tabId === undefined || tabId === null) return;
        if (this.protectedTabIds.has(tabId) || this.ownership.has(tabId) || this.closingTabIds.has(tabId)) return;
        const windowId = Number.isInteger(attachInfo?.newWindowId) ? attachInfo.newWindowId : null;
        if (windowId === null) return;
        this.#enqueueWindowMoveQueue(windowId, () => this.#processMovedTab(tabId, windowId));
    }

    async #processMovedTab(tabId, windowId) {
        if (this.protectedTabIds.has(tabId) || this.ownership.has(tabId) || this.closingTabIds.has(tabId)) return;
        const logicalId = this.repository.liveByNativeTabId.get(tabId);
        if (!logicalId) return;
        const located = await this.#locateNativeTab(tabId);
        if (!located.tab) return;
        const current = located.tab;
        this.#rememberNativeSnapshot(current);
        if (this.ownership.has(tabId) || this.closingTabIds.has(tabId)) return;
        if (this.#isInternalTab(current)) return;
        // Closing/unmounting in flight OR completed unmount/replaced mapping discovered after any await aborts the
        // stale move handler so it can never move or relink a logical tab whose native tab is already closed.
        const isMappingAborted = () => this.#isMappingAborted(tabId, [logicalId], logicalId);
        if (isMappingAborted() || this.#isInternalTab(current)) return;
        const destinationWindowId = Number.isInteger(current.windowId) ? current.windowId : windowId;
        const sessionId = await this.#getWindowSession(destinationWindowId);
        if (isMappingAborted()) return;
        const node = await this.repository.getNode(logicalId);
        // D1 witness: unmountLogicalIds may close the native tab and detach its link while getNode is pending. A
        // completed unmount clears its tracking sets, so re-checking only closingTabIds would miss it; the mapping
        // comparison inside isMappingAborted detects it and returns before any moveNodes or attach write.
        if (isMappingAborted()) return;
        if (!node || node.kind !== 'tab') return;
        if (this.ownership.has(tabId) || this.closingTabIds.has(tabId)) return;
        if (!sessionId) {
            // Destination window is unbound: keep the logical node in its current session and only refresh the live
            // link's windowId/index/group snapshot. The guarded refresh rejects a confirmed-absent tab and never falls
            // back to the stale current snapshot in that case.
            const refreshResult = await this.#refreshLiveLinkSnapshot(current, logicalId);
            if (!refreshResult.ok && refreshResult.reason === 'error') {
                console.warn('[LiveTabSync] failed to refresh live link after move to unbound window', logicalId, refreshResult.error);
            }
            return;
        }
        if (node.sessionId !== sessionId) {
            // Native tab moved into a window bound to another session: migrate the same logical node into that
            // session with placement computed inside the destination session, then refresh liveLinks window/session.
            await this.#migrateLogicalTabToDestinationSession(current, logicalId, node, sessionId);
            return;
        }
        const currentGroupId = Number.isInteger(current.groupId) ? current.groupId : -1;
        if (currentGroupId !== -1) {
            // Ensure a mapping exists for an unknown group before placement so grouped moves never collapse to the root container.
            await this.#ensureLogicalGroupForNative(destinationWindowId, currentGroupId, sessionId, {
                refreshMeta: false,
                representativeTab: current
            });
            if (isMappingAborted()) return;
        }
        const windowTabs = await this.#collectWindowTabsForPlacement(destinationWindowId, current);
        if (isMappingAborted()) return;
        const placement = await this.#resolvePlacement({ nativeTab: current, windowTabs, sessionId });
        if (isMappingAborted() || this.ownership.has(tabId) || this.closingTabIds.has(tabId)) return;
        const position = this.#placementMovePosition(placement);
        await this.repository.moveNodes([logicalId], placement.containerId, position);
        if (isMappingAborted()) return;
        // Keep the small live association's lastKnownIndex and native group snapshot fresh for restart matching.
        // The guarded attach uses a freshly read native tab and refuses to recreate a link for a closed tab (D1).
        const attachResult = await this.#guardedAttachLive(tabId, logicalId, { allowMoveRefresh: true });
        if (!attachResult.ok && attachResult.reason === 'error') {
            console.warn('[LiveTabSync] failed to refresh live link after native move', logicalId, attachResult.error);
        }
    }

    #handleTabRemoved(tabId, removeInfo) {
        if (tabId === undefined || tabId === null) return;
        this.#cancelUngroupTimer(tabId);
        // A deferred mount candidate that disappears must drop its hard-cap timer and suppress any later import.
        this.#cancelDeferredMountCandidate(tabId);
        // A close owned by unmountLogicalIds is already checkpointed/detached by the unmount path itself; ignore its
        // native removal feedback so the strict checkpoint is not duplicated or raced.
        if (this.closingTabIds.has(tabId)) return;
        const mappedLogicalId = this.repository.liveByNativeTabId.get(tabId);
        if (!mappedLogicalId) {
            this.lastNativeSnapshots.delete(tabId);
            return;
        }
        const lastSnapshot = this.lastNativeSnapshots.get(tabId) ?? null;
        void (async () => {
            try {
                // tabs.onRemoved(tabId) is Chrome's authoritative removal notification for this native tab (W4b).
                // Do not gate the detach on a fresh tabs.get/query confirmation: those reads can transiently still
                // report the tab while the removal event is being delivered, which would otherwise leave a dangling
                // live link forever. Programmatic unmount closes were already skipped above through closingTabIds.
                // Unexpected native close: commit the last-known snapshot metadata checkpoint before detaching the
                // live link so the logical record keeps the most recent observed URL/title (still no bookmark calls).
                if (lastSnapshot) {
                    const metadata = {};
                    if (typeof lastSnapshot.url === 'string' && lastSnapshot.url.length > 0) metadata.url = lastSnapshot.url;
                    if (typeof lastSnapshot.title === 'string') metadata.title = lastSnapshot.title;
                    if (Object.keys(metadata).length > 0) {
                        try {
                            const metadataReceipt = await this.repository.updateTabMetadata(mappedLogicalId, metadata);
                            await this.#awaitReceiptDurable(metadataReceipt);
                        } catch (error) {
                            console.warn('[LiveTabSync] failed to commit last snapshot metadata for closed native tab', tabId, error);
                        }
                    }
                }
                // Guarded detach with requireNativeAbsent:false trusts the authoritative onRemoved event, while its
                // exact expectedLogicalId ownership check (and detachLive's atomic expectedLogicalId check) ensures
                // that if another logical record has replaced the mapping during the metadata await above, that new
                // link is never detached by this stale close handler.
                const detachResult = await this.#guardedDetachLive(tabId, {
                    expectedLogicalId: mappedLogicalId,
                    requireNativeAbsent: false
                });
                if (!detachResult.ok && detachResult.reason === 'error') {
                    console.warn('[LiveTabSync] failed to detach closed native tab', tabId, detachResult.error);
                }
                this.lastNativeSnapshots.delete(tabId);
            } catch (error) {
                console.warn('[LiveTabSync] failed to detach closed native tab', tabId, error);
            }
        })().catch(error => console.warn('[LiveTabSync] onRemoved handler failed', error));
    }

    async #confirmTabGone(tabId, windowId = undefined) {
        // Use the shared locate helper so a transient tabs.get rejection falls back to chrome.tabs.query({}) before
        // closure is confirmed; uncertain liveness keeps the live link attached rather than detaching it.
        const located = await this.#locateNativeTab(tabId);
        return located.exists === false;
    }

    /**
     * Persists the active logical tab for a window and invokes visit hooks after the active record is updated.
     * Shared by tabs.onActivated and explicit focus/mount paths (where the native activation event can race the
     * live-link mapping or be skipped in an unfocused window).
     */
    async #recordActiveLogical(windowId, logicalId) {
        if (typeof logicalId !== 'string' || logicalId.length === 0) return;
        try {
            const sessionId = await this.#getWindowSession(windowId);
            if (!sessionId) return;
            await this.repository.setLastActiveLogical(sessionId, logicalId);
            // Visit tracking hooks run only after lastActiveLogical has been updated so MRU/session consumers see
            // consistent active state. Both optional hooks are isolated so one failure cannot break the other.
            if (this.onTabVisited) {
                try {
                    await this.onTabVisited(logicalId, windowId);
                } catch (error) {
                    console.warn('[LiveTabSync] onTabVisited callback failed', error);
                }
            }
            if (this.mru) {
                try {
                    await this.mru.observeLogicalVisit(logicalId, windowId);
                } catch (error) {
                    console.warn('[LiveTabSync] mru.observeLogicalVisit failed', error);
                }
            }
        } catch (error) {
            console.warn('[LiveTabSync] failed to update last active logical tab', error);
        }
    }

    #handleTabActivated(activeInfo) {
        const { tabId, windowId } = activeInfo;
        if (tabId === undefined || tabId === null) return;
        const logicalId = this.repository.liveByNativeTabId.get(tabId);
        if (!logicalId) return;
        void this.#recordActiveLogical(windowId, logicalId).catch(error => console.warn('[LiveTabSync] onActivated handler failed', error));
    }

    /**
     * tabGroups.onCreated maps an externally created group when at least one member is not owned/importing and no
     * mapping exists yet. Programmatic mount groups (all members owned) are mapped by the mount path itself.
     */
    #handleTabGroupCreated(group) {
        if (!group || !Number.isInteger(group.id)) return;
        void (async () => {
            try {
                const windowId = group.windowId;
                if (!Number.isInteger(windowId)) return;
                const sessionId = await this.#getWindowSession(windowId);
                if (!sessionId) return;
                let nativeTabs = [];
                try {
                    const result = await this.chrome.tabs.query({ windowId });
                    nativeTabs = Array.isArray(result) ? result : [];
                } catch { nativeTabs = []; }
                const members = nativeTabs
                    .filter(tab => tab && tab.groupId === group.id && !this.#isInternalTab(tab))
                    .sort((left, right) => (left.index ?? 0) - (right.index ?? 0));
                if (members.length === 0) return;
                const unownedMembers = members.filter(tab => !this.ownership.has(tab.id) && !this.closingTabIds.has(tab.id));
                if (unownedMembers.length === 0) return;
                await this.#loadGroupLinksForWindow(windowId);
                const existing = this.#lookupGroupLinkSync(windowId, group.id);
                if (existing) {
                    await this.#refreshLogicalGroupMetadata(windowId, group.id, existing, group);
                    return;
                }
                await this.#ensureLogicalGroupForNative(windowId, group.id, sessionId, {
                    refreshMeta: true,
                    representativeTab: members[0]
                });
            } catch (error) {
                console.warn('[LiveTabSync] tab group creation refresh failed', error);
            }
        })().catch(error => console.warn('[LiveTabSync] onCreated group handler failed', error));
    }

    #handleTabGroupUpdated(group) {
        if (!group || !Number.isInteger(group.id)) return;
        void (async () => {
            try {
                const windowId = group.windowId;
                if (!Number.isInteger(windowId)) return;
                await this.#loadGroupLinksForWindow(windowId);
                const logicalGroupId = this.#lookupGroupLinkSync(windowId, group.id);
                if (!logicalGroupId) return;
                await this.#refreshLogicalGroupMetadata(windowId, group.id, logicalGroupId, group);
            } catch (error) {
                console.warn('[LiveTabSync] tab group metadata refresh failed', error);
            }
        })().catch(error => console.warn('[LiveTabSync] onUpdated group handler failed', error));
    }

    #handleTabGroupRemoved(group) {
        if (!group || !Number.isInteger(group.id)) return;
        void (async () => {
            try {
                const windowId = group.windowId;
                if (!Number.isInteger(windowId)) return;
                this.#removeGroupLink(windowId, group.id);
                const receipt = await this.repository.deleteNativeGroupLink(windowId, group.id);
                if (receipt?.materialized) await receipt.materialized;
            } catch (error) {
                console.warn('[LiveTabSync] native group link removal failed', error);
            }
        })().catch(error => console.warn('[LiveTabSync] onRemoved group handler failed', error));
    }

    /**
     * Unmounts one logical tab's native attachments. failedAttachmentRepairs (when supplied by unmountLogicalIds)
     * collects native tabs whose close did not complete so the caller can reconcile their live link after releasing
     * the closing/unmounting guards, preserving the { unmountedIds, failedIds } contract.
     */
    async #unmountSingleLogical(logicalId, failedAttachmentRepairs = null) {
        const links = await this.repository.getLiveLinksForLogical(logicalId);
        if (!Array.isArray(links) || links.length === 0) return 'failed';
        const node = await this.repository.getNode(logicalId);
        const sortedLinks = [...links].sort((left, right) => left.nativeTabId - right.nativeTabId);
        // Protected/internal bridge attachments are skipped completely: never close them and never report them as failed.
        const orderedLinks = sortedLinks.filter(link => !this.protectedTabIds.has(link.nativeTabId));
        if (orderedLinks.length === 0) return 'skipped';
        const ownedTabIds = [];
        for (const link of orderedLinks) {
            const tabId = link.nativeTabId;
            // Add ownership and close-in-flight suppression before any native read/write so temporary groupId:-1
            // feedback or queued metadata events cannot alter logical state while the close is pending.
            this.closingTabIds.add(tabId);
            this.ownership.add(tabId);
            ownedTabIds.push(tabId);
        }
        try {
            for (const link of orderedLinks) {
                await this.flushTabMetadata(link.nativeTabId);
            }
            const liveTabs = [];
            const skippedInternalIds = new Set();
            for (const link of orderedLinks) {
                const located = await this.#locateNativeTab(link.nativeTabId);
                const tab = located.exists === true ? located.tab : null;
                if (!tab) continue;
                // Treat an internal-URL attachment like a protected bridge: skip it rather than closing or detaching it.
                if (this.#isInternalTab(tab)) {
                    skippedInternalIds.add(link.nativeTabId);
                    continue;
                }
                this.#rememberNativeSnapshot(tab);
                liveTabs.push({ link, tab });
            }
            if (liveTabs.length === 0 && [...orderedLinks].every(link => skippedInternalIds.has(link.nativeTabId))) {
                return 'skipped';
            }
            if (liveTabs.length > 0) {
                // Re-read native facts to capture the latest URL/title before closing any native tab. Prefer the active
                // attachment when present, otherwise the most recently updated live attachment.
                const primary = this.#selectPrimaryLiveAttachment(liveTabs);
                const url = getTabUrl(primary.tab) || node?.url || primary.link.lastKnownUrl || '';
                const title = typeof primary.tab.title === 'string' && primary.tab.title.length > 0
                    ? primary.tab.title
                    : (node?.title ?? primary.link.lastKnownTitle ?? '');
                const metadata = { url, title };
                const linksForLogical = orderedLinks.map(link => ({ nativeTabId: link.nativeTabId, logicalId }));
                // Strict journal-first unmount checkpoint (handoff Section 9): a strict journal commit makes the latest
                // metadata and unmountPending:true on liveLinks replayable on crash if the worker dies before
                // materialization or after tabs.remove, so awaiting receipt.durable (not receipt.materialized) is the
                // correct pre-unmount barrier. No bookmark API is called here.
                if (typeof this.repository.commitLiveMetadataCheckpoint === 'function') {
                    // Repository contract (integration lane):
                    // commitLiveMetadataCheckpoint(links: Array<{nativeTabId:number, logicalId:string}>, {url, title}):
                    // Promise<MutationReceipt> resolving durable after one strict journal write set containing the node,
                    // coalesced outbox update, and unmountPending:true on each supplied liveLinks row.
                    const checkpointReceipt = await this.repository.commitLiveMetadataCheckpoint(linksForLogical, metadata);
                    await this.#awaitReceiptDurable(checkpointReceipt);
                } else if (this.repository.supportsStrictUnmountCheckpoint === true) {
                    // Boolean capability flag documented for the integration lane: when true, updateTabMetadata accepts
                    // an optional third options object { strict: true, unmountPending: true } and commits one strict
                    // journal write set whose receipt.durable resolves after the strict journal commit.
                    const metadataReceipt = await this.repository.updateTabMetadata(logicalId, metadata, { strict: true, unmountPending: true });
                    await this.#awaitReceiptDurable(metadataReceipt);
                } else {
                    // Fallback for repositories without the strict checkpoint extension yet: still await journal durable
                    // rather than full materialization when the receipt exposes it.
                    const metadataReceipt = await this.repository.updateTabMetadata(logicalId, metadata);
                    await this.#awaitReceiptDurable(metadataReceipt);
                }
            }
            const removedTabIds = [];
            let removeFailed = false;
            for (const { tab } of liveTabs) {
                const tabId = tab.id;
                try {
                    await this.chrome.tabs.remove(tabId);
                    const gone = await this.#confirmTabGone(tabId, tab.windowId);
                    if (!gone) {
                        removeFailed = true;
                        continue;
                    }
                    removedTabIds.push(tabId);
                } catch (error) {
                    const gone = await this.#confirmTabGone(tabId, tab.windowId);
                    if (gone) {
                        removedTabIds.push(tabId);
                    } else {
                        console.warn('[LiveTabSync] failed to close native tab for unmount', tabId, error);
                        removeFailed = true;
                    }
                }
            }
            // Record still-open native tabs (failed/unconfirmed close) for post-unmount link reconciliation. This is
            // defense in depth: even if a concurrent helper detached their link while the tab stayed open, the
            // caller restores it after releasing closingTabIds/unmountingLogicalIds.
            if (Array.isArray(failedAttachmentRepairs)) {
                for (const entry of liveTabs) {
                    if (removedTabIds.includes(entry.tab.id)) continue;
                    failedAttachmentRepairs.push({ logicalId, tab: entry.tab });
                }
            }
            let detachFailed = false;
            for (const link of orderedLinks) {
                const tabId = link.nativeTabId;
                if (skippedInternalIds.has(tabId)) {
                    // Internal/protected attachment was skipped: leave its live association untouched.
                    continue;
                }
                const wasLive = liveTabs.some(entry => entry.link.nativeTabId === tabId);
                if (wasLive && !removedTabIds.includes(tabId)) {
                    // Native removal failed: keep the live association reconciled rather than claiming unmount.
                    continue;
                }
                const gone = removedTabIds.includes(tabId) ? true : await this.#confirmTabGone(tabId);
                if (!gone) {
                    detachFailed = true;
                    continue;
                }
                // Guarded detach: re-verifies absence unless the caller already confirmed removal, and checks the
                // current live link owner before calling detachLive so another logical record's link is never removed.
                const detachResult = await this.#guardedDetachLive(tabId, {
                    expectedLogicalId: logicalId,
                    requireNativeAbsent: !removedTabIds.includes(tabId)
                });
                if (!detachResult.ok && detachResult.reason !== 'no-link' && detachResult.reason !== 'not-owner') {
                    if (detachResult.reason === 'error') {
                        console.warn('[LiveTabSync] failed to detach live link after unmount', tabId, detachResult.error);
                    }
                    detachFailed = true;
                }
            }
            if (removeFailed || detachFailed) return 'failed';
            return 'unmounted';
        } finally {
            for (const tabId of ownedTabIds) {
                this.closingTabIds.delete(tabId);
                this.ownership.delete(tabId);
            }
        }
    }

    /**
     * Batched unmount path for session switches. Reads every source logical attachment concurrently, submits ONE
     * strict journal checkpoint covering all logical tabs (when commitLiveMetadataCheckpoints is available), closes
     * every source native tab in one chrome.tabs.remove(array) call, then confirms/detaches links concurrently.
     * This preserves the journal-durable-before-close invariant while removing the per-tab serial close latency of
     * the generic unmount loop. Any batch native-remove rejection falls back to per-tab verification and retry so a
     * single failed close never leaves other source tabs open; failures are reported per logical id.
     */
    async #unmountLogicalIdsBatched(validLogicalIds, failedAttachmentRepairs) {
        const entries = validLogicalIds.map(logicalId => ({
            logicalId,
            links: null,
            node: null,
            orderedLinks: [],
            skippedInternalIds: new Set(),
            liveTabs: [],
            failed: false,
            skipped: false,
            status: null
        }));
        const ownedTabIds = [];
        try {
            // Phase 1: read all logical attachments/nodes in parallel before touching native tabs.
            await Promise.all(entries.map(async entry => {
                try {
                    const [links, node] = await Promise.all([
                        this.repository.getLiveLinksForLogical(entry.logicalId),
                        this.repository.getNode(entry.logicalId)
                    ]);
                    entry.links = Array.isArray(links) ? links : [];
                    entry.node = node;
                } catch (error) {
                    console.warn('[LiveTabSync] unmount failed', entry.logicalId, error);
                    entry.failed = true;
                }
            }));
            for (const entry of entries) {
                if (entry.failed) continue;
                if (!Array.isArray(entry.links) || entry.links.length === 0) {
                    entry.failed = true;
                    continue;
                }
                const sortedLinks = [...entry.links].sort((left, right) => left.nativeTabId - right.nativeTabId);
                entry.orderedLinks = sortedLinks.filter(link => !this.protectedTabIds.has(link.nativeTabId));
                if (entry.orderedLinks.length === 0) {
                    entry.skipped = true;
                    continue;
                }
                for (const link of entry.orderedLinks) {
                    const tabId = link.nativeTabId;
                    this.closingTabIds.add(tabId);
                    this.ownership.add(tabId);
                    ownedTabIds.push(tabId);
                }
            }
            // Phase 2: flush queued metadata and locate live native tabs concurrently for every source attachment.
            await Promise.all(entries.flatMap(entry => (entry.failed || entry.skipped ? [] : entry.orderedLinks.map(link => this.flushTabMetadata(link.nativeTabId)))));
            await Promise.all(entries.map(async entry => {
                if (entry.failed || entry.skipped) return;
                const locatedLinks = await Promise.all(entry.orderedLinks.map(async link => ({ link, located: await this.#locateNativeTab(link.nativeTabId) })));
                for (const { link, located } of locatedLinks) {
                    const tab = located.exists === true ? located.tab : null;
                    if (!tab) continue;
                    if (this.#isInternalTab(tab)) {
                        entry.skippedInternalIds.add(link.nativeTabId);
                        continue;
                    }
                    this.#rememberNativeSnapshot(tab);
                    entry.liveTabs.push({ link, tab });
                }
                if (entry.liveTabs.length === 0 && entry.orderedLinks.every(link => entry.skippedInternalIds.has(link.nativeTabId))) {
                    entry.skipped = true;
                }
            }));
            // Phase 3: build and commit ONE strict durable checkpoint for all source logical tabs before closing any tab.
            const checkpointEntries = [];
            const checkpointEntriesByLogical = [];
            for (const entry of entries) {
                if (entry.failed || entry.skipped || entry.liveTabs.length === 0) continue;
                const primary = this.#selectPrimaryLiveAttachment(entry.liveTabs);
                const url = getTabUrl(primary.tab) || entry.node?.url || primary.link.lastKnownUrl || '';
                const title = typeof primary.tab.title === 'string' && primary.tab.title.length > 0
                    ? primary.tab.title
                    : (entry.node?.title ?? primary.link.lastKnownTitle ?? '');
                checkpointEntries.push({
                    links: entry.orderedLinks.map(link => ({ nativeTabId: link.nativeTabId, logicalId: entry.logicalId })),
                    url,
                    title
                });
                checkpointEntriesByLogical.push(entry);
            }
            if (checkpointEntries.length > 0) {
                try {
                    const checkpointReceipt = await this.repository.commitLiveMetadataCheckpoints(checkpointEntries);
                    await this.#awaitReceiptDurable(checkpointReceipt);
                } catch (error) {
                    console.warn('[LiveTabSync] batched unmount checkpoint failed', error);
                    for (const entry of checkpointEntriesByLogical) entry.failed = true;
                }
            }
            // Phase 4: close every live source tab in one native API call; verify closure and retry individually only if the batch rejected.
            const entriesReadyForClose = entries.filter(entry => !entry.failed && !entry.skipped && entry.liveTabs.length > 0);
            const tabsToClose = [];
            const windowByTabId = new Map();
            for (const entry of entriesReadyForClose) {
                for (const { tab } of entry.liveTabs) {
                    if (tabsToClose.some(candidate => candidate.tab.id === tab.id)) continue;
                    tabsToClose.push({ entry, tab });
                    windowByTabId.set(tab.id, tab.windowId);
                }
            }
            const removedTabIds = new Set();
            const failedCloseTabs = new Set();
            if (tabsToClose.length > 0) {
                const tabIds = tabsToClose.map(candidate => candidate.tab.id);
                try {
                    await this.chrome.tabs.remove(tabIds);
                    const gone = await Promise.all(tabIds.map(tabId => this.#confirmTabGone(tabId, windowByTabId.get(tabId))));
                    for (let index = 0; index < tabIds.length; index += 1) {
                        if (gone[index]) removedTabIds.add(tabIds[index]);
                        else failedCloseTabs.add(tabIds[index]);
                    }
                } catch (batchError) {
                    // Some Chrome/mock implementations reject the whole array when one id is already gone or fails; inspect
                    // actual presence, then retry still-open tabs one at a time so one failing close never blocks the switch.
                    const goneAfterFailure = await Promise.all(tabIds.map(tabId => this.#confirmTabGone(tabId, windowByTabId.get(tabId))));
                    for (let index = 0; index < tabIds.length; index += 1) {
                        if (goneAfterFailure[index]) {
                            removedTabIds.add(tabIds[index]);
                            continue;
                        }
                        const tabId = tabIds[index];
                        try {
                            await this.chrome.tabs.remove(tabId);
                            if (await this.#confirmTabGone(tabId, windowByTabId.get(tabId))) removedTabIds.add(tabId);
                            else failedCloseTabs.add(tabId);
                        } catch (removeError) {
                            if (await this.#confirmTabGone(tabId, windowByTabId.get(tabId))) {
                                removedTabIds.add(tabId);
                            } else {
                                failedCloseTabs.add(tabId);
                                console.warn('[LiveTabSync] failed to close native tab for unmount', tabId, removeError);
                            }
                        }
                    }
                    void batchError;
                }
            }
            for (const entry of entriesReadyForClose) {
                let removeFailed = false;
                for (const { tab } of entry.liveTabs) {
                    if (removedTabIds.has(tab.id)) continue;
                    removeFailed = true;
                    failedCloseTabs.add(tab.id);
                    if (Array.isArray(failedAttachmentRepairs)) failedAttachmentRepairs.push({ logicalId: entry.logicalId, tab });
                }
                if (removeFailed) entry.failed = true;
            }
            // Phase 5: confirm/detach every successfully closed link concurrently; only confirmed-absent links are detached.
            const detachTasks = [];
            for (const entry of entries) {
                if (entry.failed || entry.skipped) continue;
                for (const link of entry.orderedLinks) {
                    const tabId = link.nativeTabId;
                    if (entry.skippedInternalIds.has(tabId)) continue;
                    const wasLive = entry.liveTabs.some(live => live.link.nativeTabId === tabId);
                    if (wasLive && !removedTabIds.has(tabId)) {
                        entry.failed = true;
                        continue;
                    }
                    detachTasks.push((async () => {
                        const gone = removedTabIds.has(tabId) ? true : await this.#confirmTabGone(tabId);
                        if (!gone) {
                            entry.failed = true;
                            return;
                        }
                        const detachResult = await this.#guardedDetachLive(tabId, {
                            expectedLogicalId: entry.logicalId,
                            requireNativeAbsent: !removedTabIds.has(tabId)
                        });
                        if (!detachResult.ok && detachResult.reason !== 'no-link' && detachResult.reason !== 'not-owner') {
                            if (detachResult.reason === 'error') {
                                console.warn('[LiveTabSync] failed to detach live link after unmount', tabId, detachResult.error);
                            }
                            entry.failed = true;
                        }
                    })());
                }
            }
            await Promise.all(detachTasks);
            for (const entry of entries) {
                if (entry.failed) entry.status = 'failed';
                else if (!entry.skipped) entry.status = 'unmounted';
            }
        } finally {
            for (const tabId of ownedTabIds) {
                this.closingTabIds.delete(tabId);
                this.ownership.delete(tabId);
            }
        }
        const unmountedIds = [];
        const failedIds = [];
        for (const entry of entries) {
            if (entry.status === 'unmounted') unmountedIds.push(entry.logicalId);
            else if (entry.status === 'failed') failedIds.push(entry.logicalId);
        }
        return { unmountedIds, failedIds };
    }

    /**
     * Unmounts logical tabs after a durable metadata checkpoint. Logical nodes and bookmark shadow mappings remain;
     * only confirmed-closed native tabs have their live links detached. Failures are collected per logical id.
     */
    async unmountLogicalIds(logicalIds) {
        if (!Array.isArray(logicalIds)) throw new TypeError('logicalIds must be an array');
        const uniqueIds = [...new Set(logicalIds)];
        const unmountedIds = [];
        const failedIds = [];
        // Mark every logical id in flight for the entire unmount operation (including the initial live-link read
        // before closingTabIds is populated) so concurrent syncWindowToSession never clears unmountPending early.
        const trackedIds = [];
        for (const logicalId of uniqueIds) {
            if (typeof logicalId !== 'string' || logicalId.length === 0) continue;
            this.unmountingLogicalIds.set(logicalId, (this.unmountingLogicalIds.get(logicalId) ?? 0) + 1);
            trackedIds.push(logicalId);
        }
        const failedAttachmentRepairs = [];
        try {
            const useBatchedUnmount = uniqueIds.length > 1 && typeof this.repository.commitLiveMetadataCheckpoints === 'function';
            if (useBatchedUnmount) {
                const validIds = uniqueIds.filter(logicalId => typeof logicalId === 'string' && logicalId.length > 0);
                let batchResult;
                try {
                    batchResult = await this.#unmountLogicalIdsBatched(validIds, failedAttachmentRepairs);
                } catch (error) {
                    console.warn('[LiveTabSync] batched unmount failed', error);
                    batchResult = { unmountedIds: [], failedIds: validIds };
                }
                const unmountedSet = new Set(batchResult.unmountedIds);
                const failedSet = new Set(batchResult.failedIds);
                for (const logicalId of uniqueIds) {
                    if (typeof logicalId !== 'string' || logicalId.length === 0) {
                        failedIds.push(logicalId);
                    } else if (unmountedSet.has(logicalId)) {
                        unmountedIds.push(logicalId);
                    } else if (failedSet.has(logicalId)) {
                        failedIds.push(logicalId);
                    }
                }
            } else {
                for (const logicalId of uniqueIds) {
                    if (typeof logicalId !== 'string' || logicalId.length === 0) {
                        failedIds.push(logicalId);
                        continue;
                    }
                    try {
                        const status = await this.#unmountSingleLogical(logicalId, failedAttachmentRepairs);
                        if (status === 'unmounted') unmountedIds.push(logicalId);
                        else if (status === 'failed') failedIds.push(logicalId);
                        // 'skipped' protected/internal attachments are returned neither closed nor failed.
                    } catch (error) {
                        console.warn('[LiveTabSync] unmount failed', logicalId, error);
                        failedIds.push(logicalId);
                    }
                }
            }
        } finally {
            for (const logicalId of trackedIds) {
                const count = this.unmountingLogicalIds.get(logicalId) ?? 0;
                if (count > 1) this.unmountingLogicalIds.set(logicalId, count - 1);
                else this.unmountingLogicalIds.delete(logicalId);
            }
        }
        // Defense in depth for failed closes: after releasing closingTabIds/unmountingLogicalIds guards, restore or
        // refresh the live link of every native tab that is still open and clear its unmountPending marker. Each
        // repair is isolated (logs warnings) so the { unmountedIds, failedIds } contract of this method never changes.
        for (const repair of failedAttachmentRepairs) {
            await this.#repairFailedUnmountAttachment(repair.logicalId, repair.tab);
        }
        return { unmountedIds, failedIds };
    }

    /**
     * Resolves the current owner logical id of a live link for one native tab id without reusing any table-wide
     * pre-await snapshot. The repository's small liveByNativeTabId map view is O(1) and authoritative when present;
     * otherwise a fresh single-row store read immediately before this row's write is used. Returns null when no live
     * link currently exists (or a single-row read fails) so callers skip rather than recreate a detached link.
     */
    async #resolveCurrentLiveLinkOwner(nativeTabId) {
        const mapView = this.repository.liveByNativeTabId;
        if (mapView && typeof mapView.get === 'function') {
            const mapped = mapView.get(nativeTabId);
            return typeof mapped === 'string' && mapped.length > 0 ? mapped : null;
        }
        const store = this.repository.store;
        if (store && typeof store.read === 'function') {
            try {
                const row = await store.read('liveLinks', nativeTabId);
                const record = Array.isArray(row) ? row[0] : row;
                return typeof record?.logicalId === 'string' && record.logicalId.length > 0 ? record.logicalId : null;
            } catch {
                return null;
            }
        }
        return null;
    }

    /**
     * Clears the replayable unmountPending flag for explicit open native tab ids. Prefers
     * repository.clearUnmountPending(nativeTabIds: number[]): Promise<MutationReceipt> (runs inside the repository
     * mutation lock, reads each row's current state and only flips unmountPending on matching existing rows) when
     * provided, issuing sequential bounded chunks of at most clearUnmountPendingBatchSize ids. Otherwise it falls
     * back to per-row updates through attachLive on freshly re-resolved owner rows. It NEVER rewrites the whole
     * liveLinks table (no replaceLiveLinks): W8 showed that a pre-await replaceLiveLinks snapshot resurrects a
     * concurrently closed tab's link and drops a concurrently attached open tab's link, creating duplicate logical
     * nodes on the next sync. The fallback also skips rows whose owner vanished, whose native tab is no longer
     * confirmed alive, or whose mapping is actively closing, so clearing never resurrects a closed tab's link.
     */
    async #clearUnmountPendingFlags(nativeTabIds, context = 'live tabs') {
        if (!Array.isArray(nativeTabIds) || nativeTabIds.length === 0) return;
        // Deduplicate and validate target ids once so every chunk or per-row update addresses each row at most once.
        const targetIds = [];
        const seen = new Set();
        for (const nativeTabId of nativeTabIds) {
            if (!Number.isInteger(nativeTabId) || seen.has(nativeTabId)) continue;
            seen.add(nativeTabId);
            targetIds.push(nativeTabId);
        }
        if (targetIds.length === 0) return;
        if (typeof this.repository.clearUnmountPending === 'function') {
            for (let offset = 0; offset < targetIds.length; offset += clearUnmountPendingBatchSize) {
                const chunk = targetIds.slice(offset, offset + clearUnmountPendingBatchSize);
                try {
                    const receipt = await this.repository.clearUnmountPending(chunk);
                    // The integration repository returns a MutationReceipt object (never a bare promise), possibly with
                    // both durable and materialized promises; awaiting materialized via the optional guard handles both
                    // the receipt shape and mocks that return undefined.
                    if (receipt?.materialized) await receipt.materialized;
                } catch (error) {
                    // Isolate per-chunk failures so one failed chunk cannot prevent clearing the remaining chunks.
                    console.warn(`[LiveTabSync] failed to clear unmountPending for ${context}`, error);
                }
            }
            return;
        }
        if (typeof this.repository.attachLive !== 'function') return;
        // Fallback for repositories lacking clearUnmountPending: strictly per-row, never a whole-table write. Each
        // iteration resolves its owner and native tab alive state immediately before that row's attachLive, so all
        // await pauses between rows observe concurrent detachLive/attachLive commits made meanwhile.
        for (const nativeTabId of targetIds) {
            try {
                const logicalId = await this.#resolveCurrentLiveLinkOwner(nativeTabId);
                if (!logicalId) continue;
                // Never clear the replayable flag while an unmountLogicalIds call is actively closing/unmounting.
                if (this.#isMappingClosing(nativeTabId, [logicalId])) continue;
                // Only an open native tab may have its surviving-link flag cleared; confirmed absence must not be
                // written back through attachLive (that would resurrect a link for a closed tab).
                const located = await this.#locateNativeTab(nativeTabId);
                if (located.exists !== true || !located.tab) continue;
                // Re-check lifecycle and ownership after the liveness await immediately before the per-row write.
                if (this.#isMappingClosing(nativeTabId, [logicalId])) continue;
                const currentOwner = await this.#resolveCurrentLiveLinkOwner(nativeTabId);
                if (currentOwner !== logicalId) continue;
                // attachLive rewrites only this single nativeTabId row (third options argument requests
                // unmountPending:false on the integration repository; legacy two-argument implementations already
                // write unmountPending:false for this row and harmlessly ignore the extra argument).
                const attachReceipt = await this.repository.attachLive(this.#nativeSnapshot(located.tab), logicalId, {
                    unmountPending: false
                });
                if (attachReceipt?.materialized) await attachReceipt.materialized;
            } catch (error) {
                // Per-row error isolation: one failed row must not abort clearing the remaining target rows.
                console.warn(`[LiveTabSync] failed to clear unmountPending for ${context}`, error);
            }
        }
    }

    /**
     * Repairs a still-open native tab whose chrome.tabs.remove failed during unmountLogicalIds. Guards are already
     * released when this runs, so the shared guarded attach applies normally: a fresh native snapshot is attached
     * to the original logical record (only when that record still owns the native id or the link is missing), and
     * unmountPending is cleared so a later startup sync does not mistake the failure for an interrupted unmount.
     */
    async #repairFailedUnmountAttachment(logicalId, tab) {
        const tabId = tab?.id;
        if (tabId === undefined || tabId === null) return;
        try {
            // Another unmount may have started for this tab/logical id; leave its guards and marker untouched.
            if (this.#isMappingClosing(tabId, [logicalId])) return;
            const located = await this.#locateNativeTab(tabId);
            if (located.exists !== true || !located.tab) return;
            const mapped = this.repository.liveByNativeTabId.get(tabId);
            if (mapped !== undefined && mapped !== logicalId) return;
            const attachResult = await this.#guardedAttachLive(located.tab, logicalId, { allowMoveRefresh: true });
            if (!attachResult.ok && attachResult.reason === 'error') {
                console.warn('[LiveTabSync] failed to restore live link after failed unmount', tabId, attachResult.error);
            }
            if (!this.#isMappingClosing(tabId, [logicalId])) {
                await this.#clearUnmountPendingFlags([tabId], 'failed-unmount repair');
            }
        } catch (error) {
            console.warn('[LiveTabSync] failed to repair live link after failed unmount', tabId, error);
        }
    }

    /**
     * Clears unmountPending flags for persisted live links whose native tab survived an interrupted unmount.
     */
    async #clearUnmountPendingForSurvivingTabs(links, openNativeIds) {
        const pendingNativeIds = new Set();
        for (const link of links) {
            if (!link || link.unmountPending !== true || !Number.isInteger(link.nativeTabId)) continue;
            // Never clear the replayable unmount marker while an unmountLogicalIds call is actively checkpointing or
            // closing this tab: the marker must stay until tabs.remove completes or the unmount fails.
            if (this.closingTabIds.has(link.nativeTabId)) continue;
            if ((this.unmountingLogicalIds.get(link.logicalId) ?? 0) > 0) continue;
            if (openNativeIds) {
                if (openNativeIds.has(link.nativeTabId)) pendingNativeIds.add(link.nativeTabId);
            } else {
                const located = await this.#locateNativeTab(link.nativeTabId);
                if (located.exists === true) pendingNativeIds.add(link.nativeTabId);
            }
        }
        if (pendingNativeIds.size === 0) return;
        await this.#clearUnmountPendingFlags([...pendingNativeIds], 'surviving live tabs');
    }

    async #ensureSyncGroupMappingForMatchedTab(tab, sessionId, node) {
        const nativeGroupId = Number.isInteger(tab.groupId) ? tab.groupId : -1;
        if (nativeGroupId === -1) return;
        const windowId = tab.windowId;
        await this.#loadGroupLinksForWindow(windowId);
        const existing = this.#lookupGroupLinkSync(windowId, nativeGroupId);
        if (existing) {
            await this.#refreshLogicalGroupMetadata(windowId, nativeGroupId, existing);
            return;
        }
        // A restored native group carrying an already-live logical tab should bind to the logical node's existing
        // group container when possible instead of creating a second empty logical group node.
        if (node.containerId && node.containerId !== node.sessionId) {
            const container = await this.repository.getNode(node.containerId);
            if (container && container.kind === 'group') {
                this.#setGroupLink(windowId, nativeGroupId, container.logicalId);
                const linkReceipt = await this.repository.upsertNativeGroupLink({
                    windowId,
                    nativeGroupId,
                    sessionId,
                    logicalGroupId: container.logicalId,
                    updatedAt: this.clock()
                });
                if (linkReceipt?.materialized) await linkReceipt.materialized;
                return;
            }
        }
        await this.#ensureLogicalGroupForNative(windowId, nativeGroupId, sessionId, {
            refreshMeta: false,
            representativeTab: tab
        });
    }

    #selectRestartCandidate(tab, sessionId, windowId, candidatesByUrl, consumedCandidateIds) {
        const url = getTabUrl(tab);
        const list = candidatesByUrl.get(url) ?? [];
        let best = null;
        let bestScore = -Infinity;
        for (const link of list) {
            if (!link || consumedCandidateIds.has(link.nativeTabId)) continue;
            if (link.sessionId !== sessionId) continue;
            if (typeof link.logicalId !== 'string' || link.logicalId.length === 0) continue;
            let score = 0;
            if (link.windowId === windowId) score += 4;
            const linkGrouped = Number.isInteger(link.nativeGroupId) && link.nativeGroupId !== -1;
            const tabGrouped = Number.isInteger(tab.groupId) && tab.groupId !== -1;
            if (linkGrouped === tabGrouped) score += 2;
            if (linkGrouped && tabGrouped && link.nativeGroupId === tab.groupId) score += 2;
            const linkIndex = Number.isFinite(link.lastKnownIndex) ? link.lastKnownIndex : -1;
            const tabIndex = Number.isFinite(tab.index) ? tab.index : -1;
            if (linkIndex === tabIndex) score += 3;
            else if (linkIndex >= 0 && tabIndex >= 0) score += Math.max(-2, 1 - Math.abs(linkIndex - tabIndex));
            if (typeof link.lastKnownTitle === 'string' && tab.title && link.lastKnownTitle === tab.title) score += 1;
            if (score > bestScore || (score === bestScore && best && link.nativeTabId < best.nativeTabId)) {
                best = link;
                bestScore = score;
            }
        }
        return best;
    }

    async #importNativeTabDuringSync({ tabId, windowId, sessionId, consumedCandidateIds, candidatesByUrl, includeBridge, excludedNativeTabIds = null }) {
        const located = await this.#locateNativeTab(tabId);
        if (located.exists !== true || !located.tab) return 'skipped';
        const current = located.tab;
        this.#rememberNativeSnapshot(current);
        if (excludedNativeTabIds && excludedNativeTabIds.has(current.id)) return 'skipped';
        if (current.windowId !== windowId) return 'skipped';
        if (this.#isInternalTab(current, { includeBridge })) return 'skipped';
        // Existing native-id attachment wins (including one established by a concurrent tabs.onCreated owner ahead in the per-tab queue).
        // Never count an existing mapping as attached to this session unless its logical node actually belongs to it.
        const existingLogicalId = this.repository.liveByNativeTabId.get(tabId);
        if (existingLogicalId) {
            return this.#ensureExistingMappingInSession(current, existingLogicalId, sessionId);
        }

        const matched = this.#selectRestartCandidate(current, sessionId, windowId, candidatesByUrl, consumedCandidateIds);
        if (matched) {
            // Claim the persisted candidate synchronously so duplicate-URL matching stays one-to-one even across awaits.
            consumedCandidateIds.add(matched.nativeTabId);
            const logicalId = matched.logicalId;
            const node = await this.repository.getNode(logicalId);
            if (node && node.kind === 'tab' && node.sessionId === sessionId) {
                if (matched.nativeTabId !== tabId) {
                    // Old persisted link's native tab was confirmed closed before restart matching; the guarded detach
                    // re-verifies absence and exact logical ownership before removing it.
                    const detachResult = await this.#guardedDetachLive(matched.nativeTabId, { expectedLogicalId: logicalId });
                    if (!detachResult.ok && detachResult.reason === 'error') {
                        console.warn('[LiveTabSync] failed to detach persisted restart link', matched.nativeTabId, detachResult.error);
                    }
                }
                const latestUrl = getTabUrl(current) || node.url || '';
                const latestTitle = typeof current.title === 'string' && current.title.length > 0 ? current.title : (node.title ?? '');
                if (latestUrl !== node.url || latestTitle !== node.title) {
                    try {
                        const metadataReceipt = await this.repository.updateTabMetadata(logicalId, { url: latestUrl, title: latestTitle });
                        if (metadataReceipt?.materialized) await metadataReceipt.materialized;
                    } catch (error) {
                        console.warn('[LiveTabSync] failed to refresh metadata for reconciled restart tab', logicalId, error);
                    }
                }
                await this.#ensureSyncGroupMappingForMatchedTab(current, sessionId, node);
                const locatedLatest = await this.#locateNativeTab(tabId);
                const latest = locatedLatest.exists === true ? locatedLatest.tab : null;
                if (!latest) return 'skipped';
                this.#rememberNativeSnapshot(latest);
                // Guarded restart attach: re-reads fresh native facts and never attaches a closed or closing tab.
                const attachResult = await this.#guardedAttachLive(latest, logicalId, { allowMoveRefresh: false });
                if (!attachResult.ok) {
                    if (attachResult.reason === 'error') {
                        console.warn('[LiveTabSync] failed to attach reconciled restart tab', logicalId, attachResult.error);
                    }
                    return 'skipped';
                }
                return 'attached';
            }
            // Persisted link points at a missing logical node or a node owned by another session; clean the stale
            // link (its native tab was already confirmed closed) and fall through to creating a fresh node.
            // Best-effort guarded cleanup: absence and ownership are re-verified before detachLive.
            const staleDetachResult = await this.#guardedDetachLive(matched.nativeTabId, { expectedLogicalId: logicalId });
            if (!staleDetachResult.ok && staleDetachResult.reason === 'error') {
                console.warn('[LiveTabSync] failed to clean stale mismatched restart link', matched.nativeTabId, staleDetachResult.error);
            }
        }

        const lateMappedLogicalId = this.repository.liveByNativeTabId.get(tabId);
        if (lateMappedLogicalId) {
            return this.#ensureExistingMappingInSession(current, lateMappedLogicalId, sessionId);
        }
        await this.#createLogicalTabForNative(current, sessionId);
        return 'created';
    }

    /**
     * Imports a window's current native tabs into a session on startup or after binding. Internal helper/bridge
     * tabs are excluded unless options.includeBridge is set. Tabs are processed sequentially in native index order so
     * each newly created logical node becomes a live placement anchor for later tabs. Persisted live links whose
     * native ids changed across restart are reconciled one-to-one by URL with native order/group context scoring
     * using only the small session-scoped liveLinks index, never a scan over saved logical nodes.
     */
    async syncWindowToSession(windowId, sessionId, options = {}) {
        if (!Number.isSafeInteger(windowId)) throw new TypeError('windowId must be a safe integer');
        if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string');
        const includeBridge = options?.includeBridge === true;
        // options.excludeNativeTabIds excludes native tab IDs completely (before internal/bridge rules); it accepts Array or Set.
        const rawExcluded = options?.excludeNativeTabIds;
        const excludedNativeTabIds = new Set();
        if (rawExcluded instanceof Set || Array.isArray(rawExcluded)) {
            for (const id of rawExcluded) excludedNativeTabIds.add(id);
        } else if (rawExcluded && typeof rawExcluded[Symbol.iterator] === 'function') {
            for (const id of rawExcluded) excludedNativeTabIds.add(id);
        }
        let rawTabs = [];
        try {
            const result = await this.chrome.tabs.query({ windowId });
            rawTabs = Array.isArray(result) ? result : [];
        } catch (error) {
            console.warn('[LiveTabSync] failed to query native tabs for window sync', windowId, error);
            return { attached: 0, created: 0, skipped: 0 };
        }
        const orderedTabs = rawTabs
            .filter(tab => tab && tab.id !== undefined && tab.id !== null)
            .sort((left, right) => {
                const leftIndex = Number.isFinite(left.index) ? left.index : Number.MAX_SAFE_INTEGER;
                const rightIndex = Number.isFinite(right.index) ? right.index : Number.MAX_SAFE_INTEGER;
                return leftIndex - rightIndex || Number(left.id) - Number(right.id);
            });

        // One bounded query over all open native tabs builds the set of live native ids in the whole browser.
        // Persisted live links whose native tab still exists anywhere (including another window) must never be
        // re-matched to a new native tab in this window nor detached as stale.
        let allOpenNativeIds = null;
        try {
            if (this.chrome?.tabs && typeof this.chrome.tabs.query === 'function') {
                const allTabs = await this.chrome.tabs.query({});
                if (Array.isArray(allTabs)) {
                    allOpenNativeIds = new Set(allTabs
                        .filter(tab => tab && tab.id !== undefined && tab.id !== null)
                        .map(tab => tab.id));
                }
            }
        } catch (error) {
            console.warn('[LiveTabSync] failed to query all open native tabs for live-link protection', error);
        }

        const windowLinks = await this.repository.getLiveLinksForWindow(windowId).catch(error => {
            console.warn('[LiveTabSync] failed to read live links for window sync', windowId, error);
            return [];
        });
        // Bounded session-scoped read of the small liveLinks table through its bySessionId index.
        let persistedSessionLinks = [];
        const store = this.repository.store;
        if (store && typeof store.getAllByIndex === 'function') {
            try {
                const rows = await store.getAllByIndex('liveLinks', 'bySessionId', sessionId);
                persistedSessionLinks = Array.isArray(rows) ? rows : [];
            } catch (error) {
                console.warn('[LiveTabSync] failed to read session live links by index', sessionId, error);
            }
        } else if (store && typeof store.readAll === 'function') {
            try {
                const rows = await store.readAll('liveLinks');
                persistedSessionLinks = (Array.isArray(rows) ? rows : []).filter(link => link?.sessionId === sessionId);
            } catch (error) {
                console.warn('[LiveTabSync] failed to read live links for session', sessionId, error);
            }
        }
        const sessionLinkMap = new Map();
        for (const link of persistedSessionLinks) {
            if (link && Number.isInteger(link.nativeTabId)) sessionLinkMap.set(link.nativeTabId, link);
        }
        // Optimistic window links (possibly not materialized yet) take precedence for this window.
        for (const link of Array.isArray(windowLinks) ? windowLinks : []) {
            if (link && Number.isInteger(link.nativeTabId)) sessionLinkMap.set(link.nativeTabId, link);
        }
        // Startup/restart reconciliation: an interrupted unmount leaves unmountPending:true on live links whose
        // native tab may still exist; clear the flag and keep the link attached instead of dropping the logical record.
        await this.#clearUnmountPendingForSurvivingTabs([...sessionLinkMap.values()], allOpenNativeIds);
        const currentNativeIds = new Set(orderedTabs.map(tab => tab.id));
        const candidateLinks = [];
        for (const link of sessionLinkMap.values()) {
            if (link.sessionId !== sessionId) continue;
            if (currentNativeIds.has(link.nativeTabId)) continue;
            if (allOpenNativeIds) {
                if (allOpenNativeIds.has(link.nativeTabId)) continue;
            } else {
                // Without the global open-tab set, confirm closure per candidate; open or uncertain tabs are preserved.
                const located = await this.#locateNativeTab(link.nativeTabId);
                if (located.exists !== false) continue;
            }
            // Only confirmed-closed native tab ids enter restart matching; stale links for them are detached when
            // matched or in the cleanup pass below so they can never be reused.
            candidateLinks.push(link);
        }
        // Operation-local candidate map keyed by lastKnownUrl over at most M live links; no per-tab search over N logical nodes.
        const candidatesByUrl = new Map();
        for (const link of candidateLinks) {
            const url = typeof link.lastKnownUrl === 'string' ? link.lastKnownUrl : '';
            let list = candidatesByUrl.get(url);
            if (!list) {
                list = [];
                candidatesByUrl.set(url, list);
            }
            list.push(link);
        }

        const consumedCandidateIds = new Set();
        let attached = 0;
        let created = 0;
        let skipped = 0;
        for (const tab of orderedTabs) {
            if (excludedNativeTabIds.has(tab.id)) {
                skipped += 1;
                continue;
            }
            if (this.#isInternalTab(tab, { includeBridge })) {
                skipped += 1;
                continue;
            }
            this.#rememberNativeSnapshot(tab);
            let outcome = 'skipped';
            try {
                outcome = await this.#enqueueTabQueue(tab.id, () => this.#importNativeTabDuringSync({
                    tabId: tab.id,
                    windowId,
                    sessionId,
                    consumedCandidateIds,
                    candidatesByUrl,
                    includeBridge,
                    excludedNativeTabIds
                }));
            } catch (error) {
                console.warn('[LiveTabSync] window sync skipped native tab after error', tab.id, error);
                outcome = 'skipped';
            }
            if (outcome === 'attached') attached += 1;
            else if (outcome === 'created') created += 1;
            else skipped += 1;
        }

        // Unmatched persisted live links whose old native tab no longer exists anywhere become unmounted logical
        // records (their live association is removed); links for tabs still open in other windows are preserved.
        for (const link of candidateLinks) {
            if (consumedCandidateIds.has(link.nativeTabId)) continue;
            if (currentNativeIds.has(link.nativeTabId)) continue;
            let stillExists = true;
            if (allOpenNativeIds) {
                stillExists = allOpenNativeIds.has(link.nativeTabId);
            } else {
                const located = await this.#locateNativeTab(link.nativeTabId);
                stillExists = located.exists !== false;
            }
            if (stillExists) continue;
            // Guarded stale-link cleanup re-confirms native absence and exact logical ownership before detachLive.
            const detachResult = await this.#guardedDetachLive(link.nativeTabId, { expectedLogicalId: link.logicalId });
            if (!detachResult.ok && detachResult.reason === 'error') {
                console.warn('[LiveTabSync] stale live link cleanup failed after window sync', link.nativeTabId, detachResult.error);
            }
        }

        return { attached, created, skipped };
    }
}

export default LiveTabSync;

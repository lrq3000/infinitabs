import { RecencyStore, RecoveryStore } from './store.js';
import { MruService } from './service.js';

// Maximum batch size accepted by LogicalRepository.getNodesByIds; working-set fetches are always chunked to this bound.
const NODE_BATCH_SIZE = 500;

const isNonEmptyString = value => typeof value === 'string' && value.length > 0;
const cleanSessionName = value => String(value ?? '').replace(/ \[windowId:\d+\]$/, '');

// Chrome-specific effects live here; the stores, search and view do not own native tabs or logical placement.
export class MruChromeAdapter {
    constructor({
        chrome,
        repository = null,
        liveSync = null,
        sessionService = null,
        windowToSessionRef = null,
        getWindowSessionId = null,
        logger = console,
        clock = Date.now,
        initialize = null,
        recencyStore = null,
        recoveryStore = null,
        resolveBookmarkIdsToLogicalIds = null,
        resolveLogicalIdsForBookmarkIds = null,
        deferUnmappedLegacyVisits = false,
        getLogicalIdForNativeTab = null,
        focusOrMount = null,
        bindSession = null,
        unmountLogicalTab = null,
        deleteLogicalTab = null
    } = {}) {
        if (!chrome) throw new TypeError('MruChromeAdapter requires chrome');
        Object.assign(this, {
            chrome, repository, liveSync, sessionService, windowToSessionRef, getWindowSessionId, logger, initialize,
            getLogicalIdForNativeTab, focusOrMount, bindSession, unmountLogicalTab, deleteLogicalTab
        });
        this.recencyStore = recencyStore || new RecencyStore({
            storage: chrome.storage.local, clock, resolveBookmarkIdsToLogicalIds, resolveLogicalIdsForBookmarkIds, logger, deferUnmappedLegacyVisits
        });
        this.recoveryStore = recoveryStore || new RecoveryStore({ storage: chrome.storage.local, clock });
        this.service = new MruService({ recencyStore: this.recencyStore, recoveryStore: this.recoveryStore });
        this.internalWindows = new Set();
        this.privateWindows = new Set();
        this.activations = new Map();
        this.sessionActivations = new Map();
        this.windowUi = new Map();
        this.openQueue = Promise.resolve();
        this.commandQueue = Promise.resolve();
        this.popupWindowId = null;
        this.popupContext = null;
        this.popupStarting = false;
        this.loading = null;
        this.readyComplete = false;
        this.removedBeforeReady = new Set();
        this.started = false;
        // Small O(M) indexes derived from repository live maps / live links; never an O(N) logical-tab array.
        this.nativeToLogical = new Map();
        this.liveWindowsByLogical = new Map();
        this.liveTabIdsCache = new Map();
        this.pinnedLogicalIds = new Set();
        this.windowToSessionCache = {};
    }

    start() {
        // Register before waiting for initialization: MV3 can wake for any one of these events.
        if (this.started) return;
        this.started = true;
        this.chrome.windows.onFocusChanged?.addListener(windowId => {
            if (this.popupWindowId && windowId !== this.popupWindowId) this.run(this.dismissOnFocusLoss());
            if (windowId >= 0) this.run(this.observeCurrent(windowId));
        });
        // MRU deliberately owns no bookmark listeners: bookmark shadow reconciliation owns bookmark events, while
        // explicit logical deletion calls captureLogicalDeletion before repository.deleteNodes.
        this.chrome.commands?.onCommand.addListener((command, tab) => this.run(this.command(command, tab)));
    }

    run(promise) { promise.catch(error => { console.warn('InfiniTabs MRU:', error?.message || error); this.broadcast({ type: 'MRU_ERROR', error: error?.message || String(error) }); }); }
    broadcast(message = { type: 'MRU_UPDATED' }) { this.chrome.runtime.sendMessage(message).catch(() => {}); }
    isInternalTab(tab) {
        const prefix = this.chrome.runtime.getURL?.('mru/');
        return Boolean(prefix && [tab?.url, tab?.pendingUrl].some(url => url?.startsWith(prefix)));
    }

    isWorkspaceBridgeTab(tab) {
        const url = this.chrome.runtime.getURL?.('mru/popup.html?bridge=workspace');
        return Boolean(url && [tab?.url, tab?.pendingUrl].some(candidate => candidate?.split('#', 1)[0] === url));
    }

    /** Matches any internal popup bridge URL, including workspace bridges with extra parameters or a legacy bridge=1. */
    isBridgeTab(tab) {
        if (!tab) return false;
        if (this.isWorkspaceBridgeTab(tab)) return true;
        const popupPrefix = this.chrome.runtime.getURL?.('mru/popup.html?');
        if (!popupPrefix) return false;
        return [tab.url, tab.pendingUrl].some(candidate => {
            if (typeof candidate !== 'string') return false;
            const withoutHash = candidate.split('#', 1)[0];
            if (!withoutHash.startsWith(popupPrefix)) return false;
            return /(?:^|[?&])bridge=/.test(withoutHash.slice(withoutHash.indexOf('?') + 1));
        });
    }

    addBridgeProtection(tabIds) {
        for (const id of tabIds || []) {
            if (!Number.isSafeInteger(id)) continue;
            for (const owner of [this.liveSync, this.sessionService]) {
                try { owner?.addProtectedTabId?.(id); } catch (error) { this.logger?.warn?.('InfiniTabs MRU: bridge protection hook failed:', error?.message || error); }
            }
        }
    }

    releaseBridgeProtection(tabIds) {
        for (const id of tabIds || []) {
            if (!Number.isSafeInteger(id)) continue;
            for (const owner of [this.liveSync, this.sessionService]) {
                try { owner?.removeProtectedTabId?.(id); } catch (error) { this.logger?.warn?.('InfiniTabs MRU: bridge release hook failed:', error?.message || error); }
            }
        }
    }

    async #windowTabs(windowId) {
        if (!this.chrome.tabs || typeof this.chrome.tabs.query !== 'function') return null;
        try { return await this.chrome.tabs.query({ windowId }) || []; } catch { return null; }
    }

    isInternalWindowId(id) { return this.internalWindows.has(id); }

    async isInternalWindow(window) {
        if (window.incognito) this.privateWindows.add(window.id);
        if (this.internalWindows.has(window.id)) return true;
        const tabs = window.tabs || await this.chrome.tabs.query({ windowId: window.id }).catch(() => []);
        const internal = tabs.length > 0 && tabs.every(tab => this.isInternalTab(tab));
        // A bridge starts as an internal-only NORMAL window, then becomes a real session window after binding/mounting. Only switcher popup windows stay excluded by ID.
        if (internal && window.type === 'popup') this.internalWindows.add(window.id);
        return internal;
    }

    /** Returns the live window -> session map from whichever injected source Lane B1 supplied, always as a fresh object read. */
    async getWindowToSessionMap() {
        let map = null;
        if (typeof this.windowToSessionRef === 'function') map = await this.windowToSessionRef();
        else if (this.windowToSessionRef && typeof this.windowToSessionRef === 'object') map = this.windowToSessionRef;
        if (!map && this.sessionService) {
            if (typeof this.sessionService.getWindowToSessionMap === 'function') map = this.sessionService.getWindowToSessionMap();
            else if (this.sessionService.windowToSession) map = this.sessionService.windowToSession;
        }
        const result = map && typeof map === 'object' ? { ...map } : {};
        this.windowToSessionCache = result;
        return result;
    }

    async resolveWindowSessionId(windowId) {
        if (windowId === null || windowId === undefined) return null;
        if (typeof this.getWindowSessionId === 'function') {
            const value = await this.getWindowSessionId(Number(windowId));
            return value === undefined || value === null ? null : value;
        }
        if (this.sessionService && typeof this.sessionService.getWindowSession === 'function') {
            const value = this.sessionService.getWindowSession(Number(windowId));
            return value === undefined || value === null ? null : value;
        }
        const map = await this.getWindowToSessionMap();
        const value = map[String(windowId)] ?? map[windowId];
        return value === undefined || value === null ? null : value;
    }

    /** O(1) nativeTabId -> logicalId resolution using repository live maps, an injected callback, or the bounded snapshot index. */
    logicalIdForNative(tab) {
        if (!tab) return null;
        const map = this.repository?.liveByNativeTabId;
        if (map && typeof map.get === 'function') {
            // The repository's O(1) live map is authoritative when exposed; a missing entry means the native tab is not currently attached.
            const mapped = map.get(tab.id);
            return isNonEmptyString(mapped) ? mapped : null;
        }
        if (typeof this.getLogicalIdForNativeTab === 'function') {
            const mapped = this.getLogicalIdForNativeTab(tab.id);
            if (isNonEmptyString(mapped)) return mapped;
        }
        const cached = this.nativeToLogical.get(tab.id);
        return isNonEmptyString(cached) ? cached : null;
    }

    logicalForNative(tab) {
        const logicalId = this.logicalIdForNative(tab);
        return logicalId ? { logicalId } : null;
    }

    async ready() {
        if (!this.loading) this.loading = (async () => {
            if (typeof this.initialize === 'function') await this.initialize();
            await Promise.all([this.recencyStore.ready(), this.recoveryStore.ready()]);
            const windows = await this.chrome.windows.getAll({ populate: true });
            for (const window of windows) {
                if (await this.isInternalWindow(window) && window.type === 'popup') this.popupWindowId = window.id;
            }
            const saved = await this.chrome.storage.session?.get('mru.switcher');
            this.popupContext = saved?.['mru.switcher'] || null;
            if (this.popupContext && !this.popupWindowId) {
                // A cold worker with no live switcher window must purge stale persisted context instead of adopting an orphaned record.
                this.popupContext = null;
                await this.chrome.storage.session?.remove?.('mru.switcher')?.catch?.(() => {});
            }
            if (this.popupWindowId && this.popupContext) {
                const source = windows.find(window => window.id === this.popupContext.sourceWindowId);
                const sourceSessionId = source ? await this.resolveWindowSessionId(source.id) : null;
                if (!source || this.removedBeforeReady.has(source.id) || source.incognito || source.type !== 'normal' || sourceSessionId !== this.popupContext.sourceSessionId) await this.closeSwitcher();
            }
            await this.refreshWorkingSetCatalog();
            this.readyComplete = true;
            this.removedBeforeReady.clear();
        })().catch(error => { this.loading = null; throw error; });
        return this.loading;
    }

    async #getNode(logicalId) {
        if (!this.repository || typeof this.repository.getNode !== 'function') return null;
        return this.repository.getNode(logicalId);
    }

    async resolveLiveTabIdsForLogical(logicalId) {
        const map = this.repository?.liveByLogicalId;
        if (map && typeof map.get === 'function') {
            const set = map.get(logicalId);
            if (set && typeof set[Symbol.iterator] === 'function') return [...set];
            if (Array.isArray(set)) return [...set];
            return [];
        }
        if (this.repository && typeof this.repository.getLiveLinksForLogical === 'function') {
            const links = await this.repository.getLiveLinksForLogical(logicalId) || [];
            const ids = [];
            for (const link of links) {
                if (!link || !Number.isSafeInteger(link.nativeTabId)) continue;
                ids.push(link.nativeTabId);
                this.nativeToLogical.set(link.nativeTabId, logicalId);
                if (link.windowId !== undefined && link.windowId !== null) {
                    if (!this.liveWindowsByLogical.has(logicalId)) this.liveWindowsByLogical.set(logicalId, new Set());
                    this.liveWindowsByLogical.get(logicalId).add(Number(link.windowId));
                }
            }
            return ids;
        }
        const cached = this.liveTabIdsCache.get(logicalId);
        return cached && typeof cached[Symbol.iterator] === 'function' ? [...cached] : Array.isArray(cached) ? [...cached] : [];
    }

    async #loadSessionNames(nodes) {
        const names = new Map();
        const repo = this.repository;
        const sessionIds = new Set();
        for (const node of nodes.values()) {
            if (node && isNonEmptyString(node.sessionId)) sessionIds.add(node.sessionId);
        }
        if (sessionIds.size === 0) return names;
        // Resolve only the distinct session identities referenced by the bounded working set through primary-key
        // lookups; listing every saved session is O(T log T) and would couple catalog work to unrelated sessions.
        if (repo && typeof repo.getSession === 'function') {
            for (const sessionId of sessionIds) {
                let session = null;
                try {
                    session = await repo.getSession(sessionId);
                } catch (error) {
                    this.logger?.warn?.('InfiniTabs MRU: session metadata unavailable:', error?.message || error);
                }
                names.set(sessionId, cleanSessionName(session?.name ?? session?.title ?? ''));
            }
            return names;
        }
        // Compatibility fallback for repositories that only expose a full listSessions() method.
        if (repo && typeof repo.listSessions === 'function') {
            try {
                const sessions = await repo.listSessions() || [];
                for (const session of sessions) {
                    const id = session?.sessionId ?? session?.id;
                    if (isNonEmptyString(id) && sessionIds.has(id)) names.set(id, cleanSessionName(session.name ?? session.title ?? ''));
                }
            } catch (error) {
                this.logger?.warn?.('InfiniTabs MRU: session names unavailable:', error?.message || error);
            }
        }
        for (const sessionId of sessionIds) {
            if (!names.has(sessionId)) names.set(sessionId, '');
        }
        return names;
    }

    async #catalogEntryFromNode(node, { sessionNames = null, liveTabIds = null } = {}) {
        const names = sessionNames || await this.#loadSessionNames(new Map([[node.logicalId, node]]));
        const liveIds = liveTabIds || await this.resolveLiveTabIdsForLogical(node.logicalId);
        return {
            logicalId: node.logicalId,
            kind: node.kind || 'tab',
            sessionId: node.sessionId,
            title: node.title ?? '',
            url: node.url ?? '',
            sessionName: names.get(node.sessionId) ?? cleanSessionName(node.sessionName ?? ''),
            liveTabIds: liveIds,
            windowId: null,
            private: false,
            containerId: node.containerId ?? null
        };
    }

    /**
     * Bounded working-set refresh: recency visits + live working set for bound windows + active logical tab + pinned activation targets.
     * Never enumerates all logical nodes, never loads session tab arrays, and never reads a bookmark tree.
     */
    async refreshWorkingSetCatalog() {
        if (!this.repository) throw new Error('MRU requires a logical repository');
        await Promise.all([this.recencyStore.ready(), this.recoveryStore.ready()]);
        const repo = this.repository;
        const windowMap = await this.getWindowToSessionMap();
        const visits = this.recencyStore.entries();
        const ids = new Set(this.pinnedLogicalIds);
        for (const visit of visits) if (isNonEmptyString(visit.logicalId)) ids.add(visit.logicalId);

        const liveByLogical = new Map();
        const liveWindows = new Map();
        const nativeToLogical = new Map();
        const addLive = (logicalId, nativeTabId, windowId) => {
            if (!isNonEmptyString(logicalId)) return;
            ids.add(logicalId);
            if (Number.isSafeInteger(nativeTabId)) {
                if (!liveByLogical.has(logicalId)) liveByLogical.set(logicalId, new Set());
                liveByLogical.get(logicalId).add(nativeTabId);
                nativeToLogical.set(nativeTabId, logicalId);
            }
            if (windowId !== undefined && windowId !== null) {
                if (!liveWindows.has(logicalId)) liveWindows.set(logicalId, new Set());
                liveWindows.get(logicalId).add(Number(windowId));
            }
        };
        const addLiveSet = (logicalId, nativeSet) => {
            if (!isNonEmptyString(logicalId)) return;
            if (nativeSet && typeof nativeSet[Symbol.iterator] === 'function' && !Array.isArray(nativeSet)) {
                let any = false;
                for (const nativeTabId of nativeSet) { addLive(logicalId, nativeTabId, null); any = true; }
                if (!any) ids.add(logicalId);
            } else if (Array.isArray(nativeSet)) {
                for (const nativeTabId of nativeSet) addLive(logicalId, nativeTabId, null);
                if (!nativeSet.length) ids.add(logicalId);
            } else {
                ids.add(logicalId);
            }
        };
        const liveMapView = repo.liveByLogicalId;
        if (liveMapView && typeof liveMapView.keys === 'function') {
            for (const logicalId of liveMapView.keys()) addLiveSet(logicalId, liveMapView.get(logicalId));
        } else if (liveMapView && typeof liveMapView[Symbol.iterator] === 'function') {
            for (const [logicalId, nativeSet] of liveMapView) addLiveSet(logicalId, nativeSet);
        }
        const nativeMapView = repo.liveByNativeTabId;
        if (nativeMapView && typeof nativeMapView.keys === 'function') {
            for (const nativeTabId of nativeMapView.keys()) {
                const logicalId = nativeMapView.get(nativeTabId);
                if (isNonEmptyString(logicalId)) addLive(logicalId, nativeTabId, null);
            }
        }
        const boundWindowIds = Object.keys(windowMap).map(Number).filter(Number.isFinite);
        if (typeof repo.getLiveLinksForWindow === 'function') {
            for (const windowId of boundWindowIds) {
                try {
                    const links = await repo.getLiveLinksForWindow(windowId) || [];
                    for (const link of links) {
                        if (!link || !isNonEmptyString(link.logicalId)) continue;
                        addLive(link.logicalId, link.nativeTabId, link.windowId ?? windowId);
                    }
                } catch (error) {
                    this.logger?.warn?.('InfiniTabs MRU: live links unavailable:', error?.message || error);
                }
            }
        }
        if (this.chrome.tabs && typeof this.chrome.tabs.query === 'function') {
            try {
                const activeTabs = await this.chrome.tabs.query({ active: true }) || [];
                for (const tab of activeTabs) {
                    if (!tab || this.isInternalTab(tab)) continue;
                    const logicalId = this.logicalIdForNative(tab) || nativeToLogical.get(tab.id);
                    if (isNonEmptyString(logicalId)) addLive(logicalId, tab.id, tab.windowId);
                }
            } catch (error) {
                this.logger?.warn?.('InfiniTabs MRU: active tab lookup unavailable:', error?.message || error);
            }
        }

        const requested = [...ids].filter(isNonEmptyString);
        const nodes = new Map();
        for (let offset = 0; offset < requested.length; offset += NODE_BATCH_SIZE) {
            const chunk = requested.slice(offset, offset + NODE_BATCH_SIZE);
            let records = [];
            if (typeof repo.getNodesByIds === 'function') records = await repo.getNodesByIds(chunk) || [];
            else if (typeof repo.getNode === 'function') records = (await Promise.all(chunk.map(id => repo.getNode(id).catch(() => null)))).filter(Boolean);
            for (const record of records) {
                if (record && isNonEmptyString(record.logicalId) && record.kind !== 'group') nodes.set(record.logicalId, record);
            }
        }
        // A bounded fetch omission is not proof of deletion. Only an explicit repository.getNode(logicalId) === null forgets a visit.
        const missingVisits = [];
        for (const visit of visits) {
            const logicalId = visit.logicalId;
            if (nodes.has(logicalId)) continue;
            if (!repo || typeof repo.getNode !== 'function') continue;
            try {
                const record = await repo.getNode(logicalId);
                if (record === null) missingVisits.push(logicalId);
                else if (record && isNonEmptyString(record.logicalId) && record.kind !== 'group') nodes.set(record.logicalId, record);
            } catch (error) {
                this.logger?.warn?.('InfiniTabs MRU: visit node lookup failed:', error?.message || error);
            }
        }
        if (missingVisits.length) await this.recencyStore.forget(missingVisits);

        const sessionNames = await this.#loadSessionNames(nodes);
        const privateSessions = new Set();
        for (const [windowId, sessionId] of Object.entries(windowMap)) {
            if (this.privateWindows.has(Number(windowId)) && isNonEmptyString(sessionId)) privateSessions.add(sessionId);
        }
        const entries = [];
        for (const [logicalId, node] of nodes) {
            let liveIds;
            if (liveByLogical.has(logicalId)) liveIds = [...liveByLogical.get(logicalId)];
            else if (liveMapView && typeof liveMapView.get === 'function') {
                const set = liveMapView.get(logicalId);
                liveIds = set && typeof set[Symbol.iterator] === 'function' ? [...set] : Array.isArray(set) ? [...set] : [];
            } else {
                liveIds = await this.resolveLiveTabIdsForLogical(logicalId);
            }
            const windowsForLogical = liveWindows.get(logicalId);
            const windowIds = windowsForLogical ? [...windowsForLogical] : [];
            entries.push({
                logicalId: node.logicalId,
                kind: node.kind || 'tab',
                sessionId: node.sessionId,
                title: node.title ?? '',
                url: node.url ?? '',
                sessionName: sessionNames.get(node.sessionId) ?? '',
                liveTabIds: liveIds,
                windowId: windowIds.length ? Math.min(...windowIds) : null,
                private: privateSessions.has(node.sessionId) || windowIds.some(id => this.privateWindows.has(id)),
                containerId: node.containerId ?? null
            });
        }
        this.service.setCatalog(entries);
        this.nativeToLogical = nativeToLogical;
        this.liveWindowsByLogical = liveWindows;
        this.liveTabIdsCache = liveByLogical;
        this.windowToSessionCache = windowMap;
        this.syncLiveCatalog();
    }

    // Thin compatibility alias used by existing callers/tests; the bounded working-set refresh is the single implementation.
    async refreshCatalog() { return this.refreshWorkingSetCatalog(); }

    syncLiveCatalog() {
        const liveMapView = this.repository?.liveByLogicalId;
        const hasLiveMap = Boolean(liveMapView && typeof liveMapView.get === 'function');
        const windowMap = this.windowToSessionCache || {};
        const privateSessions = new Set();
        for (const [windowId, sessionId] of Object.entries(windowMap)) if (this.privateWindows.has(Number(windowId)) && isNonEmptyString(sessionId)) privateSessions.add(sessionId);
        const nextNativeToLogical = new Map();
        const nativeMapView = this.repository?.liveByNativeTabId;
        if (nativeMapView && typeof nativeMapView.keys === 'function') {
            for (const nativeTabId of nativeMapView.keys()) {
                const logicalId = nativeMapView.get(nativeTabId);
                if (isNonEmptyString(logicalId)) nextNativeToLogical.set(nativeTabId, logicalId);
            }
        }
        for (const candidate of this.service.catalog.values()) {
            if (hasLiveMap) {
                const set = liveMapView.get(candidate.logicalId);
                candidate.liveTabIds = set && typeof set[Symbol.iterator] === 'function' ? [...set] : Array.isArray(set) ? [...set] : [];
            }
            if (!Array.isArray(candidate.liveTabIds)) candidate.liveTabIds = [];
            for (const nativeTabId of candidate.liveTabIds) nextNativeToLogical.set(nativeTabId, candidate.logicalId);
            const windowsForLogical = this.liveWindowsByLogical?.get(candidate.logicalId);
            candidate.private = Boolean(privateSessions.has(candidate.sessionId) || (windowsForLogical && [...windowsForLogical].some(id => this.privateWindows.has(id))));
        }
        this.nativeToLogical = nextNativeToLogical;
    }

    scheduleRefresh() {
        clearTimeout(this.refreshTimer);
        // No bookmark listeners schedule refreshes anymore; explicit lifecycle callers may still request a debounced update.
        this.refreshTimer = setTimeout(() => this.run((async () => { await this.ready(); await this.refreshWorkingSetCatalog(); this.broadcast(); })()), 20);
    }

    async observeCurrent(windowId) {
        // Older test doubles do not implement focus. Do not infer viewing from tab.active alone: every background window has an active tab too.
        if (!this.chrome.windows.get || this.internalWindows.has(windowId)) return;
        await this.ready();
        const window = await this.chrome.windows.get(windowId).catch(() => null);
        if (!window?.focused || window.incognito || window.type !== 'normal' || this.internalWindows.has(windowId)) return;
        const [tab] = await this.chrome.tabs.query({ windowId, active: true });
        if (!tab || this.isInternalTab(tab)) return;
        const logicalId = this.logicalIdForNative(tab);
        if (!logicalId) return;
        if (!this.service.catalog.has(logicalId)) {
            await this.refreshWorkingSetCatalog();
            if (!this.service.catalog.has(logicalId)) return;
        }
        await this.service.observeView({ logicalId, isFocused: true });
        this.broadcast();
    }

    stateChanged(windowId, sessionId) {
        if (this.popupContext?.sourceWindowId === windowId && this.popupContext.sourceSessionId !== sessionId) this.run(this.closeSwitcher());
        this.run(this.observeCurrent(windowId));
        this.broadcast();
    }

    /**
     * LiveTabSync activation hook. Confirms the logical node still exists (never recreates recency for a deleted node),
     * updates one catalog entry in O(1), and records the visit touch without scanning all logical tabs.
     */
    async observeLogicalVisit(logicalId, windowId = null) {
        if (!isNonEmptyString(logicalId)) return;
        await Promise.all([this.recencyStore.ready(), this.recoveryStore.ready()]);
        if (windowId !== null && windowId !== undefined) {
            const numericWindowId = Number(windowId);
            if (Number.isFinite(numericWindowId) && this.privateWindows.has(numericWindowId)) return;
            if (this.chrome.windows?.get) {
                try {
                    const window = await this.chrome.windows.get(numericWindowId);
                    if (window?.incognito) {
                        this.privateWindows.add(numericWindowId);
                        return;
                    }
                } catch { /* Window may already be gone; repository node validation remains authoritative. */ }
            }
        }
        let node = null;
        if (this.repository && typeof this.repository.getNode === 'function') {
            try { node = await this.repository.getNode(logicalId); }
            catch (error) { this.logger?.warn?.('InfiniTabs MRU: visit node validation failed:', error?.message || error); return; }
            if (!node || node.kind === 'group') return;
        }
        const existing = this.service.catalog.get(logicalId);
        if (!existing && !node) return;
        let entry = existing;
        if (node) {
            const base = existing || await this.#catalogEntryFromNode(node);
            entry = {
                ...base,
                logicalId: node.logicalId,
                kind: node.kind || 'tab',
                sessionId: node.sessionId,
                title: node.title ?? '',
                url: node.url ?? '',
                containerId: node.containerId ?? null
            };
            if (!existing || existing.sessionId !== node.sessionId) {
                const names = await this.#loadSessionNames(new Map([[node.logicalId, node]]));
                entry.sessionName = names.get(node.sessionId) ?? '';
            }
            const liveIds = await this.resolveLiveTabIdsForLogical(logicalId);
            if (liveIds.length || !existing) entry.liveTabIds = liveIds;
            this.service.upsertCatalogTab(entry);
        }
        await this.service.observeView({ logicalId, isFocused: true });
        this.broadcast();
    }

    async onTabVisited(logicalId, windowId = null) { return this.observeLogicalVisit(logicalId, windowId); }

    /**
     * Explicit logical deletion recovery capture. The consent receipt is captured before the first await so enabling
     * recovery while a deletion is already pending can never authorize retention of that tab.
     */
    async captureLogicalDeletion(nodesOrSnapshots, { consent = null } = {}) {
        const receipt = consent ?? this.recoveryStore.consentAtReceipt();
        const snapshots = Array.isArray(nodesOrSnapshots) ? nodesOrSnapshots : [nodesOrSnapshots];
        const capturedRecords = [];
        // Resolve captured consent at receipt time before touching recency hydration or repository node metadata:
        // deletion is the hot path and recovery is off by default, so disabled/stale consent must return immediately.
        const resolvedConsent = await this.recoveryStore.authorizeCapture(receipt);
        if (!resolvedConsent) return capturedRecords;
        await this.recencyStore.ready();
        // Awaiting hydration may race an opt-out/opt-in epoch; re-check before reading any visit or node record.
        if (!this.recoveryStore.permits(resolvedConsent)) return capturedRecords;
        for (const input of snapshots) {
            if (!this.recoveryStore.permits(resolvedConsent)) return capturedRecords;
            if (!input || typeof input !== 'object' || input.kind === 'group') continue;
            const snapshot = { ...input };
            const logicalId = isNonEmptyString(snapshot.logicalId) ? snapshot.logicalId : null;
            // Callers may pass only a logicalId; fill missing display/scope metadata from the canonical node before it is deleted.
            if (logicalId && (typeof snapshot.url !== 'string' || !snapshot.url.length || snapshot.title === undefined || (snapshot.sourceSessionId ?? snapshot.sessionId) === undefined) && this.repository && typeof this.repository.getNode === 'function') {
                try {
                    const node = await this.repository.getNode(logicalId);
                    if (node && node.kind !== 'group') {
                        snapshot.title ??= node.title ?? '';
                        if (typeof snapshot.url !== 'string' || !snapshot.url.length) snapshot.url = node.url;
                        if (snapshot.sourceSessionId === undefined && snapshot.sessionId === undefined) snapshot.sessionId = node.sessionId;
                    }
                } catch (error) {
                    this.logger?.warn?.('InfiniTabs MRU: recovery snapshot lookup failed:', error?.message || error);
                }
                if (!this.recoveryStore.permits(resolvedConsent)) return capturedRecords;
            }
            if (typeof snapshot.url !== 'string' || snapshot.url.length === 0) continue;
            const sourceSessionId = snapshot.sourceSessionId ?? snapshot.sessionId ?? null;
            // O(1) single-visit lookup replaces copying/reversing all H recency rows into a Map for every deletion.
            const lastViewedAt = snapshot.lastViewedAt ?? this.recencyStore.lastViewedAt(logicalId) ?? this.recencyStore.clock();
            const record = await this.recoveryStore.capture({
                title: snapshot.title ?? snapshot.name ?? '',
                url: snapshot.url,
                sourceSessionId,
                lastViewedAt,
                logicalId
            }, resolvedConsent);
            if (record) capturedRecords.push(record);
        }
        return capturedRecords;
    }

    /** Removes exact recovery records captured by a caller whose deletion was rejected before any logical mutation. */
    async discardCapturedRecoveryEntries(records) {
        const entries = Array.isArray(records) ? records : [];
        const seen = new Set();
        for (const entry of entries) {
            const recoveryId = entry?.recoveryId;
            if (typeof recoveryId !== 'string' || recoveryId.length === 0 || seen.has(recoveryId)) continue;
            seen.add(recoveryId);
            try {
                await this.recoveryStore.remove(recoveryId);
            } catch (error) {
                this.logger?.warn?.('InfiniTabs MRU: failed to remove rolled-back recovery entry:', error?.message || error);
            }
        }
    }

    async context(sourceWindowId) {
        await this.ready();
        const window = await this.chrome.windows.get(Number(sourceWindowId), { populate: true });
        this.assertNormalWindow(window);
        const sourceSessionId = await this.resolveWindowSessionId(window.id);
        window.tabs ||= await this.chrome.tabs.query({ windowId: window.id });
        // A bound normal workspace bridge is a valid MRU SOURCE before any saved tab mounts. Keep it classified as internal for creation/import listeners; popup switchers and unbound bridges must remain excluded.
        const workspaceSource = Boolean(sourceSessionId) && window.tabs.every(tab => this.isWorkspaceBridgeTab(tab));
        if (await this.isInternalWindow(window) && !workspaceSource) throw new Error('Choose a browsing window first');
        if (!sourceSessionId) throw new Error('Source session is no longer available');
        const key = `mru.window.${window.id}`;
        const stored = await this.chrome.storage.session?.get(key);
        const liveOnly = stored?.[key]?.liveOnly ?? this.windowUi.get(window.id)?.liveOnly ?? false;
        const [active] = await this.chrome.tabs.query({ windowId: window.id, active: true });
        return { sourceWindowId: window.id, sourceSessionId, liveOnly, currentLogicalId: active ? this.logicalIdForNative(active) : null };
    }

    assertNormalWindow(window) {
        if (!window) throw new Error('The browser window is no longer available');
        if (window.incognito) throw new Error('MRU is unavailable in private windows');
        if (window.type !== 'normal') throw new Error('MRU supports normal browser windows only');
    }

    openSwitcher(request) {
        // Windows.create resolves after lifecycle events; queue requests so rapid shortcuts cannot both observe a missing popup and create duplicate windows.
        const operation = this.openQueue.then(() => this.openSwitcherNow(request));
        this.openQueue = operation.catch(() => {});
        return operation;
    }

    async openingGesture() {
        const commands = await this.chrome.commands.getAll();
        return { id: crypto.randomUUID(), shortcut: commands.find(command => command.name === 'open-mru-switcher')?.shortcut || '', sequence: 0 };
    }

    async openSwitcherNow({ sourceWindowId, keyboard = false }) {
        const context = await this.context(sourceWindowId);
        context.gesture = keyboard ? await this.openingGesture() : null;
        this.popupContext = context;
        await this.chrome.storage.session?.set({ 'mru.switcher': context });
        if (this.popupWindowId) {
            try {
                await this.chrome.windows.update(this.popupWindowId, { focused: true });
                this.broadcast({ type: 'MRU_CONTEXT', context });
                return;
            } catch { this.internalWindows.delete(this.popupWindowId); this.popupWindowId = null; }
        }
        // Put initial gesture metadata in the URL so the popup can listen for release before its first worker/storage round trip. Sequence snapshots recover repeats delivered before its script starts.
        const parameters = new URLSearchParams({ sourceWindowId: String(context.sourceWindowId) });
        if (context.gesture) { parameters.set('gestureId', context.gesture.id); parameters.set('shortcut', context.gesture.shortcut); }
        this.popupStarting = true;
        const window = await this.chrome.windows.create({ url: this.chrome.runtime.getURL(`mru/popup.html?${parameters}`), type: 'popup', width: 540, height: 530, focused: true });
        this.popupWindowId = window.id;
        this.internalWindows.add(window.id);
    }

    async closeSwitcher() {
        const id = Number.isSafeInteger(this.popupWindowId) ? this.popupWindowId : null;
        this.popupWindowId = null; this.popupContext = null;
        // Start native removal immediately; slow persistence must not keep the UI visible. Both operations are initiated in this turn before a newer popup can persist its context; a missing popup window still clears the persisted context without calling windows.remove with an invalid id.
        const removeWindow = id === null ? Promise.resolve() : Promise.resolve(this.chrome.windows.remove(id)).catch(() => {});
        const removeContext = this.chrome.storage.session?.remove
            ? Promise.resolve(this.chrome.storage.session.remove('mru.switcher')).catch(() => {})
            : Promise.resolve();
        await Promise.all([removeWindow, removeContext]);
    }

    async dismissOnFocusLoss() {
        const id = this.popupWindowId;
        const context = this.popupContext;
        const focused = await this.chrome.windows.getLastFocused();
        // Native focus is a second signal when a document's focus is emulated. Recheck current ownership/focus so transient NONE events and a newer popup/retarget cannot close the wrong UI.
        if (this.popupWindowId !== id || this.popupContext !== context || (focused.id === id && focused.focused)) return;
        await this.closeSwitcher();
    }

    windowRemoved(id) {
        // The source relationship may not be hydrated when this is the first MV3 wake event. Retain only pre-readiness removals, then validate/discard them when context is loaded.
        if (!this.readyComplete) this.removedBeforeReady.add(id);
        const internal = this.internalWindows.delete(id);
        this.privateWindows.delete(id); this.windowUi.delete(id);
        if (id === this.popupWindowId) { this.popupWindowId = null; this.popupContext = null; }
        if (this.popupContext?.sourceWindowId === id) this.run(this.closeSwitcher());
        return internal;
    }

    async activate(request) {
        await this.validateSource(request);
        if (!this.activations.has(request.key)) {
            const operation = this.activateTarget(request).finally(() => this.activations.delete(request.key));
            this.activations.set(request.key, operation);
        }
        return this.activations.get(request.key);
    }

    async activateTarget(request) {
        await this.refreshWorkingSetCatalog();
        await this.validateSource(request);
        if (request.key?.startsWith('deleted:')) return this.restoreDeleted({ ...request, recoveryId: request.key.slice(8) });
        if (!request.key?.startsWith('tab:')) throw new Error('Recovery entry is not available');
        const logicalId = request.key.slice(4);
        const node = await this.#getNode(logicalId);
        if (!node || node.kind === 'group') throw new Error('This logical tab no longer exists');
        let candidate = this.service.catalog.get(logicalId);
        let pinned = false;
        if (!candidate) {
            // Restored/newly created or out-of-working-set valid nodes can still be activated by explicit logicalId; pin only for this activation.
            candidate = await this.#catalogEntryFromNode(node);
            this.service.upsertCatalogTab(candidate);
            this.pinnedLogicalIds.add(logicalId);
            pinned = true;
        }
        // Target-key deduplication is insufficient when DIFFERENT tabs share an unopened session. Serialize discovery/binding/mounting per session; unrelated sessions and native window events remain independent.
        const sessionId = node.sessionId;
        const previous = this.sessionActivations.get(sessionId) || Promise.resolve();
        const operation = previous.catch(() => {}).then(() => this.activateInSession(request, logicalId, sessionId));
        this.sessionActivations.set(sessionId, operation);
        try { return await operation; }
        finally {
            if (this.sessionActivations.get(sessionId) === operation) this.sessionActivations.delete(sessionId);
            if (pinned) this.pinnedLogicalIds.delete(logicalId);
        }
    }

    async activateInSession(request, logicalId, sessionId) {
        await this.refreshWorkingSetCatalog();
        await this.validateSource(request);
        let candidate = this.service.catalog.get(logicalId);
        if (!candidate || candidate.sessionId !== sessionId) {
            const latest = await this.#getNode(logicalId);
            if (!latest || latest.kind === 'group' || latest.sessionId !== sessionId) throw new Error('The logical tab moved or was deleted; refresh and try again');
            candidate = await this.#catalogEntryFromNode(latest);
            this.service.upsertCatalogTab(candidate);
        }
        if (await this.focusMountedCandidate(candidate, request)) return { success: true };
        const windowMap = await this.getWindowToSessionMap();
        // Persisted window IDs can outlive a browser window/restart. Validate against one native inventory instead of trusting the first historical binding or creating duplicates when a later binding is still alive.
        const nativeWindows = new Map((await this.chrome.windows.getAll()).map(window => [window.id, window]));
        let windowId = null;
        for (const key of Object.keys(windowMap)) {
            const id = Number(key);
            if (windowMap[key] === candidate.sessionId && nativeWindows.has(id)) { windowId = id; break; }
        }
        let createdWindowId = null;
        let createdBridgeIds = [];
        if (windowId === null) {
            // The internal bridge URL identifies the new window from its FIRST event, before windows.create resolves. Binding imports no bridge bookmark and never suppresses unrelated windows.
            const window = await this.chrome.windows.create({ url: this.chrome.runtime.getURL('mru/popup.html?bridge=workspace'), type: 'normal', focused: false });
            windowId = window.id;
            createdWindowId = windowId;
            const windowTabs = window.tabs || await this.#windowTabs(windowId) || [];
            createdBridgeIds = windowTabs.filter(tab => this.isBridgeTab(tab) || this.isInternalTab(tab)).map(tab => tab.id);
            this.addBridgeProtection(createdBridgeIds);
            try {
                await this.bindWindowSession(windowId, candidate.sessionId);
            } catch (error) {
                await this.cleanupFailedCreatedWindow(createdWindowId, createdBridgeIds);
                throw error;
            }
        }
        try {
            const window = await this.chrome.windows.get(windowId);
            this.assertNormalWindow(window);
            await this.validateSource(request);
            // Reacquire canonical identity after binding: logical IDs are stable, but the target may have been deleted or moved to another session in the meantime.
            const node = await this.#getNode(logicalId);
            if (!node || node.kind === 'group' || node.sessionId !== sessionId) throw new Error('This logical tab is no longer available');
            const mountResult = await this.focusOrMountLogical(windowId, logicalId);
            let native = null;
            if (mountResult && Number.isSafeInteger(mountResult.tabId)) native = await this.chrome.tabs.get(mountResult.tabId).catch(() => null);
            if (!native) {
                const liveIds = await this.resolveLiveTabIdsForLogical(logicalId);
                for (const tabId of liveIds) {
                    native = await this.chrome.tabs.get(tabId).catch(() => null);
                    if (native) break;
                }
            }
            if (!native) throw new Error('Tab could not be mounted; retry from its session');
            // Chrome tabs.create({active:true}) selects within a window but does not focus an unfocused window. The existing helper supplies focus only in its already-mounted branch.
            const destinationWindowId = native.windowId ?? windowId;
            await this.chrome.windows.update(destinationWindowId, { focused: true });
            if (createdWindowId !== null && destinationWindowId !== createdWindowId) {
                // focusOrMount resolved to a projection in another window; the freshly bound bridge window has no target and must not remain bridge-only.
                await this.cleanupFailedCreatedWindow(createdWindowId, createdBridgeIds);
            }
            // Close any bridge tabs currently in the destination window, including orphaned bridges left by an earlier failed activation or retry where this call captured no bridgeIds.
            await this.closeBridgeTabsSafely(destinationWindowId, destinationWindowId === createdWindowId ? createdBridgeIds : []);
            await this.observeCurrent(destinationWindowId);
            return { success: true };
        } catch (error) {
            if (createdWindowId !== null) await this.cleanupFailedCreatedWindow(createdWindowId, createdBridgeIds);
            throw error;
        }
    }

    async bindWindowSession(windowId, sessionId) {
        if (typeof this.bindSession === 'function') return this.bindSession(windowId, sessionId);
        if (this.sessionService && typeof this.sessionService.bindWindowToSession === 'function') return this.sessionService.bindWindowToSession(windowId, sessionId);
        throw new Error('Session binding is not available');
    }

    async focusOrMountLogical(windowId, logicalId) {
        if (typeof this.focusOrMount === 'function') return this.focusOrMount(windowId, logicalId);
        if (this.liveSync && typeof this.liveSync.focusOrMountLogicalTab === 'function') return this.liveSync.focusOrMountLogicalTab(windowId, logicalId);
        throw new Error('Logical tab focusing is not available');
    }

    async cleanupFailedCreatedWindow(windowId, bridgeTabIds = []) {
        const tabs = await this.#windowTabs(windowId);
        if (tabs === null) return;
        const extra = new Set(bridgeTabIds.filter(Number.isSafeInteger));
        const bridgeIds = new Set();
        for (const tab of tabs) {
            if (this.isBridgeTab(tab) || (extra.has(tab.id) && this.isInternalTab(tab))) bridgeIds.add(tab.id);
        }
        const remaining = tabs.filter(tab => !bridgeIds.has(tab.id));
        if (remaining.length === 0) {
            // The just-created window contains only bridge/internal tabs (and no mounted target): close the whole window atomically and release protection so no empty bridge-only window remains.
            const ids = [...bridgeIds];
            try { await this.chrome.windows.remove(windowId); }
            catch (error) { console.warn('InfiniTabs MRU:', error?.message || error); }
            finally { this.releaseBridgeProtection(ids); }
            return;
        }
        // A non-internal tab survives (for example a partially mounted target): keep the window alive and close only its bridge tabs.
        await this.closeBridgeTabsSafely(windowId, [...bridgeIds]);
    }

    async closeBridgeTabsSafely(windowId, extraTabIds = []) {
        const tabs = await this.#windowTabs(windowId);
        if (tabs === null) return false;
        const extra = new Set((extraTabIds || []).filter(Number.isSafeInteger));
        const bridgeIds = tabs
            .filter(tab => this.isBridgeTab(tab) || (extra.has(tab.id) && this.isInternalTab(tab)))
            .map(tab => tab.id);
        if (!bridgeIds.length) return true;
        const closing = new Set(bridgeIds);
        const remaining = tabs.filter(tab => !closing.has(tab.id));
        // Never close the last native tab of a window: Chrome would destroy the window before the mounted target can be used.
        if (!remaining.length) return false;
        try {
            await this.chrome.tabs.remove(bridgeIds);
            this.releaseBridgeProtection(bridgeIds);
            return true;
        } catch (error) {
            console.warn('InfiniTabs MRU:', error?.message || error);
            return false;
        }
    }

    async focusMountedCandidate(candidate, request) {
        const seen = new Set();
        for (const tabId of candidate.liveTabIds || []) {
            if (seen.has(tabId)) continue;
            seen.add(tabId);
            const native = await this.chrome.tabs.get(tabId).catch(() => null);
            if (!native || this.logicalIdForNative(native) !== candidate.logicalId) continue;
            const window = await this.chrome.windows.get(native.windowId);
            this.assertNormalWindow(window);
            await this.validateSource(request);
            // An external logical move may have changed canonical ownership without relocating its existing native projection. Focus that projection, never create a duplicate just because the destination's loaded model was stale.
            await this.chrome.tabs.update(tabId, { active: true });
            await this.chrome.windows.update(native.windowId, { focused: true });
            await this.observeCurrent(native.windowId);
            return true;
        }
        return false;
    }

    async validateSource(request) {
        const context = await this.context(request.sourceWindowId);
        if (request.sourceSessionId !== context.sourceSessionId) throw new Error('Source session changed; reopen the switcher');
        return context;
    }

    async #mountedNativeIds(logicalId) {
        return this.resolveLiveTabIdsForLogical(logicalId);
    }

    async #defaultUnmountLogicalTab(windowId, logicalId) {
        if (this.liveSync && typeof this.liveSync.unmountLogicalIds === 'function') {
            const result = await this.liveSync.unmountLogicalIds([logicalId]);
            if (result?.failedIds?.includes?.(logicalId)) throw new Error('The logical tab could not be unmounted');
            return;
        }
        const liveIds = await this.#mountedNativeIds(logicalId);
        if (liveIds.length) {
            await this.chrome.tabs.remove(liveIds).catch(error => console.warn('InfiniTabs MRU:', error?.message || error));
            for (const nativeTabId of liveIds) {
                try { await this.repository?.detachLive?.(nativeTabId, { expectedLogicalId: logicalId }); } catch { /* Best-effort fallback when LiveTabSync is absent. */ }
            }
        }
    }

    async #defaultDeleteLogicalTab(windowId, logicalId, { consent = undefined, node = null } = {}) {
        const receipt = consent === undefined || consent === null ? this.recoveryStore.consentAtReceipt() : consent;
        const current = node || await this.#getNode(logicalId);
        if (current) {
            await this.captureLogicalDeletion([{
                logicalId,
                title: current.title ?? '',
                url: current.url ?? '',
                sessionId: current.sessionId ?? null,
                sourceSessionId: current.sessionId ?? null
            }], { consent: receipt });
        }
        const liveIds = await this.#mountedNativeIds(logicalId);
        if (liveIds.length) {
            if (this.liveSync && typeof this.liveSync.unmountLogicalIds === 'function') {
                try { await this.liveSync.unmountLogicalIds([logicalId]); }
                catch (error) { console.warn('InfiniTabs MRU:', error?.message || error); }
            } else {
                try { await this.chrome.tabs.remove(liveIds); }
                catch (error) { console.warn('InfiniTabs MRU:', error?.message || error); }
                for (const nativeTabId of liveIds) {
                    try { await this.repository?.detachLive?.(nativeTabId, { expectedLogicalId: logicalId }); } catch { /* Best-effort fallback when LiveTabSync is absent. */ }
                }
            }
        }
        if (!this.repository || typeof this.repository.deleteNodes !== 'function') throw new Error('Logical deletion is not available');
        const deleteReceipt = await this.repository.deleteNodes([logicalId]);
        if (deleteReceipt && typeof deleteReceipt === 'object' && deleteReceipt.materialized && typeof deleteReceipt.materialized.then === 'function') {
            try { await deleteReceipt.materialized; } catch { /* Optimistic optimistic state is already authoritative; materialization failures remain observable in repository diagnostics. */ }
        }
    }

    async mutate(request, consent = undefined) {
        if (consent === undefined && request.type === 'MRU_DELETE') consent = this.recoveryStore.consentAtReceipt();
        await this.validateSource(request);
        if (!request.key?.startsWith('tab:')) throw new Error('This entry is not an existing logical tab');
        const logicalId = request.key.slice(4);
        await this.refreshWorkingSetCatalog();
        // The logical node is validated directly rather than requiring catalog membership: a valid visited/current row
        // remains actionable even if a bounded refresh omitted it, while a deleted node still fails cleanly.
        const node = await this.#getNode(logicalId);
        if (!node || node.kind === 'group') throw new Error('This logical tab no longer exists');
        const currentWindowMap = await this.getWindowToSessionMap();
        // Inspect native inventory once. A logical tab can have moved to another session while its live projection still belongs to the original window.
        const windows = await this.chrome.windows.getAll({ populate: true });
        const windowsById = new Map(windows.map(window => [window.id, window]));
        const tabsById = new Map(windows.flatMap(window => (window.tabs || []).map(tab => [tab.id, tab])));
        const liveIds = await this.#mountedNativeIds(logicalId);
        let targetWindowId = null;
        let targetSessionId = null;
        for (const tabId of liveIds) {
            let native = tabsById.get(tabId);
            if (!native) native = await this.chrome.tabs.get(tabId).catch(() => null);
            if (!native || !windowsById.has(native.windowId)) continue;
            if (this.logicalIdForNative(native) !== logicalId) continue;
            targetWindowId = native.windowId;
            targetSessionId = currentWindowMap[String(targetWindowId)] ?? currentWindowMap[targetWindowId] ?? node.sessionId;
            break;
        }
        if (targetWindowId === null) {
            // A stale green-dot click can arrive after another view unmounted the tab. There is no native effect left; do not regenerate every normal-row ID for this no-op.
            if (request.type === 'MRU_UNMOUNT') return { success: true };
            targetSessionId = node.sessionId;
            for (const key of Object.keys(currentWindowMap)) {
                const id = Number(key);
                if (currentWindowMap[key] === targetSessionId && windowsById.has(id)) { targetWindowId = id; break; }
            }
            if (targetWindowId !== null) this.assertNormalWindow(windowsById.get(targetWindowId));
        } else {
            this.assertNormalWindow(windowsById.get(targetWindowId));
        }
        await this.validateSource(request);
        if (targetWindowId !== null) {
            this.assertNormalWindow(windowsById.get(targetWindowId));
            // Reacquire after awaited validation: a logical identity is stable, but deletion or a session move still invalidates ownership.
            const current = await this.#getNode(logicalId);
            const currentBinding = await this.resolveWindowSessionId(targetWindowId);
            if (!current || current.kind === 'group' || currentBinding !== targetSessionId) throw new Error('The logical tab moved; refresh and try again');
            if (request.type === 'MRU_UNMOUNT') {
                if (typeof this.unmountLogicalTab === 'function') await this.unmountLogicalTab(targetWindowId, logicalId);
                else await this.#defaultUnmountLogicalTab(targetWindowId, logicalId);
            } else {
                if (typeof this.deleteLogicalTab === 'function') await this.deleteLogicalTab(targetWindowId, logicalId);
                else await this.#defaultDeleteLogicalTab(targetWindowId, logicalId, { consent, node: current });
            }
        } else if (request.type === 'MRU_DELETE') {
            // An unopened session has no native lifecycle to close. Remove its canonical logical node directly, without creating/binding a window; recovery capture still runs first when opted in.
            if (typeof this.deleteLogicalTab === 'function') await this.deleteLogicalTab(undefined, logicalId);
            else await this.#defaultDeleteLogicalTab(null, logicalId, { consent, node });
        }
        await this.refreshWorkingSetCatalog();
        this.broadcast();
        return { success: true };
    }

    async #resolveRestoreTargetSession(record, context) {
        const recordedSessionId = record.sourceSessionId ?? null;
        if (recordedSessionId) {
            if (typeof this.repository?.getSession !== 'function') return { targetSessionId: recordedSessionId, fallback: false };
            try {
                const session = await this.repository.getSession(recordedSessionId);
                if (session) return { targetSessionId: recordedSessionId, fallback: false };
            } catch (error) {
                this.logger?.warn?.('InfiniTabs MRU: recovery source session lookup failed:', error?.message || error);
            }
        }
        const boundSessionId = context?.sourceSessionId ?? await this.resolveWindowSessionId(context?.sourceWindowId);
        if (!boundSessionId) throw new Error('Source session is no longer available');
        if (typeof this.repository?.getSession === 'function') {
            const boundSession = await this.repository.getSession(boundSessionId);
            if (!boundSession) throw new Error('Source session is no longer available');
        }
        if (recordedSessionId && recordedSessionId !== boundSessionId) {
            this.logger?.warn?.(`InfiniTabs MRU: recovery source session ${recordedSessionId} no longer exists; restoring into bound current session ${boundSessionId}`);
        }
        return { targetSessionId: boundSessionId, fallback: true };
    }

    async restoreDeleted(request) {
        const context = await this.validateSource(request);
        const record = (await this.recoveryStore.list()).find(entry => entry.recoveryId === request.recoveryId);
        if (!record) throw new Error('Recovery entry is no longer available');
        if (!/^(https?:|about:|chrome:|edge:|file:)/i.test(record.url)) throw new Error('This URL cannot be restored as a browser tab');
        let restoredLogicalId = record.restoredLogicalId || null;
        if (record.restoring && !restoredLogicalId) throw new Error('A prior restoration has uncertain completion. Inspect the session before recovering this entry; it will not create another logical tab automatically.');
        const target = await this.#resolveRestoreTargetSession(record, context);
        const targetSessionId = target.targetSessionId;
        if (restoredLogicalId) {
            const restoredNode = await this.#getNode(restoredLogicalId);
            if (!restoredNode || restoredNode.kind === 'group' || restoredNode.sessionId !== targetSessionId) throw new Error('Previously restored tab was deleted or moved to a different session; inspect that session before retrying');
        } else {
            await this.validateSource(request);
            if (typeof this.repository?.getSession === 'function') {
                const targetSession = await this.repository.getSession(targetSessionId);
                if (!targetSession) throw new Error('Source session is no longer available');
            }
            await this.validateSource(request);
            // Repository creation and local storage cannot share a transaction. Persist intent BEFORE the native/repository effect so a cold worker fails closed if the identity journal is lost afterward.
            const attempt = { ...record, restoring: true };
            await this.recoveryStore.update(attempt);
            let created;
            try {
                if (!this.repository || typeof this.repository.createTab !== 'function') throw new Error('Logical tab creation is not available');
                const receipt = await this.repository.createTab({
                    sessionId: targetSessionId,
                    containerId: targetSessionId,
                    url: record.url,
                    title: record.title ?? '',
                    anchorLogicalId: null,
                    relation: 'after'
                });
                if (receipt && typeof receipt === 'object' && receipt.materialized && typeof receipt.materialized.then === 'function') {
                    try { await receipt.materialized; } catch { /* Creation already returned a durable/optimistic identity; keep going so the journal records it. */ }
                }
                created = receipt && typeof receipt === 'object' && receipt.value !== undefined ? receipt.value : receipt;
                restoredLogicalId = created?.logicalId;
                if (!isNonEmptyString(restoredLogicalId)) throw new Error('Logical tab creation did not return an identity');
            } catch (error) {
                // A rejected repository call created nothing. Clear intent when possible; a failed cleanup retains the conservative uncertain state across restart.
                try { await this.recoveryStore.update({ ...record, restoring: false }); } catch { /* Preserve the original creation failure. */ }
                throw error;
            }
            try { await this.recoveryStore.update({ ...attempt, restoredLogicalId }); }
            catch { throw new Error('A restored logical tab was created, but recovery status could not be saved. Inspect the session before retrying.'); }
        }
        await this.validateSource(request);
        await this.activateTarget({ ...context, key: `tab:${restoredLogicalId}` });
        await this.recoveryStore.remove(record.recoveryId);
        this.broadcast();
        return { success: true };
    }

    async command(command, tab) {
        if (!['open-mru-switcher', 'previous-mru-tab'].includes(command)) return;
        // Capture invocation identity before queueing. An earlier command can focus a popup while this command waits; execution-time focus must not replace an explicit source window.
        const source = tab?.windowId !== undefined ? Promise.resolve(tab.windowId) : this.chrome.windows.getLastFocused().then(window => window.id);
        source.catch(() => {}); // Retain the error for the queued consumer without an early unhandled rejection while another command is pending.
        const operation = this.commandQueue.then(async () => this.commandNow(command, await source));
        this.commandQueue = operation.catch(() => {});
        return operation;
    }

    async commandNow(command, sourceWindowId) {
        if (!['open-mru-switcher', 'previous-mru-tab'].includes(command)) return;
        await this.ready();
        if (sourceWindowId === this.popupWindowId || (this.popupStarting && sourceWindowId === this.popupContext?.sourceWindowId)) {
            if (!this.popupContext.gesture) this.popupContext.gesture = await this.openingGesture();
            this.popupContext.gesture.sequence++;
            await this.chrome.storage.session?.set({ 'mru.switcher': this.popupContext });
            this.broadcast({ type: 'MRU_ADVANCE', gesture: { ...this.popupContext.gesture } });
            return;
        }
        if (command === 'open-mru-switcher') return this.openSwitcher({ sourceWindowId, keyboard: true });
        const context = await this.context(sourceWindowId);
        this.syncLiveCatalog();
        // The navigation pane includes current, but the one-step shortcut must still select a DIFFERENT tab.
        const result = await this.service.query({ ...context, excludeLogicalId: context.currentLogicalId, limit: 1 });
        if (result.items.length) await this.activate({ ...context, key: result.items[0].key });
    }

    async handleMessage(message) {
        // Non-MRU messages are explicitly unhandled; Lane B1 routes by MRU_ prefix and must not mistake undefined for a failure.
        if (!message || typeof message.type !== 'string' || !message.type.startsWith('MRU_')) return undefined;
        // A source session can outlive several popup instances. Capture dismissal ownership before the first await so a late request cannot close a newer UI for that same session.
        const dismissOwner = message.type === 'MRU_ACTIVATE' && message.dismissSwitcher === true ? { id: this.popupWindowId, context: this.popupContext } : null;
        // Capture deletion consent at receipt, before any context/window await, so enabling recovery later in the same turn cannot authorize retention of an already-requested deletion.
        const deletionConsent = message.type === 'MRU_DELETE' ? this.recoveryStore.consentAtReceipt() : undefined;
        if (message.type === 'MRU_GESTURE_BARRIER') {
            // Release can overtake a repeat's storage/broadcast continuation. Acknowledge all command callbacks already queued before allowing the popup to commit its selection.
            await this.commandQueue;
            await this.ready();
            await this.validateSource(message);
            if (!this.popupWindowId || this.popupContext?.gesture?.id !== message.gestureId) throw new Error('Switcher gesture changed; select a tab again.');
            return { gesture: { ...this.popupContext.gesture } };
        }
        if (message.type === 'MRU_RECOVERY_STATUS' || message.type === 'MRU_RECOVERY_CONFIGURE') {
            await this.ready();
            if (message.type === 'MRU_RECOVERY_CONFIGURE') {
                if (typeof message.enabled !== 'boolean') throw new Error('Recovery opt-in must be explicit');
                await this.recoveryStore.configure(message.enabled);
                this.broadcast();
            }
            return { enabled: this.recoveryStore.enabled, count: (await this.recoveryStore.list()).length };
        }
        if (message.type === 'MRU_POPUP_CONTEXT') {
            await this.ready();
            this.popupStarting = false;
            return this.popupContext || await this.context(message.sourceWindowId);
        }
        if (message.type === 'MRU_CLOSE') {
            // Explicit close works even when the source window disappeared or the native popup window was already removed; worker-owned cleanup always removes persisted context.
            await this.ready();
            await this.closeSwitcher();
            return { success: true };
        }
        const context = await this.context(message.sourceWindowId);
        switch (message.type) {
            case 'MRU_CONTEXT': return context;
            case 'MRU_QUERY':
                this.syncLiveCatalog();
                return { ...await this.service.query({ ...message, ...context }), context };
            case 'MRU_SET_LIVE_ONLY': {
                const value = { liveOnly: Boolean(message.value) };
                this.windowUi.set(context.sourceWindowId, value);
                await this.chrome.storage.session?.set({ [`mru.window.${context.sourceWindowId}`]: value });
                this.broadcast();
                return { ...context, ...value };
            }
            case 'MRU_OPEN': await this.openSwitcher({ ...context, keyboard: message.keyboard === true }); return { success: true };
            case 'MRU_ACTIVATE':
                if (message.dismissSwitcher === true) {
                    // The worker, not the closing popup document, owns completion and error reporting. Acknowledgment means accepted, not that native focus/mount has finished.
                    this.run(this.activate(message));
                    const ownsPopup = dismissOwner.id && this.popupWindowId === dismissOwner.id && this.popupContext === dismissOwner.context;
                    const ownsSource = this.popupContext?.sourceWindowId === context.sourceWindowId && this.popupContext?.sourceSessionId === context.sourceSessionId;
                    if (ownsPopup && ownsSource) await this.closeSwitcher();
                    return { success: true, pending: true };
                }
                return this.activate(message);
            case 'MRU_UNMOUNT':
            case 'MRU_DELETE': return this.mutate(message, deletionConsent);
            default: throw new Error('Unknown MRU request');
        }
    }
}

// SessionService owns the bounded window<->session binding map, session lifecycle operations, and workspace persistence on top of LogicalRepository.
//
// The service never reads or writes chrome.bookmarks and never calls loadSessionFromBookmarks: sessions are UUID records in IndexedDB and the only bookmark interaction is an optional injected shadow coordinator ({ scheduleFlush(), flushNow() }) that is triggered asynchronously after repository writes.
//
// Injected liveSync interface expected by this service (may be null at construction, passed to setLiveSync later, or replaced with a mock):
//   syncWindowToSession(windowId, sessionId, options?) -> Promise<void> | void
//     Imports/adopts current native tabs into the bound session. When a transient protected bridge tab exists, options.excludeNativeTabIds lists the native tab ids the implementation must skip so placeholders never become logical records.
//   unmountLogicalIds(logicalIds) -> Promise<{ unmountedIds: string[], failedIds: string[] }>
//     Closes the live native tabs attached to the supplied logical ids and detaches their live links. It must not close unrelated or protected bridge tabs.
//   focusOrMountLogicalTab(windowId, logicalId, options?) -> Promise<unknown> | unknown
//     Focuses an existing native attachment for logicalId in windowId or mounts a new native tab attached to that logical id. options.mountInWindow=true restricts focus reuse to target-window attachments (used by restoreWorkspace while old windows still exist).
//   isInternalTab?(tab) -> boolean
//     Reports whether a native tab is an extension helper/MRU/bridge tab that must never be saved, unmounted, or imported as logical state.
//   getOwnership?() -> unknown
//     Optional diagnostic hook exposed by the live sync lane.
// Optional integration hooks honoured when present: addProtectedTabId(tabId), removeProtectedTabId(tabId), isInternalWindowId(windowId).
//
// The storage object must expose promise-based MV3-style get(keys) and set(items) methods (chrome.storage.local in the extension, a Promise mock in Node tests). init() awaits storage.get([...keys]) directly rather than using a callback wrapper.

const STORAGE_KEYS = ['windowToSession', 'workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace', 'historySize'];
const DEFAULT_HISTORY_SIZE = 50;
const TRIVIAL_TAB_URLS = new Set(['chrome://newtab/', 'about:blank', 'edge://newtab/']);

const clone = value => (value === undefined ? undefined : structuredClone(value));

const makeCodedError = (code, message) => {
    const error = new Error(message);
    error.code = code;
    return error;
};

const normalizeHistorySize = value => {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : DEFAULT_HISTORY_SIZE;
};

const sameSessionStructure = (left, right) => {
    const leftSessions = Array.isArray(left?.sessions) ? left.sessions : [];
    const rightSessions = Array.isArray(right?.sessions) ? right.sessions : [];
    if (leftSessions.length !== rightSessions.length) return false;
    const leftIds = new Set(leftSessions.map(session => String(session?.sessionId ?? '')));
    for (const session of rightSessions) {
        if (!leftIds.has(String(session?.sessionId ?? ''))) return false;
    }
    return true;
};

export class SessionService {
    constructor({
        chrome = null,
        repository = null,
        liveSync = null,
        bookmarkShadow = null,
        storage = null,
        windowRuntime = null,
        eventBridge = null,
        createUuid = () => crypto.randomUUID(),
        clock = () => Date.now(),
        timers = null
    } = {}) {
        if (!chrome || typeof chrome !== 'object') throw new TypeError('SessionService requires a chrome-like API object');
        if (!repository || typeof repository.getSession !== 'function' || typeof repository.updateSessionMeta !== 'function') {
            throw new TypeError('SessionService requires a LogicalRepository-compatible repository');
        }
        const resolvedStorage = storage ?? chrome?.storage?.local;
        if (!resolvedStorage || typeof resolvedStorage.get !== 'function' || typeof resolvedStorage.set !== 'function') {
            throw new TypeError('SessionService requires a storage object exposing promise-based get(keys) and set(items)');
        }
        if (typeof createUuid !== 'function') throw new TypeError('createUuid must be a function');
        if (typeof clock !== 'function') throw new TypeError('clock must be a function');
        this.chrome = chrome;
        this.repository = repository;
        this.liveSync = liveSync ?? null;
        this.bookmarkShadow = bookmarkShadow ?? null;
        this.eventBridge = eventBridge ?? null;
        this.storage = resolvedStorage;
        this.windowRuntime = windowRuntime ?? null;
        this.createUuid = createUuid;
        this.clock = clock;
        this.timers = timers ?? {
            setTimeout: (callback, delay) => setTimeout(callback, delay),
            clearTimeout: handle => clearTimeout(handle)
        };
        // Small public state mirrors the persisted storage shape; windowToSession is a plain object with numeric-string keys for chrome.storage compatibility.
        this.windowToSession = {};
        this.workspaceHistory = [];
        this.favoriteWorkspaces = [];
        this.lastKnownWorkspace = null;
        this.historySize = DEFAULT_HISTORY_SIZE;
        this.initialized = false;
        this.switchingWindows = new Set();
        this.protectedBridgeTabIds = new Set();
        this.restoringWorkspace = false;
        this.workspaceUpdateTimer = null;
        // Serializes storage writes for windowToSession/workspace state with guarded legacy-migration storage updates.
        this.storageWriteTail = Promise.resolve();
    }

    #enqueueStorageWrite(task) {
        const run = this.storageWriteTail.then(task, task);
        this.storageWriteTail = run.then(() => undefined, () => undefined);
        return run;
    }

    /** Persisted keys owned by the serialized state queue; payload and memory commit stay limited to changed keys. */
    static STATE_KEYS = new Set(['windowToSession', 'workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace', 'historySize']);

    #stateDraft() {
        return {
            windowToSession: { ...this.windowToSession },
            workspaceHistory: clone(this.workspaceHistory ?? []),
            favoriteWorkspaces: clone(this.favoriteWorkspaces ?? []),
            lastKnownWorkspace: clone(this.lastKnownWorkspace ?? null),
            historySize: this.historySize
        };
    }

    #buildStatePayload(draft, changedKeys) {
        const payload = {};
        if (changedKeys.has('windowToSession')) payload.windowToSession = { ...draft.windowToSession };
        if (changedKeys.has('workspaceHistory')) {
            payload.workspaceHistory = Array.isArray(draft.workspaceHistory) ? clone(draft.workspaceHistory) : [];
        }
        if (changedKeys.has('favoriteWorkspaces')) {
            payload.favoriteWorkspaces = Array.isArray(draft.favoriteWorkspaces) ? clone(draft.favoriteWorkspaces) : [];
        }
        if (changedKeys.has('lastKnownWorkspace')) {
            payload.lastKnownWorkspace = draft.lastKnownWorkspace === undefined ? null : clone(draft.lastKnownWorkspace);
        }
        if (changedKeys.has('historySize')) payload.historySize = draft.historySize;
        return payload;
    }

    #commitStateDraftToMemory(draft, changedKeys) {
        if (changedKeys.has('windowToSession')) this.windowToSession = { ...draft.windowToSession };
        if (changedKeys.has('workspaceHistory')) {
            this.workspaceHistory = Array.isArray(draft.workspaceHistory) ? clone(draft.workspaceHistory) : [];
        }
        if (changedKeys.has('favoriteWorkspaces')) {
            this.favoriteWorkspaces = Array.isArray(draft.favoriteWorkspaces) ? clone(draft.favoriteWorkspaces) : [];
        }
        if (changedKeys.has('lastKnownWorkspace')) {
            this.lastKnownWorkspace = draft.lastKnownWorkspace === undefined ? null : clone(draft.lastKnownWorkspace);
        }
        if (changedKeys.has('historySize')) this.historySize = draft.historySize;
    }

    /**
     * Serializes a persisted-state mutation, draft snapshot, storage write and memory commit on the same queue used by
     * window bindings, workspace tracking and legacy migration. No live mutation can run while the mutator awaits, so a
     * stale draft can never overwrite a concurrent binding/workspace edit, and memory changes only after storage.set
     * succeeds (a failed write leaves both memory and storage at the last committed state).
     */
    async mutatePersistedState(mutator) {
        if (typeof mutator !== 'function') throw new TypeError('mutatePersistedState requires a mutator function');
        return this.#enqueueStorageWrite(async () => {
            const draft = this.#stateDraft();
            const result = await mutator(draft);
            const changed = new Set((Array.isArray(result?.changedKeys) ? result.changedKeys : [])
                .filter(key => SessionService.STATE_KEYS.has(key)));
            const payload = this.#buildStatePayload(draft, changed);
            if (Object.keys(payload).length > 0) await this.storage.set(payload);
            this.#commitStateDraftToMemory(draft, changed);
            // History/favorites selectors live in every extension window; broadcast only when those keys actually changed.
            if (changed.has('workspaceHistory') || changed.has('favoriteWorkspaces')) {
                await this.#notifyHistoryUpdatedSafely();
            }
            return result;
        });
    }

    /**
     * Applies a guarded storage mutation (used by background legacy migration) on the same serialized write queue as
     * live window bindings and workspace edits. The mutator receives a clone of current in-memory state, mutates the
     * draft, and returns { changedKeys } listing committed keys plus result metadata; storage and memory update only for
     * those keys so concurrent bindings/workspace edits are never overwritten by stale migration snapshots.
     */
    async applyLegacyMigrationState(mutator) {
        if (typeof mutator !== 'function') throw new TypeError('applyLegacyMigrationState requires a mutator function');
        return this.mutatePersistedState(mutator);
    }

    /** Replaces the injected live sync adapter (for example after background wiring creates LiveTabSync). */
    setLiveSync(liveSync) {
        this.liveSync = liveSync ?? null;
    }

    /** Replaces the event bridge used for session-bound/session-list notifications. */
    setEventBridge(eventBridge) {
        this.eventBridge = eventBridge ?? null;
    }

    /** Replaces the optional bookmark shadow coordinator; null disables all shadow scheduling without affecting logical operations. */
    setBookmarkShadow(bookmarkShadow) {
        this.bookmarkShadow = bookmarkShadow ?? null;
    }

    /**
     * Loads the bounded persisted session mapping and workspace state. Uses awaited promise-style storage.get(keys) as required by Chrome MV3 and Promise mocks.
     */
    async init() {
        const stored = (await this.storage.get([...STORAGE_KEYS])) ?? {};
        const rawMap = stored.windowToSession;
        const normalizedMap = {};
        if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
            for (const [key, value] of Object.entries(rawMap)) {
                if (value === null || value === undefined || value === '') continue;
                const numericKey = Number(key);
                // Persisted keys are numeric strings; preserve non-numeric keys defensively for compatibility with older storage shapes.
                const normalizedKey = Number.isFinite(numericKey) ? String(numericKey) : String(key);
                normalizedMap[normalizedKey] = value;
            }
        }
        this.windowToSession = normalizedMap;
        this.workspaceHistory = Array.isArray(stored.workspaceHistory) ? clone(stored.workspaceHistory) : [];
        this.favoriteWorkspaces = Array.isArray(stored.favoriteWorkspaces) ? clone(stored.favoriteWorkspaces) : [];
        this.lastKnownWorkspace = stored.lastKnownWorkspace ? clone(stored.lastKnownWorkspace) : null;
        this.historySize = normalizeHistorySize(stored.historySize);
        if (this.workspaceHistory.length > this.historySize) {
            this.workspaceHistory = this.workspaceHistory.slice(-this.historySize);
        }
        this.initialized = true;
    }

    /** Synchronous windowId -> sessionId lookup compatible with LiveTabSync's getWindowSession callback. */
    getWindowSession(windowId) {
        if (windowId === null || windowId === undefined) return null;
        const value = this.windowToSession[String(windowId)];
        return value === undefined || value === null ? null : value;
    }

    /** Async alias retained for callers that prefer a Promise-returning accessor. */
    async getWindowSessionAsync(windowId) {
        return this.getWindowSession(windowId);
    }

    /** Returns a shallow copy suitable for SessionEventBridge getWindowToSession callbacks. */
    getWindowToSessionMap() {
        return { ...this.windowToSession };
    }

    /** Returns whether a native tab id belongs to a temporary protected bridge created during a session switch or restore. */
    isProtectedBridgeTab(tabOrId) {
        const tabId = tabOrId && typeof tabOrId === 'object' ? tabOrId.id : tabOrId;
        return Number.isSafeInteger(tabId) && this.protectedBridgeTabIds.has(tabId);
    }

    /**
     * Binds a window to an existing logical session, persists windowToSession, records lastBoundWindowId durably, optionally syncs live tabs, and notifies the bridge/shadow coordinator.
     * options.scheduleShadow is an internal override used by switchSession/restoreWorkspace so one shadow flush request covers the complete operation.
     */
    async bindWindowToSession(windowId, sessionId, { syncLive = true, skipLiveSync = false, scheduleShadow = true } = {}) {
        const numericWindowId = this.#requireWindowId(windowId);
        const normalizedSessionId = this.#requireSessionId(sessionId);
        const existingSession = await this.#requireSession(normalizedSessionId);
        const key = String(numericWindowId);
        const previousLastBoundWindow = existingSession.lastBoundWindowId ?? null;
        let bindingChange = null;
        try {
            // Mutate and persist the binding on the serialized state queue; memory commits only after storage succeeds.
            const bindingResult = await this.mutatePersistedState(draft => {
                const hadPrevious = Object.prototype.hasOwnProperty.call(draft.windowToSession, key);
                const previous = hadPrevious ? draft.windowToSession[key] : undefined;
                draft.windowToSession[key] = normalizedSessionId;
                return {
                    changedKeys: ['windowToSession'],
                    bindingChange: { hadPrevious, previous }
                };
            });
            bindingChange = bindingResult?.bindingChange ?? null;
            let metaUpdated = false;
            try {
                const receipt = await this.repository.updateSessionMeta(normalizedSessionId, { lastBoundWindowId: numericWindowId });
                metaUpdated = true;
                if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
                if (syncLive && !skipLiveSync) await this.#syncLiveWindow(numericWindowId, normalizedSessionId);
                await this.#notifySessionBound(numericWindowId, normalizedSessionId);
                if (scheduleShadow) this.bookmarkShadow?.scheduleFlush?.();
                const boundSession = receipt && typeof receipt === 'object' && receipt.value !== undefined
                    ? receipt.value
                    : (await this.repository.getSession(normalizedSessionId)) ?? existingSession;
                return boundSession;
            } catch (error) {
                // Restore the persisted binding only if it still holds this bind's value; a failed storage write never mutated memory.
                if (bindingChange) {
                    try {
                        await this.mutatePersistedState(draft => {
                            if (!Object.prototype.hasOwnProperty.call(draft.windowToSession, key)
                                || draft.windowToSession[key] !== normalizedSessionId) {
                                return { changedKeys: [] };
                            }
                            if (bindingChange.hadPrevious) draft.windowToSession[key] = bindingChange.previous;
                            else delete draft.windowToSession[key];
                            return { changedKeys: ['windowToSession'] };
                        });
                    } catch (restoreError) {
                        console.warn('[SessionService] Failed to restore windowToSession after bind failure', restoreError);
                    }
                }
                if (metaUpdated) {
                    try {
                        const restoreReceipt = await this.repository.updateSessionMeta(normalizedSessionId, { lastBoundWindowId: previousLastBoundWindow });
                        if (restoreReceipt && typeof restoreReceipt === 'object' && restoreReceipt.materialized) await restoreReceipt.materialized;
                    } catch (restoreError) {
                        console.warn('[SessionService] Failed to restore lastBoundWindowId after bind failure', restoreError);
                    }
                }
                throw error;
            }
        } catch (error) {
            throw error;
        }
    }

    /** Creates a new UUID logical session (default name "New Session") and optionally binds it to options.windowId or a second-argument windowId. */
    async createSession({ name = null, windowId: inlineWindowId = undefined } = {}, options = {}) {
        const rawName = typeof name === 'string' ? name.trim() : '';
        const effectiveName = rawName.length > 0 ? rawName : 'New Session';
        const receipt = await this.repository.createSession({ name: effectiveName });
        if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
        const session = receipt && typeof receipt === 'object' && receipt.value !== undefined ? receipt.value : receipt;
        this.bookmarkShadow?.scheduleFlush?.();
        await this.#notifySessionListChangedSafely();
        const targetWindowId = options?.windowId ?? inlineWindowId;
        if (targetWindowId !== undefined && targetWindowId !== null) {
            const syncLive = options?.syncLive !== false;
            await this.bindWindowToSession(targetWindowId, session.sessionId, { syncLive });
        }
        return session;
    }

    /** Delegates session summary listing to the repository. */
    async listSessions() {
        return this.repository.listSessions();
    }

    /** Trims and validates a non-empty session name, updates metadata, schedules a shadow flush, and notifies the bridge. */
    async renameSession(sessionId, name) {
        const normalizedSessionId = this.#requireSessionId(sessionId);
        const trimmed = typeof name === 'string' ? name.trim() : '';
        if (trimmed.length === 0) throw makeCodedError('INVALID_SESSION_NAME', 'Session name must not be empty');
        const receipt = await this.repository.updateSessionMeta(normalizedSessionId, { name: trimmed });
        if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
        const updatedSession = receipt && typeof receipt === 'object' && receipt.value !== undefined
            ? receipt.value
            : await this.repository.getSession(normalizedSessionId);
        this.bookmarkShadow?.scheduleFlush?.();
        await this.#notifySessionListChangedSafely();
        return updatedSession;
    }

    /**
     * Switches a window to another logical session under a per-window non-overlapping lock.
     * Safety invariant: a temporary protected bridge tab ({ windowId, url: explicit bridgeUrl or chrome.runtime.getURL('mru/popup.html?bridge=workspace'), active: true }) is created before unmounting any source tab so a window can never drop to zero native tabs and be destroyed by Chrome. SessionService itself classifies the workspace bridge URL as internal, independent of liveSync and protectedBridgeTabIds, so a racing tabs.onCreated observer or later restart cannot import it.
     * Stale protected/internal bridge tabs from an earlier failed switch are detected up front, reused as this switch's primary bridge, and all tracked bridges are closed and released after the target mounts or whenever another native tab keeps the window alive; one protected survivor is retained if closing would drop the window to zero tabs.
     * The bridge set is excluded from logical import through protectedBridgeTabIds, internal URL classification, and options.excludeNativeTabIds. On rejection, failure cleanup closes all tracked bridges when other tabs keep the window alive, or retains a protected survivor, while restoring the prior window binding and target metadata.
     */
    async switchSession(windowId, targetSessionId, { mountTarget = true, bridgeUrl = null } = {}) {
        const numericWindowId = this.#requireWindowId(windowId);
        const normalizedTargetId = this.#requireSessionId(targetSessionId);
        if (this.switchingWindows.has(numericWindowId)) {
            throw makeCodedError('SESSION_SWITCH_IN_PROGRESS', `Session switch already in progress for window ${numericWindowId}`);
        }
        this.switchingWindows.add(numericWindowId);
        try {
            const targetSession = await this.#requireSession(normalizedTargetId);
            const previousTargetLastBoundWindow = targetSession.lastBoundWindowId ?? null;
            const sourceSessionId = this.getWindowSession(numericWindowId);
            const numericKey = String(numericWindowId);
            const previousBindingSnapshot = {
                has: Object.prototype.hasOwnProperty.call(this.windowToSession, numericKey),
                value: Object.prototype.hasOwnProperty.call(this.windowToSession, numericKey) ? this.windowToSession[numericKey] : undefined
            };
            // Inspect the window once up front so stale protected bridge tabs from an earlier failed switch are reused
            // instead of creating a second bridge, and so every later cleanup path knows the complete bridge set.
            const nativeTabs = await this.#queryNativeTabs(numericWindowId);
            // Release protection for retained bridge ids that were closed externally since an earlier failed switch
            // before reusing any surviving bridge, so a recycled native tab id is never treated as internal later.
            await this.#pruneDeadBridgeProtection(nativeTabs);
            const bridgeTabIds = this.#collectBridgeTabIds(nativeTabs);
            let bridgeTabId = bridgeTabIds.length > 0 ? bridgeTabIds[0] : null;
            for (const existingBridgeTabId of bridgeTabIds) this.#ensureBridgeProtection(existingBridgeTabId);
            const sameSession = sourceSessionId !== null && String(sourceSessionId) === normalizedTargetId;
            if (sameSession) {
                let mountedLogicalId = null;
                if (mountTarget) {
                    const session = await this.repository.getSession(normalizedTargetId);
                    const candidate = await this.#resolveMountCandidate(session);
                    if (candidate && this.liveSync && typeof this.liveSync.focusOrMountLogicalTab === 'function') {
                        await this.liveSync.focusOrMountLogicalTab(numericWindowId, candidate.logicalId);
                        mountedLogicalId = candidate.logicalId;
                    }
                }
                const bridgeCleanup = await this.#cleanupBridgeTabs(numericWindowId, bridgeTabIds);
                this.bookmarkShadow?.scheduleFlush?.();
                return {
                    windowId: numericWindowId,
                    sessionId: normalizedTargetId,
                    previousSessionId: sourceSessionId,
                    mountedLogicalId,
                    unmountedLogicalIds: [],
                    unmountResult: null,
                    bridgeTabId,
                    bridgeClosed: bridgeCleanup.bridgeClosed,
                    unchanged: true
                };
            }
            const normalizeNativeId = id => {
                const numeric = Number(id);
                return Number.isFinite(numeric) ? numeric : id;
            };
            const nonInternalTabs = nativeTabs.filter(tab => tab
                && tab.id !== undefined
                && tab.id !== null
                && !this.#isInternalOrProtectedTab(tab));
            const logicalIdsToUnmount = [];
            const unboundNativeTabIdsToClose = [];
            if (sourceSessionId !== null) {
                // Native metadata was committed at event time; switching performs no metadata catch-up before unmounting source live links.
                const linksInWindow = await this.repository.getLiveLinksForWindow(numericWindowId);
                const nonInternalTabIds = new Set(nonInternalTabs.map(tab => normalizeNativeId(tab.id)));
                const seenLogicalIds = new Set();
                for (const link of linksInWindow) {
                    if (!nonInternalTabIds.has(normalizeNativeId(link.nativeTabId))) continue;
                    if (!seenLogicalIds.has(link.logicalId)) {
                        seenLogicalIds.add(link.logicalId);
                        logicalIdsToUnmount.push(link.logicalId);
                    }
                }
            } else {
                // Unbound source windows have no source session metadata to protect. Close old native tabs directly after bridge protection
                // and never import their URLs into the target session (no syncWindowToSession(targetSessionId) call).
                for (const tab of nonInternalTabs) unboundNativeTabIdsToClose.push(tab.id);
            }
            if (logicalIdsToUnmount.length > 0 && (!this.liveSync || typeof this.liveSync.unmountLogicalIds !== 'function')) {
                throw makeCodedError('LIVE_SYNC_UNMOUNT_UNAVAILABLE', `liveSync.unmountLogicalIds is required to unmount ${logicalIdsToUnmount.length} logical tab(s)`);
            }
            if (logicalIdsToUnmount.length > 0 || unboundNativeTabIdsToClose.length > 0) {
                if (bridgeTabId === null) {
                    // Default to an internal extension URL so a racing tabs.onCreated observer classifies the bridge as internal before addProtectedTabId runs.
                    const bridgeTab = await this.#createBridgeTab(numericWindowId, this.#resolveBridgeUrl(bridgeUrl));
                    bridgeTabId = bridgeTab.id;
                    bridgeTabIds.push(bridgeTabId);
                }
            }
            let bindingChanged = false;
            try {
                let unmountResult = null;
                if (logicalIdsToUnmount.length > 0) {
                    unmountResult = await this.liveSync.unmountLogicalIds(logicalIdsToUnmount);
                    const failedIds = Array.isArray(unmountResult?.failedIds) ? unmountResult.failedIds : [];
                    if (failedIds.length > 0) {
                        throw makeCodedError('UNMOUNT_FAILED', `Failed to unmount ${failedIds.length} logical tab(s) before switching session`);
                    }
                } else if (unboundNativeTabIdsToClose.length > 0) {
                    for (const tabId of unboundNativeTabIdsToClose) {
                        try {
                            await this.chrome.tabs.remove(tabId);
                        } catch (removeError) {
                            let exists = true;
                            try {
                                if (this.chrome?.tabs?.get) await this.chrome.tabs.get(tabId);
                                else exists = false;
                            } catch {
                                exists = false;
                            }
                            if (exists) throw removeError;
                        }
                    }
                }
                const boundSession = await this.bindWindowToSession(numericWindowId, normalizedTargetId, { syncLive: false, scheduleShadow: false });
                bindingChanged = true;
                const candidate = await this.#resolveMountCandidate(boundSession);
                let mountedLogicalId = null;
                if (candidate && mountTarget) {
                    if (this.liveSync && typeof this.liveSync.focusOrMountLogicalTab === 'function') {
                        await this.liveSync.focusOrMountLogicalTab(numericWindowId, candidate.logicalId);
                        mountedLogicalId = candidate.logicalId;
                    }
                }
                // Close every bridge tracked by this switch once a target is mounted or another native tab keeps the window alive.
                // If these bridges are the only remaining tabs, the cleanup helper keeps one protected survivor.
                const bridgeCleanup = await this.#cleanupBridgeTabs(numericWindowId, bridgeTabIds);
                const bridgeClosed = bridgeCleanup.bridgeClosed;
                this.bookmarkShadow?.scheduleFlush?.();
                return {
                    windowId: numericWindowId,
                    sessionId: normalizedTargetId,
                    previousSessionId: sourceSessionId,
                    mountedLogicalId,
                    unmountedLogicalIds: logicalIdsToUnmount,
                    unmountResult,
                    bridgeTabId,
                    bridgeClosed,
                    unchanged: false
                };
            } catch (error) {
                if (bindingChanged) {
                    await this.#restoreBindingAfterFailedSwitch(numericWindowId, previousBindingSnapshot, normalizedTargetId, previousTargetLastBoundWindow);
                } else {
                    await this.#ensureBindingRestoredIfDiverged(numericWindowId, previousBindingSnapshot);
                }
                if (bridgeTabIds.length > 0) {
                    try {
                        await this.#cleanupBridgeTabs(numericWindowId, bridgeTabIds);
                    } catch (cleanupError) {
                        console.warn(`[SessionService] Bridge cleanup after failed switch did not complete for window ${numericWindowId}`, cleanupError);
                        for (const trackedBridgeTabId of bridgeTabIds) this.#ensureBridgeProtection(trackedBridgeTabId);
                    }
                }
                throw error;
            }
        } finally {
            this.switchingWindows.delete(numericWindowId);
        }
    }

    /** Removes a closed window's binding, persists windowToSession, and schedules debounced workspace tracking. */
    async handleNativeWindowClosed(windowId) {
        const key = String(Number(windowId));
        const fallbackKey = String(windowId);
        await this.mutatePersistedState(draft => {
            let changed = false;
            if (Object.prototype.hasOwnProperty.call(draft.windowToSession, key) && Number.isFinite(Number(windowId))) {
                delete draft.windowToSession[key];
                changed = true;
            }
            if (Object.prototype.hasOwnProperty.call(draft.windowToSession, fallbackKey)) {
                delete draft.windowToSession[fallbackKey];
                changed = true;
            }
            return { changedKeys: changed ? ['windowToSession'] : [] };
        });
        this.scheduleWorkspaceUpdate();
    }

    /** Builds a bounded workspace snapshot from currently bound numeric windows, or null when no session is bound. */
    getCurrentWorkspaceSnapshot() {
        return this.#buildWorkspaceSnapshot(this.windowToSession);
    }

    /**
     * Pure snapshot builder over a supplied window map. Public callers read committed memory, while serialized mutators
     * pass draft.windowToSession so a queued binding/workspace edit is reflected without a stale out-of-queue snapshot.
     */
    #buildWorkspaceSnapshot(windowToSession) {
        const sessions = [];
        const bindings = windowToSession && typeof windowToSession === 'object' ? windowToSession : {};
        for (const [key, sessionId] of Object.entries(bindings)) {
            if (!sessionId) continue;
            const windowId = Number(key);
            if (!Number.isSafeInteger(windowId)) continue;
            if (this.liveSync && typeof this.liveSync.isInternalWindowId === 'function') {
                try {
                    if (this.liveSync.isInternalWindowId(windowId) === true) continue;
                } catch (error) {
                    console.warn('[SessionService] isInternalWindowId hook failed', error);
                }
            }
            sessions.push({ sessionId, windowId });
        }
        if (sessions.length === 0) return null;
        sessions.sort((left, right) => left.windowId - right.windowId);
        return {
            id: this.createUuid(),
            timestamp: this.clock(),
            sessions,
            windowCount: sessions.length,
            sessionCount: sessions.length
        };
    }

    /**
     * Decides whether a workspace snapshot is trivial: no sessions, missing/empty session, or one session with logicalTabCount <= 1 whose only tab URL is a blank/new-tab URL or missing.
     * Uses session counters and at most two single-item container reads; never loads session.logicalTabs, getNode, getContainerPage, or full node tables.
     */
    async isWorkspaceTrivial(snapshot) {
        if (!snapshot || !Array.isArray(snapshot.sessions) || snapshot.sessions.length === 0) return true;
        if (snapshot.sessions.length !== 1) return false;
        const rawSessionId = snapshot.sessions[0]?.sessionId;
        if (rawSessionId === undefined || rawSessionId === null || rawSessionId === '') return true;
        const sessionId = String(rawSessionId);
        let session;
        try {
            session = await this.repository.getSession(sessionId);
        } catch (error) {
            // Invalid or non-string identifiers can surface as repository type errors; treat them as missing sessions.
            if (error instanceof TypeError) return true;
            throw error;
        }
        if (!session) return true;
        const logicalTabCount = Number.isSafeInteger(session.logicalTabCount) ? session.logicalTabCount : 0;
        if (logicalTabCount > 1) return false;
        if (logicalTabCount === 0) return true;
        // A single tab may be nested under several groups; descend first children with a bounded depth guard so one non-blank tab is still inspected.
        const MAX_GROUP_DESCENT = 50;
        const visited = new Set();
        let candidate = await this.repository.getFirstContainerItem(sessionId);
        let depth = 0;
        while (candidate && candidate.kind === 'group' && depth < MAX_GROUP_DESCENT && !visited.has(candidate.logicalId)) {
            visited.add(candidate.logicalId);
            depth += 1;
            candidate = await this.repository.getFirstContainerItem(candidate.logicalId);
        }
        if (!candidate || candidate.kind !== 'tab') return true;
        const url = candidate.url;
        if (url === undefined || url === null || url === '') return true;
        return TRIVIAL_TAB_URLS.has(url);
    }

    /** Saves the current non-empty workspace as a named favorite at the top of favoriteWorkspaces and persists it to storage. */
    async saveFavoriteWorkspace(name) {
        const trimmed = typeof name === 'string' ? name.trim() : '';
        if (trimmed.length === 0) throw makeCodedError('INVALID_WORKSPACE_NAME', 'Workspace name must not be empty');
        const result = await this.mutatePersistedState(draft => {
            // Build from the serialized draft, never from pre-queue memory, so a paused binding committed ahead of this task is captured.
            const snapshot = this.#buildWorkspaceSnapshot(draft.windowToSession);
            if (!snapshot) throw makeCodedError('EMPTY_WORKSPACE', 'Current workspace is empty');
            const favorite = { ...snapshot, name: trimmed, id: this.createUuid() };
            const favorites = Array.isArray(draft.favoriteWorkspaces) ? draft.favoriteWorkspaces : [];
            draft.favoriteWorkspaces = [clone(favorite), ...favorites];
            return { changedKeys: ['favoriteWorkspaces'], favorite };
        });
        return result?.favorite;
    }

    /**
     * Restores a workspace snapshot by validating every session through LogicalRepository, creating and binding replacement windows (windowRuntime hooks or chrome.windows),
     * mounting each session's last active or first logical tab through liveSync.focusOrMountLogicalTab with { mountInWindow: true } (or bindWindowToSession initial import when no explicit mount hook exists),
     * so each replacement window receives its own live attachment even while old windows still hold live attachments for the same logical tab; mountedLogicalId is only reported when the mount result confirms attachment in the replacement window,
     * and closing the pre-existing normal/popup windows only after every replacement succeeded, then defensively detaching confirmed-closed old-window live links in case onRemoved delivery is delayed. Failures during replacement roll back created windows and leave originals open.
     * options: { missingSession: 'throw'|'skip' | skipMissingSessions: boolean, closeOldWindows: boolean, closeExisting: boolean, syncLive: boolean, bridgeUrl?: string }.
     */
    async restoreWorkspace(snapshot, options = {}) {
        if (this.restoringWorkspace) throw makeCodedError('WORKSPACE_RESTORE_IN_PROGRESS', 'Workspace restoration is already in progress');
        // Set the re-entrancy flag synchronously before any await so concurrent restores cannot both pass validation and race window creation.
        this.restoringWorkspace = true;
        try {
            const snapshotSessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
            if (snapshotSessions.length === 0) throw new Error('Workspace contains no sessions');
            const runtime = this.#getWindowRuntime();
            const skipRequested = options.skipMissingSessions === true || options.skipMissingSessions === 'skip' || options.skipMissing === true || options.onMissing === 'skip';
            const missingPolicy = options.missingSession ?? options.missingSessions ?? options.onMissing ?? (skipRequested ? 'skip' : 'throw');
            const skippedSessionIds = [];
            const validated = [];
            for (const sessionInfo of snapshotSessions) {
                const sessionId = sessionInfo?.sessionId;
                if (!sessionId) {
                    if (missingPolicy === 'skip') {
                        skippedSessionIds.push(null);
                        continue;
                    }
                    throw makeCodedError('SESSION_NOT_FOUND', 'Workspace session entry is missing sessionId');
                }
                const normalizedSessionId = this.#requireSessionId(sessionId);
                const session = await this.repository.getSession(normalizedSessionId);
                if (!session) {
                    if (missingPolicy === 'skip') {
                        skippedSessionIds.push(normalizedSessionId);
                        continue;
                    }
                    throw makeCodedError('SESSION_NOT_FOUND', `Session not found: ${normalizedSessionId}`);
                }
                validated.push({ sessionInfo, session });
            }
            if (validated.length === 0) {
                // Nothing to restore; leave every existing window and binding untouched.
                return { restored: [], skippedSessionIds, closedWindowIds: [], rolledBack: false };
            }
            let workspaceTimerCleared = false;
            if (this.workspaceUpdateTimer !== null) {
                this.timers.clearTimeout(this.workspaceUpdateTimer);
                this.workspaceUpdateTimer = null;
                workspaceTimerCleared = true;
            }
            const previousWindowToSession = { ...this.windowToSession };
            const replacements = [];
            const closedWindowIds = [];
            let oldWindows = [];
            let existingIds = new Set();
            try {
                oldWindows = (await runtime.getAll()) ?? [];
                existingIds = new Set(oldWindows.map(win => win?.id));
                for (const { sessionInfo, session } of validated) {
                    const createData = { state: sessionInfo.state || 'normal' };
                    if (createData.state !== 'maximized' && createData.state !== 'minimized' && createData.state !== 'fullscreen') {
                        if (sessionInfo.top !== undefined) createData.top = sessionInfo.top;
                        if (sessionInfo.left !== undefined) createData.left = sessionInfo.left;
                        if (sessionInfo.width !== undefined) createData.width = sessionInfo.width;
                        if (sessionInfo.height !== undefined) createData.height = sessionInfo.height;
                    }
                    const explicitBridgeUrl = options.bridgeUrl ?? sessionInfo.bridgeUrl ?? null;
                    if (explicitBridgeUrl) createData.url = explicitBridgeUrl;
                    const win = await runtime.create(createData);
                    if (!win || !Number.isSafeInteger(win.id)) throw new Error('Window creation failed during workspace restore');
                    const initialTabId = Array.isArray(win.tabs) && win.tabs[0] && Number.isSafeInteger(win.tabs[0].id) ? win.tabs[0].id : null;
                    const replacement = {
                        sessionId: session.sessionId,
                        sessionInfo: clone(sessionInfo),
                        originalWindowId: Number.isSafeInteger(sessionInfo.windowId) ? sessionInfo.windowId : null,
                        windowId: win.id,
                        initialTabId,
                        previousBinding: Object.prototype.hasOwnProperty.call(previousWindowToSession, String(win.id)) ? previousWindowToSession[String(win.id)] : null,
                        previousLastBoundWindow: session.lastBoundWindowId ?? null,
                        bound: false,
                        mountedLogicalId: null
                    };
                    replacements.push(replacement);
                    if (createData.state === 'maximized' && win.state !== 'maximized' && typeof runtime.update === 'function') {
                        await runtime.update(win.id, { state: 'maximized' });
                    }
                    const hasFocusMount = typeof this.liveSync?.focusOrMountLogicalTab === 'function';
                    // Explicit mount hook skips initial native-tab import so a fresh blank/tab never becomes a logical record; without it bindWindowToSession performs the initial live sync import.
                    await this.bindWindowToSession(win.id, session.sessionId, { syncLive: !hasFocusMount && options.syncLive !== false, scheduleShadow: false });
                    replacement.bound = true;
                    if (hasFocusMount) {
                        const candidate = await this.#resolveMountCandidate(session);
                        if (candidate) {
                            // mountInWindow keeps focus reuse scoped to this replacement window: an old window that still
                            // holds a live attachment for the candidate is ignored (and closed later), while a fresh native tab
                            // is mounted into win.id so the replacement window never ends up empty.
                            const mountResult = await this.liveSync.focusOrMountLogicalTab(win.id, candidate.logicalId, { mountInWindow: true });
                            if (this.#isMountAttachedInReplacementWindow(mountResult, win.id, candidate.logicalId)) {
                                replacement.mountedLogicalId = candidate.logicalId;
                                if (replacement.initialTabId !== null) {
                                    const tabIds = await this.#queryTabIdsForWindow(win.id);
                                    if (tabIds.length > 1 && tabIds.includes(replacement.initialTabId)) {
                                        try {
                                            await this.chrome.tabs.remove(replacement.initialTabId);
                                            replacement.initialTabId = null;
                                        } catch (error) {
                                            console.warn(`[SessionService] Failed to close initial restore tab ${replacement.initialTabId}`, error);
                                        }
                                    }
                                }
                            } else {
                                // Never claim mountedLogicalId for skipped/conflict/focus-failed results or a focus located in
                                // another window. Restore still succeeds so the replacement window stays usable even when the
                                // candidate could not be attached now.
                                console.warn(`[SessionService] Workspace restore did not attach ${candidate.logicalId} in replacement window ${win.id}`, mountResult);
                            }
                        }
                    }
                    if (typeof runtime.focus === 'function') await runtime.focus(win.id);
                }
                // Close originals only after every replacement window was created, bound, and mounted without error.
                if (options.closeOldWindows !== false && options.closeExisting !== false && options.closeExistingWindows !== false) {
                    for (const win of oldWindows) {
                        if (!win || !Number.isSafeInteger(win.id)) continue;
                        if (win.type !== undefined && win.type !== 'normal' && win.type !== 'popup') continue;
                        if (replacements.some(replacement => replacement.windowId === win.id)) continue;
                        try {
                            await runtime.remove(win.id);
                            closedWindowIds.push(win.id);
                        } catch (error) {
                            let survives = true;
                            try {
                                const current = (await runtime.getAll()) ?? [];
                                survives = current.some(candidate => candidate?.id === win.id);
                            } catch {
                                survives = true;
                            }
                            if (survives) throw error;
                            // Removal reported an error but the window is confirmed gone; count it as closed and continue.
                            closedWindowIds.push(win.id);
                        }
                    }
                    // Defensive post-close reconciliation: delayed or undelivered tabs.onRemoved events must not leave liveLinks rows
                    // pointing into destroyed windows after a successful restore. Only confirmed-closed old windows and confirmed-absent
                    // native tabs are cleaned; expectedLogicalId keeps a racing onRemoved handler or recycled native id safe.
                    await this.#detachLiveLinksInClosedWindows(closedWindowIds);
                }
                const restoredAt = this.clock();
                const restoredSessions = replacements.map(replacement => ({
                    ...clone(replacement.sessionInfo ?? {}),
                    sessionId: replacement.sessionId,
                    windowId: replacement.windowId
                }));
                const restoredSnapshot = {
                    ...clone(snapshot),
                    timestamp: restoredAt,
                    sessions: restoredSessions,
                    windowCount: restoredSessions.length,
                    sessionCount: restoredSessions.length
                };
                await this.mutatePersistedState(draft => {
                    const changedKeys = [];
                    if (closedWindowIds.length > 0) {
                        let mapChanged = false;
                        for (const closedWindowId of closedWindowIds) {
                            const key = String(closedWindowId);
                            if (Object.prototype.hasOwnProperty.call(draft.windowToSession, key)) {
                                delete draft.windowToSession[key];
                                mapChanged = true;
                            }
                        }
                        if (mapChanged) changedKeys.push('windowToSession');
                    }
                    const lastKnown = { ...clone(restoredSnapshot), isTrivial: false };
                    draft.lastKnownWorkspace = lastKnown;
                    draft.workspaceHistory = this.#appendWorkspaceHistoryEntry(draft.workspaceHistory, lastKnown, draft.historySize);
                    changedKeys.push('workspaceHistory', 'lastKnownWorkspace');
                    return { changedKeys };
                });
                this.scheduleWorkspaceUpdate();
                return {
                    restored: replacements.map(replacement => ({
                        sessionId: replacement.sessionId,
                        windowId: replacement.windowId,
                        mountedLogicalId: replacement.mountedLogicalId
                    })),
                    skippedSessionIds,
                    closedWindowIds,
                    rolledBack: false
                };
            } catch (error) {
                // Roll back replacement windows whose original still survives; keep a replacement only if its original window was already closed during the close phase.
                let survivingIds = new Set();
                let survivingIdsAreAuthoritative = false;
                try {
                    const current = (await runtime.getAll()) ?? [];
                    survivingIds = new Set(current.map(win => win?.id));
                    // getAll() succeeded, so its returned window id set is authoritative. When it fails we only have
                    // the cached pre-restore window ids and must keep trusting kept replacements by construction.
                    survivingIdsAreAuthoritative = true;
                } catch {
                    survivingIds = new Set(existingIds);
                }
                // Rollback edits only bindings this restore owns (closed originals and replacement windows). Concurrent
                // binds on unrelated windows committed during the restore must survive instead of being replaced by a
                // whole-map snapshot captured before the restore began. A null value means "delete this owned key".
                const rollbackOwnedBindings = new Map();
                const closedWindowIdSet = new Set(closedWindowIds);
                const keptReplacementIds = new Set();
                const removedReplacementIds = new Set();
                for (const closedWindowId of closedWindowIds) rollbackOwnedBindings.set(String(closedWindowId), null);
                for (const replacement of replacements) {
                    const replacementKey = String(replacement.windowId);
                    const originalSurvives = replacement.originalWindowId === null
                        ? true
                        : (!closedWindowIdSet.has(replacement.originalWindowId) && survivingIds.has(replacement.originalWindowId));
                    if (!originalSurvives) {
                        // The original closed, so this replacement remains the live binding for its session
                        // unless the authoritative rollback snapshot below proves it also disappeared externally.
                        rollbackOwnedBindings.set(replacementKey, replacement.sessionId);
                        keptReplacementIds.add(replacement.windowId);
                        continue;
                    }
                    try {
                        await runtime.remove(replacement.windowId);
                        removedReplacementIds.add(replacement.windowId);
                    } catch (rollbackError) {
                        console.warn(`[SessionService] Failed to roll back replacement window ${replacement.windowId}`, rollbackError);
                    }
                    if (replacement.previousBinding !== null && replacement.previousBinding !== undefined) {
                        rollbackOwnedBindings.set(replacementKey, replacement.previousBinding);
                    } else {
                        rollbackOwnedBindings.set(replacementKey, null);
                    }
                }
                // With an authoritative open-window snapshot, drop kept replacements that also disappeared externally
                // (for example the user closed the replacement while rollback was pending) from the rollback binding
                // map, so persisted windowToSession and lastBoundWindowId never disagree about surviving windows.
                if (survivingIdsAreAuthoritative) {
                    for (const keptWindowId of keptReplacementIds) {
                        if (!survivingIds.has(keptWindowId)) {
                            rollbackOwnedBindings.set(String(keptWindowId), null);
                        }
                    }
                }
                const applyOwnedBindings = baseMap => {
                    const next = { ...(baseMap ?? {}) };
                    for (const [key, value] of rollbackOwnedBindings) {
                        if (value === null) delete next[key];
                        else next[key] = value;
                    }
                    return next;
                };
                let rollbackMap = null;
                try {
                    const rollbackResult = await this.mutatePersistedState(draft => {
                        const currentMap = draft.windowToSession && typeof draft.windowToSession === 'object' ? draft.windowToSession : {};
                        const nextMap = { ...currentMap };
                        let changed = false;
                        for (const [key, value] of rollbackOwnedBindings) {
                            if (value === null) {
                                if (Object.prototype.hasOwnProperty.call(nextMap, key)) {
                                    delete nextMap[key];
                                    changed = true;
                                }
                            } else if (nextMap[key] !== value) {
                                nextMap[key] = value;
                                changed = true;
                            }
                        }
                        if (changed) draft.windowToSession = nextMap;
                        // Return the final committed draft map (including concurrent unrelated binds) for metadata derivation.
                        return { changedKeys: changed ? ['windowToSession'] : [], windowToSession: { ...draft.windowToSession } };
                    });
                    rollbackMap = rollbackResult?.windowToSession ?? null;
                } catch (persistError) {
                    console.error('[SessionService] Failed to persist rollback state after workspace restore failure', persistError);
                }
                if (!rollbackMap) rollbackMap = applyOwnedBindings(this.windowToSession);
                // Derive every session's live bound window from the finalized rollbackMap, keeping only windows that still
                // exist (a surviving original window or a kept replacement whose original was already closed) in O(W + R) time.
                // When getAll() succeeded, a kept replacement counts as surviving only if its id is in that authoritative
                // set; when getAll() failed, the cached fallback cannot observe replacement ids, so kept replacements survive.
                const isWindowOpen = windowId => {
                    if (!Number.isSafeInteger(windowId)) return false;
                    if (closedWindowIdSet.has(windowId) || removedReplacementIds.has(windowId)) return false;
                    if (survivingIdsAreAuthoritative) return survivingIds.has(windowId);
                    if (keptReplacementIds.has(windowId)) return true;
                    return survivingIds.has(windowId);
                };
                const liveBoundWindowsBySession = new Map();
                for (const [key, boundSessionId] of Object.entries(rollbackMap)) {
                    if (boundSessionId === null || boundSessionId === undefined) continue;
                    const boundWindowId = Number(key);
                    if (!isWindowOpen(boundWindowId)) continue;
                    const sessionKey = String(boundSessionId);
                    const boundWindows = liveBoundWindowsBySession.get(sessionKey) ?? [];
                    boundWindows.push(boundWindowId);
                    liveBoundWindowsBySession.set(sessionKey, boundWindows);
                }
                // Restore lastBoundWindowId for every session bound during restore so no session points at a closed or rolled-back replacement window.
                for (const replacement of replacements) {
                    if (!replacement.bound) continue;
                    const liveBoundWindows = liveBoundWindowsBySession.get(String(replacement.sessionId)) ?? [];
                    const previousWindowId = replacement.previousLastBoundWindow ?? null;
                    let restoredLastBoundWindowId = null;
                    if (liveBoundWindows.length > 0) {
                        // Prefer the pre-restore window when it is still live and bound; otherwise use the live kept replacement.
                        restoredLastBoundWindowId = previousWindowId !== null && liveBoundWindows.includes(previousWindowId)
                            ? previousWindowId
                            : liveBoundWindows[0];
                    }
                    try {
                        const metaReceipt = await this.repository.updateSessionMeta(replacement.sessionId, { lastBoundWindowId: restoredLastBoundWindowId });
                        if (metaReceipt && typeof metaReceipt === 'object' && metaReceipt.materialized) await metaReceipt.materialized;
                    } catch (metaError) {
                        console.warn(`[SessionService] Failed to restore lastBoundWindowId for session ${replacement.sessionId} after workspace restore failure`, metaError);
                    }
                }
                // Never silently lose a previously pending workspace tracking timer when a restore fails and rolls back.
                if (workspaceTimerCleared) this.scheduleWorkspaceUpdate();
                throw error;
            }
        } finally {
            this.restoringWorkspace = false;
        }
    }

    /** Debounced bounded workspace tracking; timers are injectable and Node timeouts are unref'd so tests exit cleanly. */
    scheduleWorkspaceUpdate(delayMs = 1000) {
        if (this.workspaceUpdateTimer !== null) {
            this.timers.clearTimeout(this.workspaceUpdateTimer);
            this.workspaceUpdateTimer = null;
        }
        const delay = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 1000;
        const handle = this.timers.setTimeout(() => {
            this.workspaceUpdateTimer = null;
            this.trackCurrentWorkspace().catch(error => {
                console.error('[SessionService] Workspace tracking failed', error);
            });
        }, delay);
        if (handle && typeof handle.unref === 'function') handle.unref();
        this.workspaceUpdateTimer = handle ?? null;
        return handle;
    }

    /** Tracks the current non-trivial workspace into bounded history and lastKnownWorkspace without keeping N logical arrays. */
    async trackCurrentWorkspace() {
        const result = await this.mutatePersistedState(async draft => {
            // Snapshot and triviality reads run inside the serialized queue so a paused binding/legacy CAS committed ahead
            // of this task is reflected and cannot be overwritten by a stale pre-queue workspace snapshot.
            const snapshot = this.#buildWorkspaceSnapshot(draft.windowToSession);
            if (!snapshot) return { changedKeys: [], tracked: null };
            const trivial = await this.isWorkspaceTrivial(snapshot);
            if (trivial) return { changedKeys: [], tracked: null };
            const tracked = { ...snapshot, isTrivial: false };
            const history = Array.isArray(draft.workspaceHistory) ? draft.workspaceHistory : [];
            const last = history.length > 0 ? history[history.length - 1] : null;
            if (last && sameSessionStructure(last, tracked)) {
                const nextHistory = [...history];
                nextHistory[nextHistory.length - 1] = { ...last, ...clone(tracked), id: last.id ?? tracked.id };
                draft.workspaceHistory = nextHistory;
            } else {
                draft.workspaceHistory = this.#appendWorkspaceHistoryEntry(history, tracked, draft.historySize);
            }
            draft.lastKnownWorkspace = clone(tracked);
            return { changedKeys: ['workspaceHistory', 'lastKnownWorkspace'], tracked };
        });
        return result?.tracked ?? null;
    }

    /** Returns a deep-copied view of the service's persisted state for tests and diagnostics. */
    getStorageSnapshot() {
        return {
            windowToSession: { ...this.windowToSession },
            workspaceHistory: clone(this.workspaceHistory ?? []),
            favoriteWorkspaces: clone(this.favoriteWorkspaces ?? []),
            lastKnownWorkspace: clone(this.lastKnownWorkspace ?? null),
            historySize: this.historySize
        };
    }

    #requireWindowId(windowId) {
        const numeric = typeof windowId === 'number' ? windowId : Number(windowId);
        if (!Number.isSafeInteger(numeric)) throw new TypeError('windowId must be a safe integer');
        return numeric;
    }

    #requireSessionId(sessionId) {
        if (typeof sessionId === 'string' && sessionId.length > 0) return sessionId;
        if (typeof sessionId === 'number' && Number.isFinite(sessionId)) return String(sessionId);
        throw new TypeError('sessionId must be a non-empty string');
    }

    async #requireSession(sessionId) {
        const session = await this.repository.getSession(sessionId);
        if (!session) throw makeCodedError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
        return session;
    }

    #isWorkspaceBridgeUrl(url) {
        if (typeof url !== 'string' || url.length === 0) return false;
        let expected = null;
        try {
            const candidate = this.chrome?.runtime?.getURL?.('mru/popup.html?bridge=workspace');
            if (typeof candidate === 'string' && candidate.length > 0) expected = candidate;
        } catch (error) {
            console.warn('[SessionService] Failed to resolve internal bridge URL for classification', error);
        }
        if (expected) {
            if (url === expected) return true;
            // A bridge URL can acquire extra query parameters or a hash while remaining the same workspace bridge page.
            if (url.startsWith(`${expected}&`) || url.startsWith(`${expected}#`)) return true;
        }
        // Regex fallback covers runtimes without chrome.runtime.getURL and non-canonical query parameter ordering.
        return /\/mru\/popup\.html\?[^#]*\bbridge=workspace\b/.test(url);
    }

    #isInternalOrProtectedTab(tab) {
        if (!tab || typeof tab !== 'object') return true;
        if (this.protectedBridgeTabIds.has(tab.id)) return true;
        // Workspace bridge URLs are an intrinsic SessionService detail: classify them as internal even when liveSync
        // reports otherwise or when a stale bridge id is not in protectedBridgeTabIds (for example after a restart).
        if (this.#isWorkspaceBridgeUrl(tab.url) || this.#isWorkspaceBridgeUrl(tab.pendingUrl)) return true;
        if (tab.internal === true || tab.isInternal === true || tab.ignored === true) return true;
        if (this.liveSync && typeof this.liveSync.isInternalTab === 'function') {
            try {
                if (this.liveSync.isInternalTab(tab) === true) return true;
            } catch (error) {
                console.warn('[SessionService] liveSync.isInternalTab hook failed', error);
            }
        }
        return false;
    }

    #collectBridgeTabIds(tabs) {
        const bridgeTabIds = [];
        const seen = new Set();
        for (const tab of Array.isArray(tabs) ? tabs : []) {
            if (!tab || !Number.isSafeInteger(tab.id) || seen.has(tab.id)) continue;
            const isProtectedBridge = this.protectedBridgeTabIds.has(tab.id);
            const isBridgeUrl = this.#isWorkspaceBridgeUrl(tab.url) || this.#isWorkspaceBridgeUrl(tab.pendingUrl);
            if (!isProtectedBridge && !isBridgeUrl) continue;
            seen.add(tab.id);
            bridgeTabIds.push(tab.id);
        }
        return bridgeTabIds;
    }

    async #queryNativeTabs(windowId) {
        if (!this.chrome?.tabs?.query) return [];
        const tabs = await this.chrome.tabs.query({ windowId });
        return Array.isArray(tabs) ? tabs : [];
    }

    async #queryTabIdsForWindow(windowId) {
        try {
            const tabs = await this.#queryNativeTabs(windowId);
            return tabs.map(tab => tab?.id).filter(id => Number.isSafeInteger(id));
        } catch {
            return [];
        }
    }

    async #syncLiveWindow(windowId, sessionId) {
        if (!this.liveSync || typeof this.liveSync.syncWindowToSession !== 'function') return;
        const protectedIds = [...this.protectedBridgeTabIds];
        if (protectedIds.length > 0) {
            await this.liveSync.syncWindowToSession(windowId, sessionId, { excludeNativeTabIds: protectedIds });
        } else {
            await this.liveSync.syncWindowToSession(windowId, sessionId);
        }
    }

    async #resolveMountCandidate(session) {
        if (!session) return null;
        const sessionId = session.sessionId;
        let candidate = null;
        const lastActiveId = session.lastActiveLogicalId ?? null;
        if (lastActiveId) {
            const node = await this.repository.getNode(lastActiveId);
            if (node && node.sessionId === sessionId) candidate = node;
        }
        if (candidate) {
            // A last-active group record descends to its first logical tab so liveSync always receives a mountable tab id.
            if (candidate.kind === 'tab') return candidate;
            const visited = new Set([candidate.logicalId]);
            let child = await this.repository.getFirstContainerItem(candidate.logicalId);
            while (child && child.kind === 'group' && !visited.has(child.logicalId)) {
                visited.add(child.logicalId);
                child = await this.repository.getFirstContainerItem(child.logicalId);
            }
            return child && child.kind === 'tab' ? child : null;
        }
        let first = await this.repository.getFirstContainerItem(sessionId);
        const visited = new Set();
        while (first && first.kind === 'group' && !visited.has(first.logicalId)) {
            visited.add(first.logicalId);
            first = await this.repository.getFirstContainerItem(first.logicalId);
        }
        return first && first.kind === 'tab' ? first : null;
    }

    #resolveBridgeUrl(explicitBridgeUrl) {
        if (typeof explicitBridgeUrl === 'string' && explicitBridgeUrl.length > 0) return explicitBridgeUrl;
        try {
            if (this.chrome?.runtime && typeof this.chrome.runtime.getURL === 'function') {
                const internalUrl = this.chrome.runtime.getURL('mru/popup.html?bridge=workspace');
                if (typeof internalUrl === 'string' && internalUrl.length > 0) return internalUrl;
            }
        } catch (error) {
            console.warn('[SessionService] Failed to resolve internal bridge URL; falling back to about:blank', error);
        }
        return 'about:blank';
    }

    /** Keeps both protection trackers in sync whenever a bridge tab must remain alive. */
    #ensureBridgeProtection(tabId) {
        this.protectedBridgeTabIds.add(tabId);
        try {
            this.liveSync?.addProtectedTabId?.(tabId);
        } catch (error) {
            console.warn('[SessionService] liveSync.addProtectedTabId hook failed', error);
        }
    }

    /** Releases both protection trackers whenever a bridge tab closes or is confirmed gone. */
    #releaseBridgeProtection(tabId) {
        this.protectedBridgeTabIds.delete(tabId);
        try {
            this.liveSync?.removeProtectedTabId?.(tabId);
        } catch (error) {
            console.warn('[SessionService] liveSync.removeProtectedTabId hook failed', error);
        }
    }

    /**
     * Returns true only when a focusOrMountLogicalTab result proves the candidate logical tab is attached to a native
     * tab inside the target replacement window. Used by restoreWorkspace so mountedLogicalId is never reported for
     * skipped/conflict/focus-failed outcomes, a focus result located in another window, or a repository mapping that
     * does not point the returned native tab at the candidate logical record.
     */
    #isMountAttachedInReplacementWindow(result, windowId, logicalId) {
        if (!result || typeof result !== 'object') return false;
        if (result.action !== 'mounted' && result.action !== 'focused') return false;
        if (result.logicalId !== logicalId) return false;
        if (result.windowId !== windowId) return false;
        if (!Number.isSafeInteger(result.tabId)) return false;
        const liveMapping = this.repository?.liveByNativeTabId;
        if (liveMapping && typeof liveMapping.get === 'function' && liveMapping.get(result.tabId) !== logicalId) return false;
        return true;
    }

    /**
     * Defensively detaches live links owned by old windows that restoreWorkspace has just confirmed closed. Chrome
     * normally emits tabs.onRemoved for every tab of a removed window, which detaches the link asynchronously; if that
     * event is delayed or never delivered, a liveLinks row could keep pointing into a destroyed window and mislead later
     * focus/mount decisions. Only links whose recorded window is in closedWindowIds and whose native tab is affirmatively
     * confirmed absent are detached, and expectedLogicalId prevents detaching a live record whose native id was recycled
     * or reassigned to another logical owner during a racing onRemoved handler.
     */
    async #detachLiveLinksInClosedWindows(closedWindowIds) {
        if (!Array.isArray(closedWindowIds) || closedWindowIds.length === 0) return;
        const repository = this.repository;
        if (!repository || typeof repository.getLiveLinksForWindow !== 'function' || typeof repository.detachLive !== 'function') return;
        for (const closedWindowId of closedWindowIds) {
            if (!Number.isSafeInteger(closedWindowId)) continue;
            let links;
            try {
                links = await repository.getLiveLinksForWindow(closedWindowId);
            } catch (error) {
                console.warn(`[SessionService] Failed to read live links for closed restore window ${closedWindowId}`, error);
                continue;
            }
            for (const link of Array.isArray(links) ? links : []) {
                if (!link || !Number.isSafeInteger(link.nativeTabId) || !Number.isSafeInteger(link.windowId)) continue;
                if (link.windowId !== closedWindowId) continue;
                const confirmedAbsent = await this.#isNativeTabConfirmedAbsent(link.nativeTabId);
                if (!confirmedAbsent) continue;
                try {
                    const detachOptions = typeof link.logicalId === 'string' && link.logicalId.length > 0
                        ? { expectedLogicalId: link.logicalId }
                        : {};
                    const detachReceipt = await repository.detachLive(link.nativeTabId, detachOptions);
                    if (detachReceipt?.materialized) await detachReceipt.materialized;
                } catch (error) {
                    console.warn(`[SessionService] Failed to detach closed-window live link ${link.nativeTabId}`, error);
                }
            }
        }
    }

    /**
     * Returns true only when Chrome affirmatively confirms the native tab no longer exists. A transient tabs.get
     * rejection (for example while Chrome tears down or moves a tab) is not absence, so it falls through to a single
     * global chrome.tabs.query({}) check mirroring LiveTabSync's liveness convention. If both reads fail or return
     * unusable results, liveness is uncertain and false is returned so callers keep bridge protection intact and
     * closed-window live-link cleanup preserves uncertain links.
     */
    async #isNativeTabConfirmedAbsent(tabId) {
        if (typeof this.chrome?.tabs?.get === 'function') {
            try {
                const result = await this.chrome.tabs.get(tabId);
                if (Array.isArray(result)) {
                    if (result.length > 0) return false;
                } else if (result && typeof result === 'object') {
                    return false;
                }
            } catch {
                // Transient rejection: confirm absence through the authoritative global tab list below.
            }
        }
        if (typeof this.chrome?.tabs?.query === 'function') {
            try {
                const allTabs = await this.chrome.tabs.query({});
                if (Array.isArray(allTabs)) {
                    return !allTabs.some(tab => tab && tab.id === tabId);
                }
            } catch {
                // Global query failed too: liveness remains uncertain and protection is kept below.
            }
        }
        return false;
    }

    /**
     * Prunes protected bridge ids that are absent from the window's current native tab snapshot and affirmatively
     * confirmed absent from Chrome. A transient tabs.get rejection alone never establishes absence: only a successful
     * global chrome.tabs.query({}) omitting the id confirms closure, matching LiveTabSync's liveness convention. A
     * retained protected bridge from an earlier failed switch can be closed externally by the user before the next
     * switch; keeping its id in protectedBridgeTabIds or liveSync's protected set would make LiveTabSync classify a
     * later unrelated native tab with that recycled id as internal. IDs that are still present in this window, still
     * alive in another window, or whose liveness is uncertain keep their protection untouched.
     */
    async #pruneDeadBridgeProtection(nativeTabs) {
        const windowTabIds = new Set();
        for (const tab of Array.isArray(nativeTabs) ? nativeTabs : []) {
            if (tab && Number.isSafeInteger(tab.id)) windowTabIds.add(tab.id);
        }
        const candidateIds = new Set(this.protectedBridgeTabIds);
        // Union with liveSync's public protected set so an adapter that registered an id directly is also pruned
        // while the canonical SessionService tracking set stays the source of truth for new entries.
        const liveProtectedIds = this.liveSync?.protectedTabIds;
        if (liveProtectedIds instanceof Set) {
            for (const tabId of liveProtectedIds) {
                if (Number.isSafeInteger(tabId)) candidateIds.add(tabId);
            }
        }
        for (const tabId of candidateIds) {
            if (windowTabIds.has(tabId)) continue;
            // Release only on confirmed absence; uncertain liveness keeps protection so a live id is never unprotected.
            const confirmedAbsent = await this.#isNativeTabConfirmedAbsent(tabId);
            if (confirmedAbsent) {
                this.#releaseBridgeProtection(tabId);
            } else if (!this.protectedBridgeTabIds.has(tabId)) {
                // A live or uncertain protected id must stay tracked consistently in both protection sets.
                this.#ensureBridgeProtection(tabId);
            }
        }
    }

    async #createBridgeTab(windowId, url) {
        if (!this.chrome?.tabs?.create) throw new Error('Cannot create session-switch bridge tab: chrome.tabs.create unavailable');
        const tab = await this.chrome.tabs.create({ windowId, url, active: true });
        if (!tab || !Number.isSafeInteger(tab.id)) throw new Error('Cannot create session-switch bridge tab');
        this.#ensureBridgeProtection(tab.id);
        return tab;
    }

    async #closeBridgeTab(tabId) {
        if (tabId === null || tabId === undefined) return false;
        try {
            await this.chrome.tabs.remove(tabId);
            this.#releaseBridgeProtection(tabId);
            return true;
        } catch (error) {
            // If the bridge tab no longer exists, release protection in both trackers; otherwise keep it protected and report the failure.
            try {
                if (this.chrome?.tabs?.get) {
                    await this.chrome.tabs.get(tabId);
                } else {
                    throw error;
                }
            } catch {
                this.#releaseBridgeProtection(tabId);
                return true;
            }
            console.warn(`[SessionService] Unable to close bridge tab ${tabId}`, error);
            return false;
        }
    }

    /**
     * Closes every bridge tab tracked by one switch whenever the window would still retain at least one native tab.
     * Extra stale protected bridges are removed even when no target is mounted; one protected bridge survives if the
     * tracked bridges are the only tabs left so Chrome never receives a last-tab removal that destroys the window.
     */
    async #cleanupBridgeTabs(windowId, bridgeTabIds) {
        const trackedBridgeTabIds = [];
        const seen = new Set();
        for (const rawTabId of Array.isArray(bridgeTabIds) ? bridgeTabIds : []) {
            const numericTabId = Number(rawTabId);
            if (!Number.isSafeInteger(numericTabId) || seen.has(numericTabId)) continue;
            seen.add(numericTabId);
            trackedBridgeTabIds.push(numericTabId);
        }
        if (trackedBridgeTabIds.length === 0) return { bridgeClosed: false, closedBridgeIds: [] };
        let tabs;
        try {
            tabs = await this.#queryNativeTabs(windowId);
        } catch (error) {
            console.warn('[SessionService] Failed to inspect window before bridge cleanup', error);
            for (const tabId of trackedBridgeTabIds) this.#ensureBridgeProtection(tabId);
            return { bridgeClosed: false, closedBridgeIds: [] };
        }
        const liveTabIds = tabs.map(tab => tab?.id).filter(id => id !== undefined && id !== null);
        const liveNumericIds = new Set(liveTabIds.map(id => Number(id)));
        const trackedNumericIds = new Set(trackedBridgeTabIds);
        const hasOtherNativeTab = liveTabIds.some(id => !trackedNumericIds.has(Number(id)));
        let survivorBridgeId = null;
        if (!hasOtherNativeTab) {
            // Prefer the reused or newly created primary bridge as the survivor when no other tab keeps the window alive.
            const liveTrackedBridgeId = trackedBridgeTabIds.find(tabId => liveNumericIds.has(tabId));
            if (liveTrackedBridgeId !== undefined) survivorBridgeId = liveTrackedBridgeId;
        }
        const closedBridgeIds = [];
        for (const tabId of trackedBridgeTabIds) {
            if (!this.protectedBridgeTabIds.has(tabId)) this.#ensureBridgeProtection(tabId);
            if (survivorBridgeId !== null && tabId === survivorBridgeId) continue;
            if (!liveNumericIds.has(tabId)) {
                // Bridge tab already vanished (or the window was destroyed); release stale protection in both sets.
                this.#releaseBridgeProtection(tabId);
                closedBridgeIds.push(tabId);
                continue;
            }
            if (await this.#closeBridgeTab(tabId)) closedBridgeIds.push(tabId);
        }
        return {
            bridgeClosed: closedBridgeIds.length === trackedBridgeTabIds.length,
            closedBridgeIds
        };
    }

    async #restoreBindingAfterFailedSwitch(windowId, previousBindingSnapshot, targetSessionId, previousTargetLastBoundWindow) {
        const key = String(windowId);
        try {
            await this.mutatePersistedState(draft => {
                if (previousBindingSnapshot.has) draft.windowToSession[key] = previousBindingSnapshot.value;
                else delete draft.windowToSession[key];
                return { changedKeys: ['windowToSession'] };
            });
        } catch (error) {
            console.error('[SessionService] Failed to persist restored window binding after switch failure', error);
        }
        try {
            const receipt = await this.repository.updateSessionMeta(targetSessionId, { lastBoundWindowId: previousTargetLastBoundWindow });
            if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
        } catch (error) {
            console.warn('[SessionService] Failed to restore target lastBoundWindowId after switch failure', error);
        }
    }

    async #ensureBindingRestoredIfDiverged(windowId, previousBindingSnapshot) {
        const key = String(windowId);
        try {
            // Compare inside the serialized queue so a newer concurrent binding committed while a failed switch was unwinding is never reverted.
            await this.mutatePersistedState(draft => {
                const hasCurrent = Object.prototype.hasOwnProperty.call(draft.windowToSession, key);
                const currentValue = hasCurrent ? draft.windowToSession[key] : undefined;
                const same = hasCurrent === previousBindingSnapshot.has && (!hasCurrent || currentValue === previousBindingSnapshot.value);
                if (same) return { changedKeys: [] };
                if (previousBindingSnapshot.has) draft.windowToSession[key] = previousBindingSnapshot.value;
                else delete draft.windowToSession[key];
                return { changedKeys: ['windowToSession'] };
            });
        } catch (error) {
            console.error('[SessionService] Failed to persist restored window binding after switch failure', error);
        }
    }

    #getWindowRuntime() {
        const windows = this.chrome?.windows;
        const overrides = this.windowRuntime && typeof this.windowRuntime === 'object' ? this.windowRuntime : null;
        const pick = (names) => {
            if (!overrides) return null;
            for (const name of names) {
                if (typeof overrides[name] === 'function') return (...args) => overrides[name](...args);
            }
            return null;
        };
        const getAll = pick(['getAll', 'getAllWindows', 'listWindows', 'getWindows'])
            ?? (typeof windows?.getAll === 'function' ? () => windows.getAll() : null);
        const create = pick(['create', 'createWindow'])
            ?? (typeof windows?.create === 'function' ? data => windows.create(data) : null);
        const remove = pick(['remove', 'removeWindow', 'closeWindow'])
            ?? (typeof windows?.remove === 'function' ? id => windows.remove(id) : null);
        const update = pick(['update', 'updateWindow'])
            ?? (typeof windows?.update === 'function' ? (id, info) => windows.update(id, info) : undefined);
        const focus = pick(['focus', 'focusWindow', 'focusWindowById']);
        if (!getAll || !create || !remove) {
            throw new Error('chrome.windows API or windowRuntime hooks are unavailable for workspace restore');
        }
        return { getAll, create, remove, update, focus: focus ?? undefined };
    }

    /** Pure bounded history append used inside serialized state mutators (never touches instance state before storage commits). */
    #appendWorkspaceHistoryEntry(history, entry, historySize) {
        const limit = normalizeHistorySize(historySize);
        const next = Array.isArray(history) ? [...history] : [];
        next.push(clone(entry));
        return next.length > limit ? next.slice(-limit) : next;
    }

    async #notifySessionBound(windowId, sessionId) {
        const bridge = this.eventBridge;
        if (!bridge || typeof bridge.sessionBound !== 'function') return;
        try {
            await bridge.sessionBound(windowId, sessionId);
        } catch (error) {
            console.warn('[SessionService] Session bound notification failed', error);
        }
    }

    async #notifySessionListChangedSafely() {
        const bridge = this.eventBridge;
        if (!bridge || typeof bridge.notifySessionListChanged !== 'function') return;
        try {
            await bridge.notifySessionListChanged();
        } catch (error) {
            console.warn('[SessionService] Session list notification failed', error);
        }
    }

    async #notifyHistoryUpdatedSafely() {
        const bridge = this.eventBridge;
        if (!bridge || typeof bridge.notifyHistoryUpdated !== 'function') return;
        try {
            await bridge.notifyHistoryUpdated();
        } catch (error) {
            console.warn('[SessionService] Workspace history notification failed', error);
        }
    }
}

export default SessionService;

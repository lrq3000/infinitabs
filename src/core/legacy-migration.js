// Resumable one-time migration from legacy bookmark-backed InfiniTabs state to UUID logical sessions.
//
// Legacy installations persisted `windowToSession` values and workspace snapshot `sessions[].sessionId` entries as bookmark folder IDs (for example "12" or numeric 12). The redesigned core stores UUID `sessionId`s in IndexedDB and maps session bookmark folders through `shadowContainers`. This module converts those legacy references without ever writing, moving or deleting bookmark folders: bookmark subtree reads stay encapsulated in the injected BookmarkImporter, and persistence is limited to `chrome.storage.local` plus repository/importer APIs.
//
// Background execution invariant: `prepare()` performs only bounded local storage/repository reads and fast-path completion (no bookmark API calls). `execute()` runs discovery/import in the background, yielding between folders, publishing bounded progress through `onProgress`, and holding no repository mutation lock across folders. Each folder import holds the exclusive repository mutation lock only for that folder, so live window actions commit between folders.
//
// Resumability invariant: `legacyMigration.v1` stores `{ completedLegacyFolderIds, done, sessionMap, bookmarkRootScanDone }` in `chrome.storage.local`; the compact `legacyMigration.v1.pendingImport` `{ legacyFolderId, bookmarkFolderId, sessionId, startedAt }` pointer is persisted before the first domain write of each fresh folder and kept through pause or failed-folder cleanup so retries re-drive that exact session id. Recovery promotes a complete pending import (session row + root container + every node/group shadow mapping) without re-importing, but never cleans a pending session when cancellation was requested or the shadow index read failed; an incomplete pending import is cleaned only for that explicit session id. Cleanup failure propagates as migration failure with pointer and session id intact, and catalog membership under matching roots is authoritative so referenced folders outside InfiniTabs roots are stale without reading their subtrees.
//
// Coexistence invariant: background import runs after open windows are bound to independent fresh sessions. Window/workspace/favorite mutations, binding/switch rollbacks, deleted-session pruning and clean-shutdown clears go through SessionService's single serialized state queue (mutator, changed-key storage write, then memory commit), and migration applies guarded compare-and-set updates only to entries still holding a raw legacy value captured at prepare. Importer admin operations are serialized and share a mapping revision token (importer counter plus committed shadow-store revision) so the shared shadow index refreshes after external restores/admin writes instead of duplicating sessions; fenced shadow admin messages fail fast with retryable `BOOKMARK_SHADOW_BUSY`.

import { normalizeLegacyMigrationStatus } from './legacy-migration-status.js';

const STORAGE_KEYS = ['windowToSession', 'workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace', 'legacyMigration.v1'];
const CHECKPOINT_KEY = 'legacyMigration.v1';
// Pending import pointer lives in its own constant-size key so per-folder checkpoint updates do not rewrite growing
// completed/sessionMap collections. The aggregate legacyMigration.v1 checkpoint is written on completion or failure.
const PENDING_CHECKPOINT_KEY = 'legacyMigration.v1.pendingImport';
const LOG_PREFIX = '[InfiniTabs] Legacy migration:';
const MISSING_BOOKMARK_PATTERN = /can't find bookmark|bookmark.*not found|bookmark.*does not exist|invalid bookmark/i;

const cloneValue = value => (value === undefined ? undefined : structuredClone(value));

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function isMissingBookmarkError(error) {
    const messages = [error?.message, error?.cause?.message].filter(message => typeof message === 'string');
    return messages.some(message => MISSING_BOOKMARK_PATTERN.test(message));
}

function defaultCreateUuid() {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
    throw new Error('Legacy migration requires an injected createUuid function when crypto.randomUUID is unavailable');
}

function normalizePendingImport(raw) {
    if (!isPlainObject(raw)) return null;
    const rawFolder = raw.legacyFolderId ?? raw.folderKey ?? raw.bookmarkFolderId;
    const rawBookmarkFolder = raw.bookmarkFolderId ?? raw.folderKey ?? raw.legacyFolderId;
    const sessionId = raw.sessionId;
    if (rawFolder === null || rawFolder === undefined || rawBookmarkFolder === null || rawBookmarkFolder === undefined) return null;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    return {
        legacyFolderId: String(rawFolder),
        bookmarkFolderId: String(rawBookmarkFolder),
        sessionId,
        startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : 0
    };
}

/** Normalizes a persisted checkpoint defensively so corrupt/partial storage never crashes startup. */
function normalizeCheckpoint(raw) {
    const source = isPlainObject(raw) ? raw : {};
    const sessionMap = {};
    if (isPlainObject(source.sessionMap)) {
        for (const [legacyId, sessionId] of Object.entries(source.sessionMap)) {
            if (typeof sessionId === 'string' && sessionId.length > 0) sessionMap[String(legacyId)] = sessionId;
        }
    }
    const completedLegacyFolderIds = [];
    const seen = new Set();
    for (const rawId of Array.isArray(source.completedLegacyFolderIds) ? source.completedLegacyFolderIds : []) {
        if (rawId === null || rawId === undefined) continue;
        const key = String(rawId);
        if (seen.has(key)) continue;
        seen.add(key);
        completedLegacyFolderIds.push(key);
    }
    return {
        completedLegacyFolderIds,
        done: source.done === true,
        sessionMap,
        bookmarkRootScanDone: source.bookmarkRootScanDone === true,
        pendingImport: normalizePendingImport(source.pendingImport)
    };
}

/** Normalizes a persisted windowToSession map without reinterpreting legacy values. */
function normalizeWindowMap(raw) {
    const map = {};
    if (!isPlainObject(raw)) return map;
    for (const [key, value] of Object.entries(raw)) {
        if (value === null || value === undefined || value === '') continue;
        const numericKey = Number(key);
        // SessionService persists numeric-string window keys; keep non-numeric defensive keys intact for compatibility.
        map[Number.isFinite(numericKey) ? String(numericKey) : String(key)] = value;
    }
    return map;
}

/**
 * Extracts the newly created/reused UUID sessionId from BookmarkImporter.importInitialFromBookmarks' return value.
 * Verified importer return shape: Array<{ sessionId, bookmarkFolderId, nodeCount }>. Object/map shapes are accepted defensively so a partial refactor or injected importer never breaks migration.
 */
export function extractImportedSessionId(mappings, legacyFolderId) {
    const legacyKey = String(legacyFolderId);
    const pick = entry => {
        if (typeof entry === 'string' && entry.length > 0) return entry;
        if (isPlainObject(entry) && typeof entry.sessionId === 'string' && entry.sessionId.length > 0) return entry.sessionId;
        return null;
    };
    if (Array.isArray(mappings)) {
        const matching = mappings.find(entry => isPlainObject(entry)
            && entry.bookmarkFolderId !== undefined && entry.bookmarkFolderId !== null
            && String(entry.bookmarkFolderId) === legacyKey);
        return pick(matching) ?? pick(mappings.find(entry => pick(entry) !== null));
    }
    if (isPlainObject(mappings)) {
        if (Object.prototype.hasOwnProperty.call(mappings, legacyKey)) {
            const direct = pick(mappings[legacyKey]);
            if (direct) return direct;
        }
        const direct = pick(mappings);
        if (direct) return direct;
        for (const value of Object.values(mappings)) {
            const nested = pick(value);
            if (nested) return nested;
        }
    }
    return null;
}

/** Reads a snapshot's session references from the verified SessionService workspace shape `{ sessions: [{ sessionId, windowId }] }` plus a defensive top-level `sessionId`. */
function collectSnapshotSessionReferences(snapshot, target) {
    if (!isPlainObject(snapshot)) return;
    if (Array.isArray(snapshot.sessions)) {
        for (const entry of snapshot.sessions) {
            if (!isPlainObject(entry)) continue;
            const value = entry.sessionId;
            if (value === null || value === undefined || value === '') continue;
            target(value);
        }
    }
    if (snapshot.sessionId !== null && snapshot.sessionId !== undefined && snapshot.sessionId !== '') target(snapshot.sessionId);
}

/** Iterates stored workspace snapshot records across array or map collection shapes, keeping the original shape on write-back. */
function forEachWorkspaceSnapshot(storageValue, visitor) {
    if (Array.isArray(storageValue)) {
        for (const snapshot of storageValue) visitor(snapshot);
        return;
    }
    if (isPlainObject(storageValue)) {
        for (const snapshot of Object.values(storageValue)) visitor(snapshot);
    }
}

/**
 * Coordinates the legacy bookmark-folder ID -> UUID sessionId migration.
 * All bookmark subtree reads are delegated to the injected BookmarkImporter; this class never touches `chrome.bookmarks`.
 */
export class LegacyMigrator {
    constructor({
        repository,
        chrome,
        importer = null,
        mru = null,
        sessionService = null,
        logger = console,
        rootFolderTitle = 'InfiniTabs Sessions',
        onProgress = null,
        createUuid = null,
        yieldToEventLoop = null,
        shouldContinue = null,
        operationDelayMs = 0,
        clock = () => Date.now(),
        additionalWorkspaceSnapshots = []
    } = {}) {
        if (!repository || typeof repository.getSession !== 'function' || typeof repository.listSessions !== 'function') {
            throw new TypeError('runLegacyMigration requires a LogicalRepository-compatible repository');
        }
        if (!chrome || !chrome.storage || !chrome.storage.local
            || typeof chrome.storage.local.get !== 'function' || typeof chrome.storage.local.set !== 'function') {
            throw new TypeError('runLegacyMigration requires chrome.storage.local with promise-based get/set');
        }
        this.repository = repository;
        this.chrome = chrome;
        this.importer = importer ?? null;
        this.mru = mru ?? null;
        this.sessionService = sessionService ?? null;
        this.logger = logger ?? console;
        this.rootFolderTitle = typeof rootFolderTitle === 'string' && rootFolderTitle.length > 0 ? rootFolderTitle : 'InfiniTabs Sessions';
        this.onProgress = typeof onProgress === 'function' ? onProgress : null;
        this.createUuid = typeof createUuid === 'function' ? createUuid : defaultCreateUuid;
        this.yieldToEventLoop = typeof yieldToEventLoop === 'function'
            ? yieldToEventLoop
            : () => new Promise(resolve => setTimeout(resolve, 0));
        this.shouldContinue = typeof shouldContinue === 'function' ? shouldContinue : null;
        this.operationDelayMs = Number.isFinite(operationDelayMs) && operationDelayMs > 0 ? operationDelayMs : 0;
        this.clock = typeof clock === 'function' ? clock : () => Date.now();
        // Startup snapshots captured before a deferred reloadOnRestart restore may no longer be present in storage by
        // retry/enable time if workspace tracking overwrote lastKnownWorkspace; include their raw references here so
        // migration resolves every referenced folder and can translate that captured snapshot explicitly.
        this.additionalWorkspaceSnapshots = Array.isArray(additionalWorkspaceSnapshots)
            ? additionalWorkspaceSnapshots.filter(isPlainObject)
            : [];

        this.sessionMap = {};
        this.completedLegacyFolderIds = new Set();
        this.warnings = [];
        this.warningSet = new Set();
        this.sessionExistsCache = new Map();
        // O(1) index maps built once from one bounded shadowContainers readAll (bounded by session/container count).
        this.containersByBookmark = new Map();
        this.containersById = new Map();
        this.rootBookmarkIdCache = undefined;
        this.rootCandidates = [];
        this.folderTitleByBookmarkId = new Map();
        this.rootFolderIdByFolder = new Map();
        this.bookmarkCatalogFolderIds = [];
        this.primaryRootBookmarkId = null;
        this.bookmarkRootsLoaded = false;
        this.bookmarkRootScanDone = false;
        this.resolvedSessions = new Map();
        this.staleLegacyKeys = new Set();
        this.unresolvedLegacyKeys = new Set();
        this.pendingImport = null;
        this.recoveredPendingSessionIds = new Map();
        this.shadowIndex = null;
        // Distinguishes an actual shadow-index read failure from a minimal injected importer without index support.
        this.shadowIndexLoadFailure = false;
        this.capturedLegacyRefs = new Map();
        this.originalWindowEntries = [];
        this.legacyKeysInOrder = [];
        this.prepared = null;
        this.progressStatus = normalizeLegacyMigrationStatus({ phase: 'idle' });
        this.storageWriteTail = Promise.resolve();
    }

    addWarning(message) {
        if (this.warningSet.has(message)) return;
        this.warningSet.add(message);
        this.warnings.push(message);
        // Keep the diagnostic visible in startup logs without spamming duplicate entries.
        try { this.logger?.warn?.(`${LOG_PREFIX} ${message}`); } catch { /* logger failures never break migration */ }
    }

    #emitProgress(status) {
        const normalized = normalizeLegacyMigrationStatus(status);
        this.progressStatus = normalized;
        if (!this.onProgress) return;
        try {
            this.onProgress({ ...normalized });
        } catch (error) {
            try { this.logger?.warn?.(`${LOG_PREFIX} progress listener failed`, error); } catch { /* ignore */ }
        }
    }

    async #pauseOperation() {
        // Explicit test-only deterministic delay (disabled by default) so browser verification can observe phases.
        if (this.operationDelayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, this.operationDelayMs));
        }
    }

    async #yield() {
        try {
            await this.yieldToEventLoop();
        } catch (error) {
            try { this.logger?.warn?.(`${LOG_PREFIX} yield failed`, error); } catch { /* ignore */ }
        }
    }

    async #cancelled() {
        if (!this.shouldContinue) return false;
        try {
            const allowed = await this.shouldContinue();
            return allowed === false;
        } catch (error) {
            try { this.logger?.warn?.(`${LOG_PREFIX} continuation check failed`, error); } catch { /* ignore */ }
            return true;
        }
    }

    async isExistingSession(sessionId) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
        if (this.sessionExistsCache.has(sessionId)) return this.sessionExistsCache.get(sessionId);
        let exists = false;
        try {
            exists = Boolean(await this.repository.getSession(sessionId));
        } catch (error) {
            // repository.getSession throws TypeError for malformed IDs; storage/IDB failures must propagate so migration can be retried.
            if (!(error instanceof TypeError)) throw error;
            exists = false;
        }
        this.sessionExistsCache.set(sessionId, exists);
        return exists;
    }

    /** A raw stored reference counts as an already-UUID session only when it is a string verified through repository.getSession. */
    async isValidSessionReference(rawValue) {
        return typeof rawValue === 'string' && rawValue.length > 0 && await this.isExistingSession(rawValue);
    }

    async loadShadowContainerIndex() {
        this.containersByBookmark = new Map();
        this.containersById = new Map();
        this.shadowIndex = null;
        const store = this.repository?.store;
        if (!store || typeof store.readAll !== 'function') return;
        let rows;
        try {
            rows = await store.readAll('shadowContainers');
        } catch (error) {
            this.logger?.warn?.(`${LOG_PREFIX} Unable to read shadowContainers mapping; existing imports may be re-created`, error);
            return;
        }
        for (const row of Array.isArray(rows) ? rows : []) {
            if (!isPlainObject(row)) continue;
            if (row.containerId !== undefined && row.containerId !== null) this.containersById.set(String(row.containerId), row);
            if (row.bookmarkContainerId === undefined || row.bookmarkContainerId === null) continue;
            const bookmarkKey = String(row.bookmarkContainerId);
            let list = this.containersByBookmark.get(bookmarkKey);
            if (!list) {
                list = [];
                this.containersByBookmark.set(bookmarkKey, list);
            }
            list.push(row);
        }
    }

    #syncShadowContainerMapsFromIndex() {
        this.containersByBookmark = new Map();
        this.containersById = new Map();
        if (!this.shadowIndex) return;
        for (const [containerId, row] of this.shadowIndex.containersByContainerId.entries()) {
            this.containersById.set(String(containerId), row);
        }
        for (const [bookmarkKey, rows] of this.shadowIndex.containersByBookmark.entries()) {
            this.containersByBookmark.set(String(bookmarkKey), Array.isArray(rows) ? [...rows] : []);
        }
    }

    async #ensureShadowIndex() {
        if (this.shadowIndex) return this.shadowIndex;
        if (this.importer && typeof this.importer.createShadowIndex === 'function' && typeof this.importer.ensureShadowIndex === 'function') {
            try {
                this.shadowIndex = await this.importer.ensureShadowIndex(this.importer.createShadowIndex());
                this.shadowIndexLoadFailure = false;
                this.#syncShadowContainerMapsFromIndex();
                return this.shadowIndex;
            } catch (error) {
                this.logger?.warn?.(`${LOG_PREFIX} Unable to read shadow mapping index; existing imports may be re-created`, error);
                this.shadowIndex = null;
                this.shadowIndexLoadFailure = true;
            }
        }
        await this.loadShadowContainerIndex();
        return null;
    }

    /**
     * Refreshes the shared shadow index when any importer/admin writer committed shadow mapping changes since it was
     * loaded (explicit Options restore, direct importer call, or another store writer bumping the mapping revision).
     */
    async #refreshShadowIndexIfStale() {
        if (!this.shadowIndex || !this.importer
            || typeof this.importer.getShadowMappingRevision !== 'function'
            || typeof this.importer.ensureShadowIndex !== 'function') return;
        if (this.shadowIndex.mappingRevision === this.importer.getShadowMappingRevision()) return;
        try {
            this.shadowIndex = await this.importer.ensureShadowIndex(this.shadowIndex);
            this.#syncShadowContainerMapsFromIndex();
        } catch (error) {
            this.logger?.warn?.(`${LOG_PREFIX} Unable to refresh shadow mapping index; reloading mappings after any pending failure`, error);
            this.shadowIndex = null;
            this.#syncShadowContainerMapsFromIndex();
        }
    }

    /**
     * Finds an existing UUID session already bound to a legacy bookmark folder through shadowContainers.
     * Verified shadowContainers row shape: `{ containerId, bookmarkContainerId, baseOrderHash, status, updatedAt }` where a session root row has `containerId === sessionId` and group rows use the group logicalId as containerId. Reuse requires the owning session to exist AND its root container row to map the same bookmark folder.
     */
    async resolveShadowContainerSession(legacyKey) {
        const key = String(legacyKey);
        const candidates = this.containersByBookmark.get(key) ?? [];
        for (const row of candidates) {
            // Both 'ok' and 'missing-folder' rows still prove the bookmark folder was imported into this session; a missing bookmark folder must not discard the existing UUID session binding.
            if (!isPlainObject(row)) continue;
            if (String(row.bookmarkContainerId) !== key) continue;
            const containerId = row.containerId;
            if (typeof containerId !== 'string' || containerId.length === 0) continue;
            let ownerSessionId = null;
            if (await this.isExistingSession(containerId)) {
                // Root session container rows use the session UUID itself as containerId (repository root container convention).
                ownerSessionId = containerId;
            } else {
                let node = null;
                try { node = await this.repository.getNode(containerId); } catch (error) { if (!(error instanceof TypeError)) throw error; }
                if (node && typeof node.sessionId === 'string' && await this.isExistingSession(node.sessionId)) ownerSessionId = node.sessionId;
            }
            if (!ownerSessionId) continue;
            const rootRow = this.containersById.get(String(ownerSessionId));
            if (!rootRow) continue;
            if (String(rootRow.bookmarkContainerId) !== key) continue;
            return ownerSessionId;
        }
        return null;
    }

    async persistCheckpoint(done, { preservePendingImport = false } = {}) {
        const checkpoint = {
            completedLegacyFolderIds: [...this.completedLegacyFolderIds],
            done: Boolean(done),
            sessionMap: { ...this.sessionMap },
            bookmarkRootScanDone: Boolean(this.bookmarkRootScanDone)
        };
        const storage = this.chrome.storage.local;
        const payload = { [CHECKPOINT_KEY]: checkpoint };
        if (preservePendingImport && this.pendingImport) {
            // Keep the constant-size pending pointer alongside the aggregate progress checkpoint so a paused or failed
            // retry reuses the exact checkpointed session id instead of losing it.
            payload[PENDING_CHECKPOINT_KEY] = { ...this.pendingImport };
            await storage.set(payload);
            return checkpoint;
        }
        // Clear the small pending pointer in the same committed storage operation where possible; fake storage
        // implementations without remove() receive an explicit null marker.
        if (typeof storage.remove === 'function') {
            await storage.set(payload);
            await storage.remove(PENDING_CHECKPOINT_KEY);
        } else {
            payload[PENDING_CHECKPOINT_KEY] = null;
            await storage.set(payload);
        }
        return checkpoint;
    }

    /** Persists only the compact pendingImport pointer before a folder's first domain write (constant size per folder). */
    async persistPendingImport() {
        const storage = this.chrome.storage.local;
        if (this.pendingImport) {
            await storage.set({ [PENDING_CHECKPOINT_KEY]: { ...this.pendingImport } });
            return;
        }
        if (typeof storage.remove === 'function') {
            await storage.remove(PENDING_CHECKPOINT_KEY);
        } else {
            await storage.set({ [PENDING_CHECKPOINT_KEY]: null });
        }
    }

    /**
     * Discovers every matching bookmark root (including legacy Other Bookmarks roots) once and enumerates all direct
     * session folders under them. A legacy v1 checkpoint only listed folders referenced by window/workspace storage;
     * enumerating the bookmark roots is required to recover saved sessions that were never bound to a window.
     * Injected test importers without listSessionFolders retain the referenced-only fallback path.
     */
    async discoverBookmarkRootCatalog() {
        if (this.bookmarkRootsLoaded) return;
        this.rootCandidates = [];
        this.folderTitleByBookmarkId = new Map();
        this.rootFolderIdByFolder = new Map();
        this.bookmarkCatalogFolderIds = [];
        this.primaryRootBookmarkId = null;
        if (!this.importer || typeof this.importer.discoverRoot !== 'function') {
            this.rootBookmarkIdCache = null;
            this.bookmarkRootsLoaded = true;
            return;
        }
        const discovered = await this.importer.discoverRoot({ rootTitle: this.rootFolderTitle });
        const candidates = [];
        const seen = new Set();
        const addCandidate = candidate => {
            if (!isPlainObject(candidate) || typeof candidate.id !== 'string' || candidate.id.length === 0 || seen.has(candidate.id)) return;
            seen.add(candidate.id);
            candidates.push({ id: candidate.id, title: candidate.title ?? '', parentId: candidate.parentId ?? null });
        };
        for (const candidate of Array.isArray(discovered?.candidates) ? discovered.candidates : []) addCandidate(candidate);
        if (discovered?.rootId) addCandidate({ id: discovered.rootId, title: this.rootFolderTitle, parentId: null });
        this.rootCandidates = candidates;
        this.primaryRootBookmarkId = discovered?.rootId ?? candidates[0]?.id ?? null;
        this.rootBookmarkIdCache = this.primaryRootBookmarkId;
        if (typeof this.importer.listSessionFolders === 'function') {
            const ordered = [];
            const seenFolders = new Set();
            for (const root of candidates) {
                const folders = await this.importer.listSessionFolders({ rootBookmarkId: root.id });
                for (const folder of Array.isArray(folders) ? folders : []) {
                    if (!isPlainObject(folder) || typeof folder.id !== 'string' || folder.id.length === 0 || seenFolders.has(folder.id)) continue;
                    seenFolders.add(folder.id);
                    ordered.push(folder.id);
                    this.rootFolderIdByFolder.set(folder.id, root.id);
                    this.folderTitleByBookmarkId.set(folder.id, typeof folder.title === 'string' ? folder.title : '');
                }
            }
            this.bookmarkCatalogFolderIds = ordered;
        }
        this.bookmarkRootsLoaded = true;
    }

    async resolveRootBookmarkId() {
        if (this.rootBookmarkIdCache !== undefined) return this.rootBookmarkIdCache;
        await this.discoverBookmarkRootCatalog();
        return this.primaryRootBookmarkId;
    }

    /**
     * Removes logical rows created by a failed/interrupted import for the explicit pending-import session id only.
     * During background coexistence other live window sessions may be created since migration started; this cleanup
     * never enumerates or deletes sessions by snapshot diff, so those live sessions are always preserved.
     */
    async cleanupFailedImportSessions(options = {}) {
        const { sessionId = null, legacyFolderId = null, bookmarkFolderId = null } = isPlainObject(options) ? options : {};
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
            this.logger?.warn?.(`${LOG_PREFIX} Refusing bulk cleanup without an explicit pending session id (folder ${String(legacyFolderId ?? bookmarkFolderId)})`);
            return;
        }
        const folderId = bookmarkFolderId ?? legacyFolderId ?? null;
        try {
            if (typeof this.repository.cleanupPendingImportSession === 'function') {
                await this.repository.cleanupPendingImportSession(sessionId, { bookmarkFolderId: folderId });
            } else {
                // Fallback for injected repository doubles: delete the exact session id only, never other sessions.
                const existing = await this.repository.getSession(sessionId).catch(() => null);
                if (existing && typeof this.repository.deleteSession === 'function') await this.repository.deleteSession(sessionId);
            }
        } catch (error) {
            // Cleanup failure is a migration failure: callers keep the pending pointer and checkpointed session id so a
            // retry can clean/drive the same id instead of orphaning partial rows under a fresh UUID.
            this.logger?.warn?.(`${LOG_PREFIX} Unable to clean partial session ${sessionId} after failed import`, error);
            throw error;
        }
        this.sessionExistsCache.delete(sessionId);
    }

    /** Clears a pending pointer for a folder that resolved without a new import (checkpoint hit, raced mapping, stale). */
    async #clearPendingIfResolved(key) {
        const matchesPending = this.pendingImport && String(this.pendingImport.legacyFolderId) === String(key);
        const hasRecovered = this.recoveredPendingSessionIds.has(String(key));
        if (!matchesPending && !hasRecovered) return;
        this.recoveredPendingSessionIds.delete(String(key));
        this.pendingImport = null;
        await this.persistPendingImport();
    }

    #makeShadowIndexUnavailableError(message, cause = null) {
        const error = new Error(message);
        error.code = 'SHADOW_INDEX_UNAVAILABLE';
        if (cause) error.cause = cause;
        return error;
    }

    /** Read-only completeness inspection for a persisted pending import; requires a loaded shadow index. */
    async #isPendingImportComplete(pending) {
        if (!this.shadowIndex) return false;
        const existingSession = await this.repository.getSession(pending.sessionId).catch(error => {
            if (error instanceof TypeError) return null;
            throw error;
        });
        if (!existingSession) return false;
        const rootContainer = (this.containersByBookmark.get(String(pending.bookmarkFolderId)) ?? [])
            .find(row => String(row.containerId) === String(pending.sessionId));
        if (!rootContainer) return false;
        const store = this.repository.store;
        // Only a successfully read node array can prove a pending import incomplete and eligible for scoped cleanup.
        // A missing index API, read rejection (including transient storage errors) or non-array result is unverified,
        // so propagate a non-destructive SHADOW_INDEX_UNAVAILABLE and keep the pending pointer/session intact.
        if (!store || typeof store.getAllByIndex !== 'function') {
            throw this.#makeShadowIndexUnavailableError('Unable to verify pending legacy import because node rows could not be read; retry later.');
        }
        let pendingNodes;
        try {
            pendingNodes = await store.getAllByIndex('nodes', 'bySessionId', pending.sessionId);
        } catch (error) {
            throw this.#makeShadowIndexUnavailableError('Unable to verify pending legacy import because node rows could not be read; retry later.', error);
        }
        if (!Array.isArray(pendingNodes)) {
            throw this.#makeShadowIndexUnavailableError('Unable to verify pending legacy import because node rows could not be read; retry later.');
        }
        const linkedLogicalIds = new Set();
        for (const link of this.shadowIndex.linksByBookmark.values()) {
            if (link && typeof link.logicalId === 'string' && link.logicalId.length > 0) linkedLogicalIds.add(link.logicalId);
        }
        const mappedContainerIds = new Set([...this.shadowIndex.containersByContainerId.keys()].map(String));
        return pendingNodes.every(node => {
            if (!node || typeof node.logicalId !== 'string') return false;
            if (!linkedLogicalIds.has(node.logicalId)) return false;
            if (node.kind === 'group' && !mappedContainerIds.has(String(node.logicalId))) return false;
            return true;
        });
    }

    /**
     * Recovers any persisted pendingImport before work starts. A complete pending import (visible session row plus
     * matching root shadowContainers row and all node/group mappings) is promoted to completed without re-importing.
     * An incomplete pending import is cleaned only for its explicit session id when work may proceed; cancellation or
     * an unavailable shadow index leaves the pointer, partial rows and checkpointed session id untouched for retry.
     */
    async #recoverPendingImport({ cancellationRequested = false } = {}) {
        if (!this.pendingImport) return;
        const pending = { ...this.pendingImport };
        // Re-evaluate continuation after verification awaits too: shadow disable/cancellation requested while a pending
        // read is in flight must pause without surfacing a verification failure that could keep the runtime fenced.
        const isCancelled = async () => cancellationRequested || await this.#cancelled();
        if (!this.shadowIndex && this.shadowIndexLoadFailure) {
            // The shadow index write existed but could not be read: never treat the pending import as incomplete.
            if (await isCancelled()) return;
            throw this.#makeShadowIndexUnavailableError('Unable to verify pending legacy import because shadow mappings could not be read; retry later.');
        }
        if (this.shadowIndex) {
            let complete = false;
            try {
                complete = await this.#isPendingImportComplete(pending);
            } catch (error) {
                if (!(await isCancelled())) throw error;
                // Cancellation converts a transient verification failure (including SHADOW_INDEX_UNAVAILABLE from a
                // failed node-index read) into a clean pause: leave pointer, partial rows and session id untouched.
                this.logger?.warn?.(`${LOG_PREFIX} Pending import verification unavailable during cancellation; preserving pending state for retry:`, error);
                return;
            }
            if (complete) {
                this.sessionMap[pending.legacyFolderId] = pending.sessionId;
                this.completedLegacyFolderIds.add(pending.legacyFolderId);
                this.sessionExistsCache.set(pending.sessionId, true);
                this.pendingImport = null;
                return;
            }
        }
        if (await isCancelled()) return;
        // Cleanup failure propagates with pendingImport and the durable pointer untouched (migration failure).
        await this.cleanupFailedImportSessions({
            sessionId: pending.sessionId,
            legacyFolderId: pending.legacyFolderId,
            bookmarkFolderId: pending.bookmarkFolderId
        });
        delete this.sessionMap[pending.legacyFolderId];
        this.completedLegacyFolderIds.delete(pending.legacyFolderId);
        this.recoveredPendingSessionIds.set(pending.legacyFolderId, pending.sessionId);
        // Keep pendingImport/pending pointer until this folder resolves so a pause or failure still re-drives this exact id.
        // Reload the shadow index after cleanup so stale partial mappings are not mistaken for existing bindings.
        this.shadowIndex = null;
        await this.#ensureShadowIndex();
    }

    /**
     * Resolves one legacy bookmark folder ID to an existing or freshly imported UUID session:
     * 1. persisted checkpoint mapping (validated against repository.getSession),
     * 2. existing shadowContainers mapping (validated root container/session), or
     * 3. read-only import through BookmarkImporter.importInitialFromBookmarks with forceNewSession:true and the
     *    checkpointed pending session id.
     */
    async resolveLegacyFolder(legacyKey) {
        const key = String(legacyKey);
        if (Object.prototype.hasOwnProperty.call(this.sessionMap, key)) {
            const mapped = this.sessionMap[key];
            if (typeof mapped === 'string' && await this.isExistingSession(mapped)) {
                await this.#clearPendingIfResolved(key);
                this.completedLegacyFolderIds.add(key);
                return { sessionId: mapped, outcome: 'reused' };
            }
            // A stale checkpoint entry must never point window/workspace storage at a missing session.
            delete this.sessionMap[key];
        }

        // Explicit restores or other admin writers may have bound this folder since the shared index was loaded.
        await this.#refreshShadowIndexIfStale();
        const containerSessionId = await this.resolveShadowContainerSession(key);
        if (containerSessionId) {
            await this.#clearPendingIfResolved(key);
            this.sessionMap[key] = containerSessionId;
            this.completedLegacyFolderIds.add(key);
            return { sessionId: containerSessionId, outcome: 'reused' };
        }

        if (!this.importer || typeof this.importer.importInitialFromBookmarks !== 'function') {
            this.addWarning(`Legacy bookmark folder ${key} needs import but no bookmark importer is available; the reference is left unchanged for a later retry.`);
            return { sessionId: null, unresolved: true };
        }

        await this.discoverBookmarkRootCatalog();
        // Production importers enumerate direct session folders under every matching root. Treat catalog membership as
        // authoritative when that enumeration is available so a legacy reference to an unrelated user bookmark folder
        // outside the InfiniTabs roots is stale instead of being read and adopted as a session.
        const catalogEnforced = typeof this.importer.listSessionFolders === 'function';
        let rootBookmarkId = this.rootFolderIdByFolder.get(key) ?? null;
        if (!rootBookmarkId && !catalogEnforced) rootBookmarkId = await this.resolveRootBookmarkId();
        if (!rootBookmarkId) {
            if (catalogEnforced && this.rootCandidates.length > 0) {
                this.addWarning(`Legacy bookmark folder ${key} is not a saved session folder under any matching "${this.rootFolderTitle}" bookmark root; stale references were removed.`);
            } else {
                this.addWarning(`Legacy bookmark folder ${key} could not be migrated because bookmark root "${this.rootFolderTitle}" was not found; stale references were removed.`);
            }
            await this.#clearPendingIfResolved(key);
            return { sessionId: null, stale: true };
        }

        // Read this session folder subtree once (if the importer exposes the batched-read seam); missing folders are stale.
        let sessionFolderSubtrees = null;
        if (typeof this.importer.readSessionFolderSubtree === 'function') {
            let subtree;
            try {
                subtree = await this.importer.readSessionFolderSubtree(key);
            } catch (error) {
                if (isMissingBookmarkError(error)) {
                    this.addWarning(`Legacy bookmark folder ${key} was not found under bookmark root "${this.rootFolderTitle}"; stale references were removed.`);
                    await this.#clearPendingIfResolved(key);
                    return { sessionId: null, stale: true };
                }
                throw error;
            }
            sessionFolderSubtrees = { [key]: subtree };
        }

        // Persist the exact pending session id BEFORE any domain write so crash/retry can reuse or clean only this session.
        const pendingSessionId = this.recoveredPendingSessionIds.get(key) ?? this.createUuid();
        this.recoveredPendingSessionIds.delete(key);
        this.pendingImport = {
            legacyFolderId: key,
            bookmarkFolderId: key,
            sessionId: pendingSessionId,
            startedAt: this.clock()
        };
        await this.persistPendingImport();

        let mappings;
        try {
            // forceNewSession + allowTakeover:false is safe because we already checked shadowContainers above; if a race binds the folder, the coded error path below reuses the binding instead of taking over.
            mappings = await this.importer.importInitialFromBookmarks({
                rootBookmarkId,
                sessionFolderIds: [key],
                forceNewSession: true,
                allowTakeover: false,
                sessionId: pendingSessionId,
                ...(sessionFolderSubtrees ? { sessionFolderSubtrees } : {}),
                ...(this.shadowIndex ? { shadowIndex: this.shadowIndex } : {})
            });
        } catch (error) {
            if (error && error.code === 'BOOKMARK_FOLDER_ALREADY_BOUND') {
                // Re-scan once in case another component bound the folder between our index scan and the import call; never silently take over.
                this.shadowIndex = null;
                await this.#ensureShadowIndex();
                const racedSessionId = await this.resolveShadowContainerSession(key);
                if (racedSessionId) {
                    try {
                        await this.cleanupFailedImportSessions({ sessionId: pendingSessionId, legacyFolderId: key, bookmarkFolderId: key });
                    } catch (cleanupError) {
                        cleanupError.cause = error;
                        throw cleanupError;
                    }
                    this.pendingImport = null;
                    this.recoveredPendingSessionIds.delete(key);
                    await this.persistPendingImport();
                    this.sessionMap[key] = racedSessionId;
                    this.completedLegacyFolderIds.add(key);
                    return { sessionId: racedSessionId, outcome: 'reused' };
                }
            }
            // Clean only this explicit pending session. A cleanup failure preserves the pending pointer and checkpointed
            // session id; even after successful cleanup the pointer stays so a same-run or restarted retry re-drives the
            // exact pending session id instead of generating a new UUID.
            try {
                await this.cleanupFailedImportSessions({ sessionId: pendingSessionId, legacyFolderId: key, bookmarkFolderId: key });
            } catch (cleanupError) {
                cleanupError.cause = error;
                throw cleanupError;
            }
            throw error;
        }

        const newSessionId = extractImportedSessionId(mappings, key);
        if (!newSessionId) {
            // The importer only imports folders found under the root; an empty selection means the legacy bookmark folder no longer exists.
            try {
                await this.cleanupFailedImportSessions({ sessionId: pendingSessionId, legacyFolderId: key, bookmarkFolderId: key });
            } catch (cleanupError) {
                throw cleanupError;
            }
            this.pendingImport = null;
            this.recoveredPendingSessionIds.delete(key);
            await this.persistPendingImport();
            this.addWarning(`Legacy bookmark folder ${key} was not found under bookmark root "${this.rootFolderTitle}"; stale references were removed.`);
            return { sessionId: null, stale: true };
        }
        if (newSessionId !== pendingSessionId) {
            try {
                await this.cleanupFailedImportSessions({ sessionId: pendingSessionId, legacyFolderId: key, bookmarkFolderId: key });
            } catch (cleanupError) {
                throw cleanupError;
            }
            this.pendingImport = null;
            this.recoveredPendingSessionIds.delete(key);
            await this.persistPendingImport();
            throw new Error(`Importer returned session ${newSessionId} instead of checkpointed pending session ${pendingSessionId}`);
        }

        if (!(await this.repository.getSession(newSessionId))) {
            // Defensive: importer reported a session that is not readable. Treat as unresolved rather than writing a dangling UUID.
            try {
                await this.cleanupFailedImportSessions({ sessionId: pendingSessionId, legacyFolderId: key, bookmarkFolderId: key });
            } catch (cleanupError) {
                throw cleanupError;
            }
            this.pendingImport = null;
            this.recoveredPendingSessionIds.delete(key);
            await this.persistPendingImport();
            this.addWarning(`Imported session ${newSessionId} for legacy bookmark folder ${key} was not readable; reference left unchanged.`);
            return { sessionId: null, unresolved: true };
        }
        this.sessionExistsCache.set(newSessionId, true);
        this.sessionMap[key] = newSessionId;
        this.completedLegacyFolderIds.add(key);
        this.pendingImport = null;
        this.recoveredPendingSessionIds.delete(key);
        if (this.shadowIndex) this.#syncShadowContainerMapsFromIndex();
        return { sessionId: newSessionId, outcome: 'imported' };
    }

    /**
     * Legacy migration is split into prepare/execute so the background runtime can perform bounded local checks during
     * core startup (zero bookmark calls) and run bookmark discovery/import in the background after live windows bind.
     */
    async prepare() {
        if (this.prepared) return this.prepared;
        const storage = this.chrome.storage.local;
        const stored = (await storage.get([...STORAGE_KEYS, PENDING_CHECKPOINT_KEY])) ?? {};
        this.storedSnapshot = stored;
        const checkpoint = normalizeCheckpoint(stored[CHECKPOINT_KEY]);
        // Prefer the constant-size pending pointer; older checkpoints that embedded pendingImport remain readable.
        const pendingImport = normalizePendingImport(stored[PENDING_CHECKPOINT_KEY] ?? stored[CHECKPOINT_KEY]?.pendingImport);
        const windowMap = normalizeWindowMap(stored.windowToSession);
        const originalWindowEntries = Object.entries(windowMap);

        // Collect every raw reference in encounter order while also remembering the exact raw values captured before import.
        const rawReferences = [];
        const capturedLegacyRefs = new Map();
        const captureReference = rawValue => {
            if (rawValue === null || rawValue === undefined || rawValue === '') return;
            rawReferences.push(rawValue);
            const key = String(rawValue);
            let values = capturedLegacyRefs.get(key);
            if (!values) {
                values = new Set();
                capturedLegacyRefs.set(key, values);
            }
            values.add(rawValue);
        };
        for (const [, value] of originalWindowEntries) captureReference(value);
        for (const field of ['workspaceHistory', 'favoriteWorkspaces']) {
            forEachWorkspaceSnapshot(stored[field], snapshot => collectSnapshotSessionReferences(snapshot, captureReference));
        }
        collectSnapshotSessionReferences(stored.lastKnownWorkspace, captureReference);
        for (const snapshot of this.additionalWorkspaceSnapshots) {
            collectSnapshotSessionReferences(snapshot, captureReference);
        }
        this.capturedLegacyRefs = capturedLegacyRefs;

        const legacyKeysInOrder = [];
        const seenLegacyKeys = new Set();
        for (const rawValue of rawReferences) {
            if (await this.isValidSessionReference(rawValue)) continue;
            const key = String(rawValue);
            if (seenLegacyKeys.has(key)) continue;
            seenLegacyKeys.add(key);
            legacyKeysInOrder.push(key);
        }
        this.legacyKeysInOrder = legacyKeysInOrder;
        this.originalWindowEntries = originalWindowEntries;
        this.originalWindowMap = windowMap;
        this.sessionMap = { ...checkpoint.sessionMap };
        this.completedLegacyFolderIds = new Set(checkpoint.completedLegacyFolderIds);
        this.bookmarkRootScanDone = checkpoint.bookmarkRootScanDone;
        this.pendingImport = pendingImport ? { ...pendingImport } : null;
        if (this.pendingImport) {
            if (!seenLegacyKeys.has(this.pendingImport.legacyFolderId)) {
                legacyKeysInOrder.push(this.pendingImport.legacyFolderId);
                seenLegacyKeys.add(this.pendingImport.legacyFolderId);
            }
        }
        const checkpointExists = stored[CHECKPOINT_KEY] !== undefined;
        const needsRecoveryRootScan = checkpointExists && !checkpoint.bookmarkRootScanDone;
        const shouldRun = legacyKeysInOrder.length > 0 || needsRecoveryRootScan || Boolean(this.pendingImport);

        // Fast paths: fresh profiles or fully completed migrations return ran:false without touching bookmarks or the importer.
        if (!shouldRun) {
            if (checkpoint.done && checkpoint.bookmarkRootScanDone) {
                this.prepared = {
                    shouldRun: false,
                    result: { ran: false, migratedBindings: 0, migratedSessions: 0, migratedWorkspaces: 0, migratedMruVisits: 0, warnings: [] }
                };
                return this.prepared;
            }
            // Fresh install or already-UUID storage with nothing to convert. Persist completion only when a checkpoint existed or session bindings existed, avoiding a needless storage write for brand-new profiles.
            const hadMigrationState = checkpointExists || originalWindowEntries.length > 0
                || stored.workspaceHistory !== undefined || stored.favoriteWorkspaces !== undefined || stored.lastKnownWorkspace !== undefined;
            if (hadMigrationState && !checkpoint.done) {
                // New-version profiles may already use UUID bindings with no legacy checkpoint; mark root scan complete without reading bookmarks because there was no legacy bookmark evidence to scan.
                this.bookmarkRootScanDone = true;
                await this.persistCheckpoint(true);
            }
            this.prepared = {
                shouldRun: false,
                result: { ran: false, migratedBindings: 0, migratedSessions: 0, migratedWorkspaces: 0, migratedMruVisits: 0, warnings: [] }
            };
            return this.prepared;
        }
        this.prepared = { shouldRun: true };
        return this.prepared;
    }

    /** Shared guarded decision for one raw legacy reference captured during prepare(). */
    #legacyReferenceDecision(rawValue) {
        if (rawValue === null || rawValue === undefined || rawValue === '') return null;
        const key = String(rawValue);
        const capturedValues = this.capturedLegacyRefs.get(key);
        if (!capturedValues || !capturedValues.has(rawValue)) return null;
        if (this.resolvedSessions.has(key)) return { action: 'replace', sessionId: this.resolvedSessions.get(key) };
        if (this.staleLegacyKeys.has(key)) return { action: 'drop' };
        if (this.unresolvedLegacyKeys.has(key)) return { action: 'keep' };
        return null;
    }

    /**
     * Translates an already-captured startup workspace snapshot with this migration's resolved/stale decisions without
     * reading or mutating live storage. BackgroundRuntime holds the snapshot classified at startup so concurrent
     * workspace tracking cannot replace it before deferred reloadOnRestart translation and restore complete.
     */
    async translateWorkspaceSnapshot(snapshot) {
        if (!isPlainObject(snapshot)) return snapshot;
        const decisionFor = rawValue => this.#legacyReferenceDecision(rawValue);
        const result = await this.#applyGuardedWorkspaceSnapshot(snapshot, 'deferredStartupWorkspace', decisionFor);
        return result.snapshot;
    }

    /**
     * Applies legacy references to a cloned storage draft. Every decision is guarded by the exact raw legacy value
     * captured during prepare(): concurrently rebound windows or edited/added workspace snapshots are preserved, and
     * only untouched legacy references (or legacy references still present in concurrently created snapshots) migrate.
     */
    async #applyGuardedDraft(draft) {
        const decisionFor = rawValue => this.#legacyReferenceDecision(rawValue);
        const changedKeys = [];
        const appliedSessionBindings = [];
        let migratedWorkspaces = 0;

        const windowMap = isPlainObject(draft.windowToSession) ? draft.windowToSession : null;
        if (windowMap) {
            let windowChanged = false;
            for (const [windowKey, rawValue] of this.originalWindowEntries) {
                if (rawValue === null || rawValue === undefined || rawValue === '') continue;
                // Never resurrect a key removed by a concurrent window close, and never overwrite a concurrent fresh UUID binding.
                if (!Object.prototype.hasOwnProperty.call(windowMap, windowKey)) continue;
                const currentValue = windowMap[windowKey];
                if (!Object.is(currentValue, rawValue)) continue;
                const decision = decisionFor(rawValue);
                if (!decision) continue;
                if (decision.action === 'replace') {
                    if (currentValue !== decision.sessionId) {
                        windowMap[windowKey] = decision.sessionId;
                        windowChanged = true;
                        appliedSessionBindings.push({ windowKey, sessionId: decision.sessionId });
                    }
                } else if (decision.action === 'drop') {
                    delete windowMap[windowKey];
                    windowChanged = true;
                }
            }
            if (windowChanged) changedKeys.push('windowToSession');
        }

        for (const storageKey of ['workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace']) {
            if (!Object.prototype.hasOwnProperty.call(draft, storageKey) || draft[storageKey] === undefined || draft[storageKey] === null) continue;
            if (storageKey === 'lastKnownWorkspace') {
                // lastKnownWorkspace is a single snapshot object, unlike the history/favorites collections.
                const result = await this.#applyGuardedWorkspaceSnapshot(draft[storageKey], storageKey, decisionFor);
                if (result.changed) {
                    draft[storageKey] = result.snapshot;
                    changedKeys.push(storageKey);
                    migratedWorkspaces += 1;
                }
                continue;
            }
            const result = await this.#applyGuardedWorkspaceValue(draft[storageKey], storageKey, decisionFor);
            if (result.changed) {
                draft[storageKey] = result.value;
                changedKeys.push(storageKey);
                migratedWorkspaces += result.snapshotsChanged;
            }
        }
        return { changedKeys, appliedSessionBindings, migratedWorkspaces };
    }

    async #applyGuardedWorkspaceValue(value, label, decisionFor) {
        if (Array.isArray(value)) {
            const result = [];
            let changed = false;
            let snapshotsChanged = 0;
            for (let index = 0; index < value.length; index += 1) {
                const migration = await this.#applyGuardedWorkspaceSnapshot(value[index], `${label}[${index}]`, decisionFor);
                result.push(migration.changed ? migration.snapshot : value[index]);
                if (migration.changed) {
                    changed = true;
                    snapshotsChanged += 1;
                }
            }
            return { changed, value: result, snapshotsChanged };
        }
        if (isPlainObject(value)) {
            const result = {};
            let changed = false;
            let snapshotsChanged = 0;
            for (const [key, snapshot] of Object.entries(value)) {
                const migration = await this.#applyGuardedWorkspaceSnapshot(snapshot, `${label}.${key}`, decisionFor);
                result[key] = migration.changed ? migration.snapshot : snapshot;
                if (migration.changed) {
                    changed = true;
                    snapshotsChanged += 1;
                }
            }
            return { changed, value: result, snapshotsChanged };
        }
        return { changed: false, value, snapshotsChanged: 0 };
    }

    async #applyGuardedWorkspaceSnapshot(snapshot, contextLabel, decisionFor) {
        if (!isPlainObject(snapshot)) return { snapshot, changed: false };
        const migrated = cloneValue(snapshot);
        let changed = false;
        if (Array.isArray(migrated.sessions)) {
            const nextSessions = [];
            let dropped = 0;
            for (const entry of migrated.sessions) {
                if (!isPlainObject(entry)) {
                    nextSessions.push(entry);
                    continue;
                }
                const rawValue = entry.sessionId;
                if (rawValue === null || rawValue === undefined || rawValue === '') {
                    nextSessions.push(entry);
                    continue;
                }
                const decision = decisionFor(rawValue);
                if (decision?.action === 'replace') {
                    if (entry.sessionId !== decision.sessionId) {
                        entry.sessionId = decision.sessionId;
                        changed = true;
                    }
                    nextSessions.push(entry);
                } else if (decision?.action === 'drop') {
                    dropped += 1;
                    changed = true;
                } else {
                    nextSessions.push(entry);
                }
            }
            if (dropped > 0) {
                migrated.sessions = nextSessions;
                if (typeof migrated.windowCount === 'number') migrated.windowCount = nextSessions.length;
                if (typeof migrated.sessionCount === 'number') migrated.sessionCount = nextSessions.length;
                this.logger?.log?.(`${LOG_PREFIX} Dropped ${dropped} stale session reference(s) from ${contextLabel}`);
            } else if (changed) {
                migrated.sessions = nextSessions;
            }
        }
        if (Object.prototype.hasOwnProperty.call(migrated, 'sessionId')) {
            const rawValue = migrated.sessionId;
            if (rawValue !== null && rawValue !== undefined && rawValue !== '') {
                const decision = decisionFor(rawValue);
                if (decision?.action === 'replace') {
                    if (migrated.sessionId !== decision.sessionId) {
                        migrated.sessionId = decision.sessionId;
                        changed = true;
                    }
                } else if (decision?.action === 'drop') {
                    delete migrated.sessionId;
                    changed = true;
                }
            }
        }
        return { snapshot: migrated, changed };
    }

    async #withStorageExclusive(task) {
        const run = this.storageWriteTail.then(task, task);
        this.storageWriteTail = run.then(() => undefined, () => undefined);
        return run;
    }

    async #applyGuardedStorageUpdates() {
        const mutator = draft => this.#applyGuardedDraft(draft);
        let result;
        if (this.sessionService && typeof this.sessionService.applyLegacyMigrationState === 'function') {
            result = await this.sessionService.applyLegacyMigrationState(mutator);
        } else {
            const storage = this.chrome.storage.local;
            result = await this.#withStorageExclusive(async () => {
                const current = (await storage.get(['windowToSession', 'workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace'])) ?? {};
                const draft = {
                    windowToSession: normalizeWindowMap(current.windowToSession)
                };
                for (const key of ['workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace']) {
                    if (current[key] !== undefined) draft[key] = cloneValue(current[key]);
                }
                const mutation = await mutator(draft);
                const payload = {};
                for (const key of mutation.changedKeys) {
                    if (key === 'windowToSession') payload.windowToSession = { ...draft.windowToSession };
                    else if (key === 'lastKnownWorkspace') payload.lastKnownWorkspace = cloneValue(draft.lastKnownWorkspace ?? null);
                    else payload[key] = cloneValue(draft[key]);
                }
                if (Object.keys(payload).length > 0) await storage.set(payload);
                return mutation;
            });
        }
        // Existing semantics: numeric bound window keys also update the imported session's durable lastBoundWindowId.
        for (const binding of result?.appliedSessionBindings ?? []) {
            const numericWindowId = Number(binding.windowKey);
            if (!Number.isSafeInteger(numericWindowId) || String(numericWindowId) !== String(binding.windowKey)) continue;
            try {
                const receipt = await this.repository.updateSessionMeta(binding.sessionId, { lastBoundWindowId: numericWindowId });
                if (receipt && typeof receipt === 'object' && receipt.materialized) await receipt.materialized;
            } catch (error) {
                this.addWarning(`Unable to record migrated binding for window ${binding.windowKey}: ${error?.message ?? error}`);
            }
        }
        return result;
    }

    /**
     * Persists progress when shadow was disabled/cancelled mid-run; no further bookmark calls occur. Pending recovery
     * already decided whether a pending import is complete/promoted, cleaned with its id preserved, or left untouched,
     * so pause never deletes a complete or still-unverified pending session and keeps the pending pointer when retry
     * must re-drive the same session id.
     */
    async #pauseExecution({ totalFolders, completedFolders, migratedSessions }) {
        await this.persistCheckpoint(false, { preservePendingImport: Boolean(this.pendingImport) });
        void totalFolders;
        void completedFolders;
        this.#emitProgress({ phase: 'idle', totalFolders: 0, completedFolders: 0, currentFolderTitle: null, migratedSessions, error: null });
        return {
            ran: false,
            paused: true,
            migratedBindings: 0,
            migratedSessions,
            migratedWorkspaces: 0,
            migratedMruVisits: 0,
            warnings: [...this.warnings]
        };
    }

    async execute() {
        if (!this.prepared) {
            const prepared = await this.prepare();
            if (!prepared.shouldRun) return prepared.result;
        } else if (!this.prepared.shouldRun) {
            return this.prepared.result;
        }

        this.#emitProgress({ phase: 'checking', totalFolders: 0, completedFolders: 0, currentFolderTitle: null, migratedSessions: 0, error: null });
        await this.#pauseOperation();
        const cancelledAtStart = await this.#cancelled();
        if (!this.pendingImport && cancelledAtStart) {
            return this.#pauseExecution({ totalFolders: 0, completedFolders: 0, migratedSessions: 0 });
        }
        await this.#yield();

        await this.#ensureShadowIndex();
        // Pending recovery runs before the pre-loop cancellation return so a complete pending import is promoted
        // instead of deleted; incomplete/cancelled or index-unavailable recovery stays non-destructive and preserves
        // the pending pointer and checkpointed session id for retry.
        await this.#recoverPendingImport({ cancellationRequested: cancelledAtStart });
        // Cancellation may also arrive while shadow-index loading or pending verification awaited; pause before any
        // bookmark discovery/loop work instead of continuing while shadow is disabled.
        if (cancelledAtStart || await this.#cancelled()) {
            return this.#pauseExecution({ totalFolders: 0, completedFolders: 0, migratedSessions: 0 });
        }
        await this.#yield();

        // Enumerate every saved session folder under all matching bookmark roots so folders never referenced by old
        // window/workspace storage are imported too (legacy session lists were the root's child folders).
        if (this.importer && typeof this.importer.discoverRoot === 'function') {
            await this.discoverBookmarkRootCatalog();
        }
        const orderedFolderKeys = [];
        const seenFolderKeys = new Set();
        // Process a pending folder recovered from an incomplete import first so its preserved checkpointed session id
        // is re-driven before any other folder can overwrite the constant-size pending pointer.
        for (const key of [
            ...this.recoveredPendingSessionIds.keys(),
            ...this.legacyKeysInOrder,
            ...(this.bookmarkCatalogFolderIds ?? [])
        ]) {
            if (seenFolderKeys.has(key)) continue;
            seenFolderKeys.add(key);
            orderedFolderKeys.push(key);
        }
        const totalFolders = orderedFolderKeys.length;
        let completedFolders = 0;
        let migratedSessions = 0;
        const firstTitle = orderedFolderKeys.length > 0 ? (this.folderTitleByBookmarkId.get(orderedFolderKeys[0]) ?? null) : null;
        this.#emitProgress({ phase: 'importing', totalFolders, completedFolders: 0, currentFolderTitle: firstTitle, migratedSessions: 0, error: null });
        await this.#pauseOperation();

        try {
            for (let index = 0; index < orderedFolderKeys.length; index += 1) {
                if (await this.#cancelled()) {
                    return this.#pauseExecution({ totalFolders, completedFolders, migratedSessions });
                }
                const legacyKey = orderedFolderKeys[index];
                const resolution = await this.resolveLegacyFolder(legacyKey);
                if (resolution.sessionId) {
                    this.resolvedSessions.set(legacyKey, resolution.sessionId);
                    migratedSessions += 1;
                } else if (resolution.stale) {
                    this.staleLegacyKeys.add(legacyKey);
                } else {
                    this.unresolvedLegacyKeys.add(legacyKey);
                }
                completedFolders += 1;
                const nextTitle = orderedFolderKeys[index + 1]
                    ? (this.folderTitleByBookmarkId.get(orderedFolderKeys[index + 1]) ?? null)
                    : null;
                this.#emitProgress({
                    phase: 'importing',
                    totalFolders,
                    completedFolders,
                    currentFolderTitle: nextTitle,
                    migratedSessions,
                    error: null
                });
                await this.#yield();
                await this.#pauseOperation();
            }
        } catch (error) {
            // resolveLegacyFolder already performed scoped cleanup and preserved the pending pointer on cleanup failure
            // or success. Persist completed progress without dropping that pointer so retry re-drives the exact id.
            try {
                await this.persistCheckpoint(false, { preservePendingImport: Boolean(this.pendingImport) });
            } catch (persistError) {
                this.logger?.warn?.(`${LOG_PREFIX} Unable to persist checkpoint after failure`, persistError);
            }
            throw error;
        }

        if (await this.#cancelled()) {
            return this.#pauseExecution({ totalFolders, completedFolders, migratedSessions });
        }

        // Apply window/workspace replacements/removals only after resolution so interrupted resolution leaves storage bindings untouched. Guarded CAS preserves concurrent live writes.
        const applyResult = await this.#applyGuardedStorageUpdates();

        if (this.importer && typeof this.importer.discoverRoot === 'function' && this.unresolvedLegacyKeys.size === 0) {
            // Root enumeration completed without unresolved folders; later boots can use the zero-bookmark fast path.
            this.bookmarkRootScanDone = true;
        }
        const done = this.unresolvedLegacyKeys.size === 0;
        this.pendingImport = null;
        await this.persistCheckpoint(done);
        const completedFoldersForDone = Math.max(completedFolders, totalFolders);
        if (done) {
            this.#emitProgress({
                phase: 'done',
                totalFolders,
                completedFolders: completedFoldersForDone,
                currentFolderTitle: null,
                migratedSessions,
                error: null
            });
        } else {
            this.#emitProgress({
                phase: 'error',
                totalFolders,
                completedFolders,
                currentFolderTitle: null,
                migratedSessions,
                error: this.warnings.length > 0 ? this.warnings.join('; ') : 'Some saved sessions could not be migrated yet.'
            });
        }
        return {
            ran: true,
            migratedBindings: applyResult?.appliedSessionBindings?.length ?? 0,
            // migratedSessions counts unique legacy bookmark-folder IDs resolved to an existing or newly imported UUID session (reused checkpoint/shadow mappings included).
            migratedSessions,
            // migratedWorkspaces counts individual workspace snapshot records changed across workspaceHistory elements, favoriteWorkspaces elements and the lastKnownWorkspace object.
            migratedWorkspaces: applyResult?.migratedWorkspaces ?? 0,
            // MRU visit:<bookmarkId> key migration is owned by the MRU wiring/store lane; legacy-migration.js never touches mru.v1.* keys.
            migratedMruVisits: 0,
            warnings: [...this.warnings]
        };
    }

    async run() {
        const prepared = await this.prepare();
        if (!prepared.shouldRun) return prepared.result;
        return this.execute();
    }
}

/**
 * Runs the resumable legacy bookmark-folder -> UUID session migration.
 * @param {{ repository: object, chrome: object, importer?: object|null, mru?: object|null, sessionService?: object|null, logger?: object, rootFolderTitle?: string }} options
 * @returns {Promise<{ ran: boolean, migratedBindings: number, migratedSessions: number, migratedWorkspaces: number, migratedMruVisits: number, warnings: string[] }>}
 */
export async function runLegacyMigration({
    repository,
    chrome,
    importer = null,
    mru = null,
    sessionService = null,
    logger = console,
    rootFolderTitle = 'InfiniTabs Sessions',
    onProgress = null,
    createUuid = null,
    yieldToEventLoop = null,
    shouldContinue = null,
    operationDelayMs = 0,
    clock = () => Date.now()
} = {}) {
    const migrator = new LegacyMigrator({
        repository,
        chrome,
        importer,
        mru,
        sessionService,
        logger,
        rootFolderTitle,
        onProgress,
        createUuid,
        yieldToEventLoop,
        shouldContinue,
        operationDelayMs,
        clock
    });
    return migrator.run();
}

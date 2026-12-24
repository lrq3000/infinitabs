// Resumable one-time migration from legacy bookmark-backed InfiniTabs state to UUID logical sessions.
//
// Legacy installations persisted `windowToSession` values and workspace snapshot `sessions[].sessionId` entries as bookmark folder IDs (for example "12" or numeric 12). The redesigned core stores UUID `sessionId`s in IndexedDB and maps session bookmark folders through `shadowContainers`. This module converts those legacy references without ever writing, moving or deleting bookmark folders: bookmark subtree reads stay encapsulated in the injected BookmarkImporter, and persistence is limited to `chrome.storage.local` plus repository/importer APIs.
//
// Resumability invariant: `legacyMigration.v1` stores `{ completedLegacyFolderIds, done, sessionMap }` in `chrome.storage.local` and is saved after EVERY successfully migrated or reused session. An interruption during session K therefore resumes with sessions 1..K-1 resolved through `sessionMap` (or `shadowContainers`) and never imports the same bookmark folder twice. If an import throws, any session records created by that failed call are cleaned up deterministically before the error propagates so a retry starts from a clean state.

const STORAGE_KEYS = ['windowToSession', 'workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace', 'legacyMigration.v1'];
const CHECKPOINT_KEY = 'legacyMigration.v1';
const LOG_PREFIX = '[InfiniTabs] Legacy migration:';

const cloneValue = value => (value === undefined ? undefined : structuredClone(value));

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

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
    return { completedLegacyFolderIds, done: source.done === true, sessionMap, bookmarkRootScanDone: source.bookmarkRootScanDone === true };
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
            target.push(value);
        }
    }
    if (snapshot.sessionId !== null && snapshot.sessionId !== undefined && snapshot.sessionId !== '') target.push(snapshot.sessionId);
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
        rootFolderTitle = 'InfiniTabs Sessions'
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
        this.rootFolderIdByFolder = new Map();
        this.bookmarkCatalogFolderIds = [];
        this.primaryRootBookmarkId = null;
        this.bookmarkRootsLoaded = false;
        this.bookmarkRootScanDone = false;
        this.resolvedSessions = new Map();
        this.staleLegacyKeys = new Set();
        this.unresolvedLegacyKeys = new Set();
    }

    addWarning(message) {
        if (this.warningSet.has(message)) return;
        this.warningSet.add(message);
        this.warnings.push(message);
        // Keep the diagnostic visible in startup logs without spamming duplicate entries.
        try { this.logger?.warn?.(`${LOG_PREFIX} ${message}`); } catch { /* logger failures never break migration */ }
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

    /**
     * Finds an existing UUID session already bound to a legacy bookmark folder through shadowContainers.
     * Verified shadowContainers row shape: `{ containerId, bookmarkContainerId, baseOrderHash, status, updatedAt }` where a session root row has `containerId === sessionId` and group rows use the group logicalId as containerId. Reuse requires the owning session to exist AND its root container row to map the same bookmark folder.
     */
    async resolveShadowContainerSession(legacyKey) {
        const candidates = this.containersByBookmark.get(legacyKey) ?? [];
        for (const row of candidates) {
            // Both 'ok' and 'missing-folder' rows still prove the bookmark folder was imported into this session; a missing bookmark folder must not discard the existing UUID session binding.
            if (!isPlainObject(row)) continue;
            if (String(row.bookmarkContainerId) !== legacyKey) continue;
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
            const rootRow = this.containersById.get(ownerSessionId);
            if (!rootRow) continue;
            if (String(rootRow.bookmarkContainerId) !== legacyKey) continue;
            return ownerSessionId;
        }
        return null;
    }

    async persistCheckpoint(done) {
        const checkpoint = {
            completedLegacyFolderIds: [...this.completedLegacyFolderIds],
            done: Boolean(done),
            sessionMap: { ...this.sessionMap },
            bookmarkRootScanDone: Boolean(this.bookmarkRootScanDone)
        };
        await this.chrome.storage.local.set({ [CHECKPOINT_KEY]: checkpoint });
        return checkpoint;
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
     * Removes logical sessions created by a failed importer call (including partially materialized nodes and partial shadow mappings) so retrying the same legacy folder never creates duplicates.
     * During startup the migration gate runs before hot-path session operations, so every session ID absent from the pre-import snapshot is attributable to the failed import.
     */
    async cleanupFailedImportSessions(beforeSessionIds, legacyKey) {
        let afterSessions = [];
        try {
            afterSessions = await this.repository.listSessions();
        } catch (error) {
            this.logger?.warn?.(`${LOG_PREFIX} Unable to inspect sessions after failed import of legacy folder ${legacyKey}`, error);
            return;
        }
        const created = (Array.isArray(afterSessions) ? afterSessions : [])
            .filter(session => session && typeof session.sessionId === 'string' && !beforeSessionIds.has(session.sessionId));
        const store = this.repository.store;
        for (const session of created) {
            const sessionId = session.sessionId;
            let nodes = [];
            try {
                if (store && typeof store.getAllByIndex === 'function') {
                    nodes = await store.getAllByIndex('nodes', 'bySessionId', sessionId);
                } else if (store && typeof store.readAll === 'function') {
                    nodes = (await store.readAll('nodes')).filter(node => node && node.sessionId === sessionId);
                }
            } catch { nodes = []; }
            const logicalIds = new Set([sessionId, ...(Array.isArray(nodes) ? nodes.map(node => node?.logicalId).filter(Boolean) : [])]);
            if (store && typeof store.runTransaction === 'function') {
                const partialBookmarkIds = new Set();
                if (typeof store.getByIndex === 'function') {
                    for (const logicalId of logicalIds) {
                        try {
                            const link = await store.getByIndex('shadowLinks', 'byLogicalId', logicalId);
                            if (link && link.bookmarkId !== undefined && link.bookmarkId !== null) partialBookmarkIds.add(link.bookmarkId);
                        } catch { /* missing link index entry is expected for a partial session */ }
                    }
                }
                try {
                    await store.runTransaction(['shadowLinks', 'shadowContainers'], 'readwrite', tx => {
                        for (const bookmarkId of partialBookmarkIds) tx.delete('shadowLinks', bookmarkId);
                        for (const containerId of logicalIds) tx.delete('shadowContainers', containerId);
                    });
                } catch (error) {
                    this.logger?.warn?.(`${LOG_PREFIX} Unable to clean partial shadow mappings for session ${sessionId}`, error);
                }
            }
            try {
                // deleteSession removes the session record, its nodes and its liveLinks through the repository's bounded write sets.
                await this.repository.deleteSession(sessionId);
                if (store && typeof store.runTransaction === 'function') {
                    // Failed imports may leave unmapped outbox rows or tombstones; clear rows scoped to the failed session's logical IDs only.
                    await store.runTransaction(['exportOutbox'], 'readwrite', tx => {
                        for (const logicalId of logicalIds) tx.delete('exportOutbox', logicalId);
                    });
                }
            } catch (error) {
                this.logger?.warn?.(`${LOG_PREFIX} Unable to clean partial session ${sessionId} after failed import`, error);
            }
            this.sessionExistsCache.delete(sessionId);
        }
    }

    /**
     * Resolves one legacy bookmark folder ID to an existing or freshly imported UUID session:
     * 1. persisted checkpoint mapping (validated against repository.getSession),
     * 2. existing shadowContainers mapping (validated root container/session), or
     * 3. read-only import through BookmarkImporter.importInitialFromBookmarks with forceNewSession:true.
     */
    async resolveLegacyFolder(legacyKey) {
        if (Object.prototype.hasOwnProperty.call(this.sessionMap, legacyKey)) {
            const mapped = this.sessionMap[legacyKey];
            if (typeof mapped === 'string' && await this.isExistingSession(mapped)) {
                this.completedLegacyFolderIds.add(legacyKey);
                return { sessionId: mapped, outcome: 'reused' };
            }
            // A stale checkpoint entry must never point window/workspace storage at a missing session.
            delete this.sessionMap[legacyKey];
        }

        const containerSessionId = await this.resolveShadowContainerSession(legacyKey);
        if (containerSessionId) {
            this.sessionMap[legacyKey] = containerSessionId;
            this.completedLegacyFolderIds.add(legacyKey);
            await this.persistCheckpoint(false);
            return { sessionId: containerSessionId, outcome: 'reused' };
        }

        if (!this.importer || typeof this.importer.importInitialFromBookmarks !== 'function') {
            this.addWarning(`Legacy bookmark folder ${legacyKey} needs import but no bookmark importer is available; the reference is left unchanged for a later retry.`);
            return { sessionId: null, unresolved: true };
        }

        await this.discoverBookmarkRootCatalog();
        const rootBookmarkId = this.rootFolderIdByFolder.get(legacyKey) ?? await this.resolveRootBookmarkId();
        if (!rootBookmarkId) {
            this.addWarning(`Legacy bookmark folder ${legacyKey} could not be migrated because bookmark root "${this.rootFolderTitle}" was not found; stale references were removed.`);
            return { sessionId: null, stale: true };
        }

        const beforeSessionIds = new Set((await this.repository.listSessions()).map(session => session.sessionId));
        let mappings;
        try {
            // forceNewSession + allowTakeover:false is safe because we already checked shadowContainers above; if a race binds the folder, the coded error path below reuses the binding instead of taking over.
            mappings = await this.importer.importInitialFromBookmarks({
                rootBookmarkId,
                sessionFolderIds: [legacyKey],
                forceNewSession: true,
                allowTakeover: false
            });
        } catch (error) {
            if (error && error.code === 'BOOKMARK_FOLDER_ALREADY_BOUND') {
                // Re-scan once in case another component bound the folder between our index scan and the import call; never silently take over.
                await this.loadShadowContainerIndex();
                const racedSessionId = await this.resolveShadowContainerSession(legacyKey);
                if (racedSessionId) {
                    this.sessionMap[legacyKey] = racedSessionId;
                    this.completedLegacyFolderIds.add(legacyKey);
                    await this.persistCheckpoint(false);
                    return { sessionId: racedSessionId, outcome: 'reused' };
                }
            }
            // Clean partial rows/session created by this failed import before rethrowing: earlier checkpoints stay durable and a retry starts clean.
            await this.cleanupFailedImportSessions(beforeSessionIds, legacyKey);
            await this.persistCheckpoint(false);
            throw error;
        }

        const newSessionId = extractImportedSessionId(mappings, legacyKey);
        if (!newSessionId) {
            // The importer only imports folders found under the root; an empty selection means the legacy bookmark folder no longer exists.
            this.addWarning(`Legacy bookmark folder ${legacyKey} was not found under bookmark root "${this.rootFolderTitle}"; stale references were removed.`);
            return { sessionId: null, stale: true };
        }

        if (typeof this.repository.materializePending === 'function') await this.repository.materializePending();
        if (!(await this.repository.getSession(newSessionId))) {
            // Defensive: importer reported a session that is not readable. Treat as unresolved rather than writing a dangling UUID.
            this.addWarning(`Imported session ${newSessionId} for legacy bookmark folder ${legacyKey} was not readable; reference left unchanged.`);
            return { sessionId: null, unresolved: true };
        }
        this.sessionExistsCache.set(newSessionId, true);
        this.sessionMap[legacyKey] = newSessionId;
        this.completedLegacyFolderIds.add(legacyKey);
        // Checkpoint immediately after each materialized session so interruption halfway through session K reuses sessions 1..K-1.
        await this.persistCheckpoint(false);
        return { sessionId: newSessionId, outcome: 'imported' };
    }

    /** Migrates one workspace snapshot in place-safe clone form; returns the cloned/migrated snapshot and whether any session reference changed. */
    async migrateWorkspaceSnapshot(snapshot, contextLabel) {
        if (!isPlainObject(snapshot)) return { snapshot, changed: false };
        const migrated = cloneValue(snapshot);
        let changed = false;

        const resolveReference = async rawValue => {
            const rawKey = String(rawValue);
            if (this.resolvedSessions.has(rawKey)) return { action: 'replace', sessionId: this.resolvedSessions.get(rawKey) };
            if (this.staleLegacyKeys.has(rawKey)) return { action: 'drop' };
            if (this.unresolvedLegacyKeys.has(rawKey)) return { action: 'keep' };
            if (await this.isValidSessionReference(rawValue)) return { action: 'keep' };
            // Defensive fallback: an unexpected reference not seen in the pre-scan stays unmodified rather than being dropped.
            return { action: 'keep' };
        };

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
                if (await this.isValidSessionReference(rawValue)) {
                    nextSessions.push(entry);
                    continue;
                }
                const decision = await resolveReference(rawValue);
                if (decision.action === 'replace') {
                    if (entry.sessionId !== decision.sessionId) {
                        entry.sessionId = decision.sessionId;
                        changed = true;
                    }
                    nextSessions.push(entry);
                } else if (decision.action === 'drop') {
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
            if (rawValue !== null && rawValue !== undefined && rawValue !== '' && !(await this.isValidSessionReference(rawValue))) {
                const decision = await resolveReference(rawValue);
                if (decision.action === 'replace') {
                    migrated.sessionId = decision.sessionId;
                    changed = true;
                } else if (decision.action === 'drop') {
                    delete migrated.sessionId;
                    changed = true;
                }
            }
        }
        return { snapshot: migrated, changed };
    }

    async migrateWorkspaceCollection(storageValue, label) {
        if (Array.isArray(storageValue)) {
            const result = [];
            let changed = false;
            let snapshotsChanged = 0;
            for (let index = 0; index < storageValue.length; index += 1) {
                const migration = await this.migrateWorkspaceSnapshot(storageValue[index], `${label}[${index}]`);
                result.push(migration.snapshot);
                if (migration.changed) {
                    changed = true;
                    snapshotsChanged += 1;
                }
            }
            return { value: result, changed, snapshotsChanged };
        }
        if (isPlainObject(storageValue)) {
            const result = {};
            let changed = false;
            let snapshotsChanged = 0;
            for (const [key, snapshot] of Object.entries(storageValue)) {
                const migration = await this.migrateWorkspaceSnapshot(snapshot, `${label}.${key}`);
                result[key] = migration.snapshot;
                if (migration.changed) {
                    changed = true;
                    snapshotsChanged += 1;
                }
            }
            return { value: result, changed, snapshotsChanged };
        }
        return { value: storageValue, changed: false, snapshotsChanged: 0 };
    }

    async run() {
        const storage = this.chrome.storage.local;
        const stored = (await storage.get([...STORAGE_KEYS])) ?? {};
        const checkpoint = normalizeCheckpoint(stored[CHECKPOINT_KEY]);
        const windowMap = normalizeWindowMap(stored.windowToSession);
        const originalWindowEntries = Object.entries(windowMap);

        // Build the shadowContainers index once (O(S)) before any resolution so per-folder reuse checks stay O(1) map lookups.
        await this.loadShadowContainerIndex();

        // Collect every raw session reference in encounter order without touching bookmarks.
        const rawReferences = [];
        for (const [, value] of originalWindowEntries) if (value !== null && value !== undefined && value !== '') rawReferences.push(value);
        for (const field of ['workspaceHistory', 'favoriteWorkspaces']) {
            forEachWorkspaceSnapshot(stored[field], snapshot => collectSnapshotSessionReferences(snapshot, rawReferences));
        }
        collectSnapshotSessionReferences(stored.lastKnownWorkspace, rawReferences);

        const legacyKeysInOrder = [];
        const seenLegacyKeys = new Set();
        for (const rawValue of rawReferences) {
            if (await this.isValidSessionReference(rawValue)) continue;
            const key = String(rawValue);
            if (seenLegacyKeys.has(key)) continue;
            seenLegacyKeys.add(key);
            legacyKeysInOrder.push(key);
        }

        this.sessionMap = { ...checkpoint.sessionMap };
        this.completedLegacyFolderIds = new Set(checkpoint.completedLegacyFolderIds);
        this.bookmarkRootScanDone = checkpoint.bookmarkRootScanDone;
        const checkpointExists = stored[CHECKPOINT_KEY] !== undefined;
        const needsRecoveryRootScan = checkpointExists && !checkpoint.bookmarkRootScanDone;
        const shouldRun = legacyKeysInOrder.length > 0 || needsRecoveryRootScan;

        // Fast paths: fresh profiles or fully completed migrations return ran:false without touching bookmarks or the importer.
        if (!shouldRun) {
            if (checkpoint.done && checkpoint.bookmarkRootScanDone) {
                return { ran: false, migratedBindings: 0, migratedSessions: 0, migratedWorkspaces: 0, migratedMruVisits: 0, warnings: [] };
            }
            // Fresh install or already-UUID storage with nothing to convert. Persist completion only when a checkpoint existed or session bindings existed, avoiding a needless storage write for brand-new profiles.
            const hadMigrationState = checkpointExists || originalWindowEntries.length > 0
                || stored.workspaceHistory !== undefined || stored.favoriteWorkspaces !== undefined || stored.lastKnownWorkspace !== undefined;
            if (hadMigrationState && !checkpoint.done) {
                // New-version profiles may already use UUID bindings with no legacy checkpoint; mark root scan complete without reading bookmarks because there was no legacy bookmark evidence to scan.
                this.bookmarkRootScanDone = true;
                await this.persistCheckpoint(true);
            }
            return { ran: false, migratedBindings: 0, migratedSessions: 0, migratedWorkspaces: 0, migratedMruVisits: 0, warnings: [] };
        }

        // Enumerate every saved session folder under all matching bookmark roots so folders never referenced by old
        // window/workspace storage are imported too (legacy session lists were the root's child folders).
        if (this.importer && typeof this.importer.discoverRoot === 'function') {
            await this.discoverBookmarkRootCatalog();
        }
        const orderedFolderKeys = [];
        const seenFolderKeys = new Set();
        for (const key of [...legacyKeysInOrder, ...(this.bookmarkCatalogFolderIds ?? [])]) {
            if (seenFolderKeys.has(key)) continue;
            seenFolderKeys.add(key);
            orderedFolderKeys.push(key);
        }
        let migratedSessions = 0;
        for (const legacyKey of orderedFolderKeys) {
            const resolution = await this.resolveLegacyFolder(legacyKey);
            if (resolution.sessionId) {
                this.resolvedSessions.set(legacyKey, resolution.sessionId);
                migratedSessions += 1;
            } else if (resolution.stale) {
                this.staleLegacyKeys.add(legacyKey);
            } else {
                this.unresolvedLegacyKeys.add(legacyKey);
            }
        }

        // Apply windowToSession replacements/removals after resolution so interrupted resolution leaves storage bindings untouched until checkpointed.
        const nextWindowMap = { ...windowMap };
        const windowBindingChanges = [];
        const staleRemovedWindowKeys = [];
        let migratedBindings = 0;
        for (const [windowKey, rawValue] of originalWindowEntries) {
            if (rawValue === null || rawValue === undefined || rawValue === '') continue;
            if (await this.isValidSessionReference(rawValue)) continue;
            const legacyKey = String(rawValue);
            if (this.resolvedSessions.has(legacyKey)) {
                const sessionId = this.resolvedSessions.get(legacyKey);
                if (nextWindowMap[windowKey] !== sessionId) {
                    nextWindowMap[windowKey] = sessionId;
                    windowBindingChanges.push([windowKey, sessionId]);
                    migratedBindings += 1;
                }
            } else if (this.staleLegacyKeys.has(legacyKey)) {
                if (Object.prototype.hasOwnProperty.call(nextWindowMap, windowKey)) {
                    delete nextWindowMap[windowKey];
                    staleRemovedWindowKeys.push(windowKey);
                }
            }
        }

        const serviceCanBind = this.sessionService && typeof this.sessionService.bindWindowToSession === 'function';
        if (this.sessionService) {
            const serviceMap = isPlainObject(this.sessionService.windowToSession) ? this.sessionService.windowToSession : null;
            const directUpdates = [];
            if (serviceCanBind) {
                for (const [windowKey, sessionId] of windowBindingChanges) {
                    const numericWindowId = Number(windowKey);
                    if (Number.isSafeInteger(numericWindowId) && String(numericWindowId) === String(windowKey)) {
                        // Verified SessionService.bindWindowToSession side effects: persists windowToSession, updates session.lastBoundWindowId metadata, optionally syncs native tabs (disabled via syncLive:false + skipLiveSync:true) and notifies the bridge (a runtime message only; it never touches tabs or bookmarks). scheduleShadow:false avoids a flush during startup migration.
                        await this.sessionService.bindWindowToSession(windowKey, sessionId, { syncLive: false, skipLiveSync: true, scheduleShadow: false });
                    } else {
                        directUpdates.push([windowKey, sessionId]);
                        if (serviceMap) serviceMap[windowKey] = sessionId;
                    }
                }
                if (staleRemovedWindowKeys.length > 0 && serviceMap) {
                    for (const windowKey of staleRemovedWindowKeys) delete serviceMap[windowKey];
                }
                if ((directUpdates.length > 0 || staleRemovedWindowKeys.length > 0) && serviceMap) {
                    await storage.set({ windowToSession: { ...serviceMap } });
                }
            } else {
                if (serviceMap) {
                    for (const [windowKey, sessionId] of windowBindingChanges) serviceMap[windowKey] = sessionId;
                    for (const windowKey of staleRemovedWindowKeys) delete serviceMap[windowKey];
                    await storage.set({ windowToSession: { ...serviceMap } });
                } else if (windowBindingChanges.length > 0 || staleRemovedWindowKeys.length > 0) {
                    await storage.set({ windowToSession: { ...nextWindowMap } });
                }
            }
        } else if (windowBindingChanges.length > 0 || staleRemovedWindowKeys.length > 0) {
            await storage.set({ windowToSession: { ...nextWindowMap } });
        }

        // Migrate workspace snapshots across the verified SessionService storage keys: workspaceHistory (array), favoriteWorkspaces (array), lastKnownWorkspace (object).
        let migratedWorkspaces = 0;
        const workspaceUpdates = {};
        const migratedWorkspaceState = {};
        for (const [storageKey, label] of [['workspaceHistory', 'workspaceHistory'], ['favoriteWorkspaces', 'favoriteWorkspaces']]) {
            if (stored[storageKey] === undefined) continue;
            const migration = await this.migrateWorkspaceCollection(stored[storageKey], label);
            if (migration.changed) {
                workspaceUpdates[storageKey] = migration.value;
                migratedWorkspaceState[storageKey] = migration.value;
                migratedWorkspaces += migration.snapshotsChanged;
            }
        }
        if (stored.lastKnownWorkspace !== undefined && stored.lastKnownWorkspace !== null) {
            const migration = await this.migrateWorkspaceSnapshot(stored.lastKnownWorkspace, 'lastKnownWorkspace');
            if (migration.changed) {
                workspaceUpdates.lastKnownWorkspace = migration.snapshot;
                migratedWorkspaceState.lastKnownWorkspace = migration.snapshot;
                migratedWorkspaces += 1;
            }
        }
        if (Object.keys(workspaceUpdates).length > 0) {
            await storage.set(workspaceUpdates);
            if (this.sessionService) {
                // Keep the live SessionService mirrors consistent so no extra init() is needed for workspace state.
                if (Object.prototype.hasOwnProperty.call(migratedWorkspaceState, 'workspaceHistory')) this.sessionService.workspaceHistory = cloneValue(migratedWorkspaceState.workspaceHistory);
                if (Object.prototype.hasOwnProperty.call(migratedWorkspaceState, 'favoriteWorkspaces')) this.sessionService.favoriteWorkspaces = cloneValue(migratedWorkspaceState.favoriteWorkspaces);
                if (Object.prototype.hasOwnProperty.call(migratedWorkspaceState, 'lastKnownWorkspace')) this.sessionService.lastKnownWorkspace = cloneValue(migratedWorkspaceState.lastKnownWorkspace);
            }
        }

        if (this.importer && typeof this.importer.discoverRoot === 'function' && this.unresolvedLegacyKeys.size === 0) {
            // Root enumeration completed without unresolved folders; later boots can use the zero-bookmark fast path.
            this.bookmarkRootScanDone = true;
        }
        const done = this.unresolvedLegacyKeys.size === 0;
        await this.persistCheckpoint(done);
        return {
            ran: true,
            migratedBindings,
            // migratedSessions counts unique legacy bookmark-folder IDs resolved to an existing or newly imported UUID session (reused checkpoint/shadow mappings included).
            migratedSessions,
            // migratedWorkspaces counts individual workspace snapshot records changed across workspaceHistory elements, favoriteWorkspaces elements and the lastKnownWorkspace object.
            migratedWorkspaces,
            // MRU visit:<bookmarkId> key migration is owned by the MRU wiring/store lane; legacy-migration.js never touches mru.v1.* keys.
            migratedMruVisits: 0,
            warnings: [...this.warnings]
        };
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
    rootFolderTitle = 'InfiniTabs Sessions'
} = {}) {
    const migrator = new LegacyMigrator({ repository, chrome, importer, mru, sessionService, logger, rootFolderTitle });
    return migrator.run();
}

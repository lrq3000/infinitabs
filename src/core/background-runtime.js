// InfiniTabs background runtime: constructs and owns the IndexedDB-primary core lifecycle and
// routes MV3 runtime messages to the repository, session service, event bridge, live-tab sync,
// bookmark shadow coordinator, explicit restore importer, and MRU adapter.
//
// MV3 worker wake invariant: background.js registers chrome.runtime.onMessage synchronously at
// module evaluation so Chrome delivers the event that woke the worker. Every handler then awaits
// this runtime's single shared init()/ready() promise before touching core services. Store open
// (including legacy journal migration) and repository initialization complete before normal operations are served.
//
// Integration module seams:
//   - MRU wiring: `loadMruWiringModule()` returns the statically imported `../mru/wiring.js` module so
//     `createMruChromeAdapter` is constructed in the real MV3 service worker. Chrome disallows dynamic
//     import() in ServiceWorkerGlobalScope, so the production path must not rely on it; the optional
//     injected loader remains for failure-path tests and null-safe fallbacks.
//   - Legacy migration: `loadLegacyMigrationModule()` returns the statically imported `./legacy-migration.js`
//     module for the same reason; prepared migration runs in the background after core startup binds windows,
//     and a legacy `lastKnownWorkspace` reloadOnRestart restore is deferred until translation completes.
//
// Bookmark hot-path invariant: ordinary tab/session/move/group operations in this module never
// load a session from bookmark folders and never read bookmark subtrees. Explicit restore/import
// bookmark reads live only inside BookmarkImporter.

import { LogicalStore, DATABASE_NAME } from './logical-store.js';
import { LogicalRepository } from './logical-repository.js';
import { BookmarkGateway } from './bookmark-gateway.js';
import { BookmarkShadowCoordinator, mergeBookmarkShadowSettings } from './bookmark-shadow.js';
import { BookmarkImporter } from './bookmark-importer.js';
import { SessionEventBridge } from './session-event-bridge.js';
import { SessionService } from './session-service.js';
import { LiveTabSync, defaultIsInternalTab } from './live-tab-sync.js';
import { LogicalSearch } from './logical-search.js';
import {
    LEGACY_MIGRATION_MESSAGE_TYPES,
    createIdleLegacyMigrationStatus,
    normalizeLegacyMigrationStatus
} from './legacy-migration-status.js';
import * as staticMruWiringModule from '../mru/wiring.js';
import * as staticLegacyMigrationModule from './legacy-migration.js';
import { formatGroupTitle } from '../utils.js';
import { WORD_LIST } from '../words.js';

const BRIDGE_QUERY_TYPES = new Set([
    'GET_SESSION_META',
    'GET_SESSION_SYNC',
    'GET_CONTAINER_PAGE',
    'GET_LOGICAL_ITEMS',
    'GET_SESSIONS_LIST'
]);

const createWorkerEpoch = () => (typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `worker-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const SHADOW_MESSAGE_TYPES = new Set([
    'GET_BOOKMARK_SHADOW_STATUS',
    'SET_BOOKMARK_SHADOW_ENABLED',
    'SET_BOOKMARK_SHADOW_SETTINGS',
    'FLUSH_BOOKMARK_SHADOW',
    'LIST_BOOKMARK_RESTORE_SOURCES',
    'RESTORE_SESSION_FROM_BOOKMARKS',
    'LIST_BOOKMARK_CONFLICTS',
    'RESOLVE_BOOKMARK_CONFLICT'
]);

const STORAGE_PREFERENCE_KEYS = [
    'windowToSession',
    'workspaceHistory',
    'favoriteWorkspaces',
    'lastKnownWorkspace',
    'historySize',
    'reloadOnRestart',
    'nameSessionsWithWords',
    'selectLastActiveTab',
    'maxTabHistory',
    'bookmarkShadow'
];

const MIN_SHADOW_DELAY_MS = 15_000; // 0.25 minute Options UI lower clamp
const MAX_SHADOW_DELAY_MS = 3_600_000; // 60 minute Options UI upper clamp
const MAX_GROUP_DEPTH = 64;
// Explicit test-only deterministic migration pacing hook. Production profiles do not contain this key (zero delay default).
const LEGACY_MIGRATION_TEST_DELAY_KEY = '__infinitabsTestLegacyMigrationDelayMs';
const MAX_LEGACY_MIGRATION_TEST_DELAY_MS = 5000;
// Test-only startup barrier used by the real Chromium legacy verifier to inject an open-window legacy binding before
// background initialization reads storage preferences; absent in production profiles (no wait) and capped defensively.
const STARTUP_GATE_TEST_KEY = '__infinitabsTestStartupGate';
const MAX_STARTUP_GATE_WAIT_MS = 15000;

const clone = value => (value === undefined ? undefined : structuredClone(value));

const makeCodedError = (code, message) => {
    const error = new Error(message);
    error.code = code;
    return error;
};

/**
 * MRU wiring loader seam (contract Section 4). Returns the statically imported production module by
 * default because MV3 service workers cannot use dynamic import(); an optional injected importModule
 * remains for deterministic failure-path tests.
 */
export async function loadMruWiringModule(logger = console, importModule = null) {
    const report = error => {
        const missing = error?.code === 'ERR_MODULE_NOT_FOUND';
        const message = missing
            ? '[InfiniTabs] MRU wiring module is not present yet; using null-safe MRU shim'
            : '[InfiniTabs] Failed to load MRU wiring module; using null-safe MRU shim';
        logger?.warn?.(missing ? message : `${message}: ${error?.message ?? error}`, error);
        return null;
    };
    // Optional importer seam keeps failure-path tests deterministic while production uses the static module.
    if (typeof importModule === 'function') {
        try {
            return await importModule().catch(report);
        } catch (error) {
            return report(error);
        }
    }
    return staticMruWiringModule;
}

/**
 * Legacy-migration loader seam (contract Section 6). Returns the statically imported production module
 * by default (dynamic import is disallowed in MV3 service workers); injected import errors log and fall back.
 */
export async function loadLegacyMigrationModule(logger = console, importModule = null) {
    const report = error => {
        const missing = error?.code === 'ERR_MODULE_NOT_FOUND';
        const message = missing
            ? '[InfiniTabs] Legacy migration module is not present yet; continuing without legacy migration'
            : '[InfiniTabs] Failed to load legacy migration module; continuing without legacy migration';
        logger?.warn?.(missing ? message : `${message}: ${error?.message ?? error}`, error);
        return null;
    };
    // Optional importer seam keeps failure-path tests deterministic while production uses the static module.
    if (typeof importModule === 'function') {
        try {
            return await importModule().catch(report);
        } catch (error) {
            return report(error);
        }
    }
    return staticLegacyMigrationModule;
}

/**
 * Factory hook consumed by BackgroundRuntime: constructs the real MRU adapter when the wiring
 * module exports `createMruChromeAdapter`; otherwise returns null and the runtime keeps its
 * documented null-safe shim. Exported so the post-merge seam tests can assert construction.
 */
export function constructMruAdapter(wiringModule, dependencies) {
    if (!wiringModule || typeof wiringModule.createMruChromeAdapter !== 'function') return null;
    return wiringModule.createMruChromeAdapter(dependencies);
}

/**
 * Null-safe MRU shim exposing the exact contract method names with safe defaults. It performs no
 * bookmark or storage work and never pretends shortcut assignments were applied.
 */
export function createFallbackMruAdapter(chrome, logger = console) {
    const isWorkspaceBridgeUrl = url => {
        if (typeof url !== 'string' || url.length === 0) return false;
        const withoutHash = url.split('#', 1)[0];
        const bridgeUrl = chrome?.runtime?.getURL?.('mru/popup.html?bridge=workspace');
        if (typeof bridgeUrl === 'string' && withoutHash === bridgeUrl) return true;
        return /^chrome-extension:\/\/[^/]+\/mru\/popup\.html\?(?:[^#]*&)?bridge=workspace(?:&|$)/i.test(withoutHash);
    };
    return {
        fallback: true,
        start() {},
        async handleMessage() {
            return { error: 'MRU switcher wiring is unavailable on this branch' };
        },
        isInternalTab(tab) {
            return defaultIsInternalTab(tab, chrome);
        },
        isWorkspaceBridgeTab(tab) {
            if (!tab || typeof tab !== 'object') return false;
            return [tab.url, tab.pendingUrl].some(isWorkspaceBridgeUrl);
        },
        async isInternalWindow(window) {
            if (!window) return false;
            // Only popup windows whose every observed tab is internal are excluded; a bridge in a
            // normal window can become a real browsing window after binding/mounting.
            if (window.type !== 'popup') return false;
            const tabs = Array.isArray(window.tabs)
                ? window.tabs
                : await chrome?.tabs?.query?.({ windowId: window.id }).catch(() => []);
            return Array.isArray(tabs) && tabs.length > 0 && tabs.every(tab => defaultIsInternalTab(tab, chrome));
        },
        isInternalWindowId() {
            return false;
        },
        windowRemoved() {
            return false;
        },
        stateChanged() {},
        observeLogicalVisit() {},
        onTabVisited() {},
        async captureLogicalDeletion() {},
        async refreshWorkingSetCatalog() {},
        logger
    };
}

/** Default timers unref Node handles so disabled/quiet shadow timers never keep test processes alive. */
const createDefaultTimers = () => ({
    setTimeout(callback, delay) {
        const handle = setTimeout(callback, delay);
        if (handle && typeof handle.unref === 'function') handle.unref();
        return handle;
    },
    clearTimeout(handle) {
        if (handle !== null && handle !== undefined) clearTimeout(handle);
    }
});

const comparePathLabels = (left, right) => {
    const shared = Math.min(left.length, right.length);
    for (let index = 0; index < shared; index += 1) {
        if (left[index] !== right[index]) return left[index] - right[index];
    }
    return left.length - right.length;
};

export class BackgroundRuntime {
    #initializing = null;
    #initialized = false;
    #cleaningCore = false;
    #initOptions = {};

    constructor({
        chrome,
        logger = console,
        store = null,
        repository = null,
        gateway = null,
        sessionService = null,
        eventBridge = null,
        liveSync = null,
        importer = null,
        bookmarkShadow = null,
        mru = null,
        importMruWiring = null,
        loadMruWiring = null,
        importLegacyMigration = null,
        loadLegacyMigration = null,
        createMruAdapter = constructMruAdapter,
        legacyFullStateCompatibility = false,
        enableLegacyFullState = false,
        timers = createDefaultTimers(),
        clock = () => Date.now(),
        createUuid = null,
        indexedDBFactory = null
    } = {}) {
        if (!chrome || typeof chrome !== 'object') throw new TypeError('BackgroundRuntime requires a chrome-like object');
        this.chrome = chrome;
        this.logger = logger && typeof logger === 'object' ? logger : console;
        this.timers = timers;
        this.clock = typeof clock === 'function' ? clock : () => Date.now();
        const mruLoader = importMruWiring ?? loadMruWiring ?? loadMruWiringModule;
        const legacyLoader = importLegacyMigration ?? loadLegacyMigration ?? loadLegacyMigrationModule;
        this.importMruWiring = typeof mruLoader === 'function' ? mruLoader : loadMruWiringModule;
        this.importLegacyMigration = typeof legacyLoader === 'function' ? legacyLoader : loadLegacyMigrationModule;
        this.createMruAdapter = typeof createMruAdapter === 'function' ? createMruAdapter : constructMruAdapter;
        // Legacy N-item GET_CURRENT_SESSION_STATE compatibility exists only behind this non-default
        // flag; default routing never walks all containers to return a full logicalTabs array.
        this.legacyFullStateCompatibility = Boolean(legacyFullStateCompatibility || enableLegacyFullState);
        this.indexedDBFactory = indexedDBFactory;
        this.#injectedServices = new Set();
        // Optional injected foundation services keep the lifecycle unit-testable in Node without IndexedDB.
        if (store) this.#injectedServices.add('store');
        if (repository) this.#injectedServices.add('repository');
        if (gateway) this.#injectedServices.add('gateway');
        if (sessionService) this.#injectedServices.add('sessionService');
        if (eventBridge) this.#injectedServices.add('eventBridge');
        if (liveSync) this.#injectedServices.add('liveSync');
        if (importer) this.#injectedServices.add('importer');
        if (bookmarkShadow) this.#injectedServices.add('bookmarkShadow');
        if (mru) this.#injectedServices.add('mru');
        this.store = store;
        this.repository = repository;
        this.gateway = gateway;
        this.sessionService = sessionService;
        this.eventBridge = eventBridge;
        this.liveSync = liveSync;
        this.importer = importer;
        this.shadowCoordinator = bookmarkShadow;
        this.mru = mru;
        this.logicalSearch = null;
        this.preferences = {
            reloadOnRestart: false,
            nameSessionsWithWords: false,
            selectLastActiveTab: true,
            maxTabHistory: 100
        };
        this.tabHistory = new Map();
        this.mountedState = new Map();
        this.#startupRestorePending = false;
        this.#startupRestoreDeferred = false;
        this.#mruStarted = false;
        this.#shadowInitialized = false;
        this.#workspaceTimer = null;
        this.#storageChangeHandler = null;
    }

    #injectedServices = new Set();
    #listenersAttached = false;
    #startupRestorePending;
    #startupRestoreDeferred;
    #startupRestoreDeferredSnapshot = null;
    #lastLegacyMigrator = null;
    #mruStarted;
    #shadowInitialized = false;
    #repositoryEventListener = null;
    #legacyMigrationModule = null;
    #legacyMigrationModuleLoaded = false;
    #legacyMigrationChecked = false;
    #legacyMigrationNeedsRun = false;
    #legacyMigrationSettled = false;
    #legacyMigrationPrepared = null;
    #legacyMigrationTask = null;
    #legacyMigrationProgress = createIdleLegacyMigrationStatus();
    #legacyMigrationStatus = createIdleLegacyMigrationStatus();
    #legacyMigrationTestDelayMs = 0;
    #shadowMigrationFence = false;
    #workspaceTimer;
    #storageChangeHandler;
    #workerEpoch = null;
    #moveQueue = Promise.resolve();
    #windowBindingQueue = new Map();
    // CREATE_EMPTY_SESSION handoff: while the source window is being unloaded and rebound to
    // the fresh destination session, native tab events in that window route to the destination
    // session instead of importing a late user tab into the previous source session.
    #pendingSessionTargets = new Map();

    get initialized() {
        return this.#initialized;
    }

    /** Ephemeral epoch generated for the current worker core initialization (never persisted). */
    get workerEpoch() {
        return this.#workerEpoch;
    }

    /** Bounded current legacy-import status for sidebar queries and broadcasts (never contains bookmark/node lists). */
    getLegacyMigrationStatus() {
        return { ...this.#legacyMigrationStatus };
    }

    #broadcastLegacyMigrationStatus() {
        try {
            const result = this.chrome.runtime?.sendMessage?.({
                type: LEGACY_MIGRATION_MESSAGE_TYPES.CHANGED,
                status: this.getLegacyMigrationStatus()
            });
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch { /* no receiver is an expected condition */ }
    }

    #setLegacyMigrationStatus(rawStatus, { broadcast = true } = {}) {
        const next = normalizeLegacyMigrationStatus(rawStatus);
        const changed = JSON.stringify(next) !== JSON.stringify(this.#legacyMigrationStatus);
        this.#legacyMigrationStatus = next;
        if (broadcast && changed) this.#broadcastLegacyMigrationStatus();
        return next;
    }

    #resetLegacyMigrationProgress(rawStatus) {
        const next = normalizeLegacyMigrationStatus(rawStatus);
        this.#legacyMigrationProgress = next;
        this.#setLegacyMigrationStatus(next);
    }

    #handleLegacyMigrationProgress(rawStatus) {
        const previous = this.#legacyMigrationProgress;
        const next = normalizeLegacyMigrationStatus(rawStatus);
        this.#legacyMigrationProgress = next;
        this.#setLegacyMigrationStatus(next);
        const folderCompleted = next.phase === 'importing'
            && (next.completedFolders > previous.completedFolders || next.migratedSessions > previous.migratedSessions);
        if (folderCompleted) {
            try {
                const notification = this.eventBridge?.notifySessionListChanged?.();
                if (notification && typeof notification.catch === 'function') notification.catch(() => {});
            } catch { /* sidebar refresh is best-effort */ }
        }
    }

    #createLegacyMigrator(legacyModule) {
        if (!legacyModule || typeof legacyModule.LegacyMigrator !== 'function') return null;
        return new legacyModule.LegacyMigrator({
            repository: this.repository,
            sessionService: this.sessionService,
            chrome: this.chrome,
            importer: this.importer,
            mru: this.mru,
            logger: this.logger,
            onProgress: status => this.#handleLegacyMigrationProgress(status),
            createUuid: () => (typeof globalThis.crypto?.randomUUID === 'function'
                ? globalThis.crypto.randomUUID()
                : `${this.clock()}-${Math.random()}`),
            shouldContinue: () => this.#shadowEnabled(),
            operationDelayMs: this.#legacyMigrationTestDelayMs,
            clock: this.clock,
            additionalWorkspaceSnapshots: this.#startupRestoreDeferredSnapshot
                ? [clone(this.#startupRestoreDeferredSnapshot)]
                : []
        });
    }

    async #loadLegacyMigrationModuleOnce() {
        if (this.#legacyMigrationModuleLoaded) return this.#legacyMigrationModule;
        this.#legacyMigrationModuleLoaded = true;
        const legacyModule = await this.#loadIntegrationModule('legacy migration module', this.importLegacyMigration);
        this.#legacyMigrationModule = legacyModule ?? null;
        if (legacyModule && typeof legacyModule.LegacyMigrator !== 'function' && typeof legacyModule.runLegacyMigration !== 'function') {
            this.logger.warn('[InfiniTabs] Legacy migration module does not export runLegacyMigration; continuing without legacy migration');
        }
        return this.#legacyMigrationModule;
    }

    /**
     * Bounded local preparation (storage/repository reads only, zero bookmark calls) deciding whether background bookmark
     * migration is needed. Fast paths settle immediately so fresh/completed profiles keep their zero-bookmark startup.
     */
    async #prepareLegacyMigrationForEnabledShadow() {
        this.#legacyMigrationChecked = true;
        const legacyModule = await this.#loadLegacyMigrationModuleOnce();
        if (!legacyModule) {
            this.#legacyMigrationNeedsRun = false;
            this.#legacyMigrationSettled = true;
            this.#legacyMigrationPrepared = null;
            return false;
        }
        if (typeof legacyModule.LegacyMigrator === 'function') {
            const migrator = this.#createLegacyMigrator(legacyModule);
            try {
                const prepared = await migrator.prepare();
                if (prepared?.shouldRun) {
                    this.#legacyMigrationNeedsRun = true;
                    this.#legacyMigrationSettled = false;
                    this.#legacyMigrationPrepared = { migrator };
                    return true;
                }
                this.#legacyMigrationNeedsRun = false;
                this.#legacyMigrationSettled = true;
                this.#legacyMigrationPrepared = null;
                return false;
            } catch (error) {
                this.logger.warn('[InfiniTabs] Legacy migration deferred:', error);
                this.#legacyMigrationNeedsRun = true;
                this.#legacyMigrationSettled = false;
                this.#legacyMigrationPrepared = { migrator, prepareError: error };
                this.#resetLegacyMigrationProgress({ phase: 'error', error: error?.message ?? String(error) });
                return true;
            }
        }
        if (typeof legacyModule.runLegacyMigration === 'function') {
            this.#legacyMigrationNeedsRun = true;
            this.#legacyMigrationSettled = false;
            this.#legacyMigrationPrepared = { custom: true };
            return true;
        }
        this.#legacyMigrationNeedsRun = false;
        this.#legacyMigrationSettled = true;
        return false;
    }

    async #prepareLegacyMigrationForRetry() {
        const legacyModule = await this.#loadLegacyMigrationModuleOnce();
        if (!legacyModule) throw new Error('Legacy migration module is unavailable');
        if (typeof legacyModule.LegacyMigrator === 'function') {
            const migrator = this.#createLegacyMigrator(legacyModule);
            const prepared = await migrator.prepare();
            if (prepared?.shouldRun) {
                this.#legacyMigrationPrepared = { migrator };
                return true;
            }
            this.#legacyMigrationPrepared = null;
            return false;
        }
        if (typeof legacyModule.runLegacyMigration === 'function') {
            this.#legacyMigrationPrepared = { custom: true };
            return true;
        }
        throw new Error('Legacy migration module is unavailable');
    }

    async #beginShadowMigrationFence() {
        if (this.#shadowMigrationFence) return;
        this.#shadowMigrationFence = true;
        try {
            if (this.shadowCoordinator && typeof this.shadowCoordinator.beginExternalMaintenance === 'function') {
                await this.shadowCoordinator.beginExternalMaintenance('legacy-migration');
            }
        } catch (error) {
            this.logger.warn?.('[InfiniTabs] Failed to fence bookmark shadow during legacy migration', error);
        }
    }

    async #releaseShadowMigrationFence() {
        if (!this.#shadowMigrationFence) return;
        this.#shadowMigrationFence = false;
        try {
            this.shadowCoordinator?.endExternalMaintenance?.();
        } catch (error) {
            this.logger.warn?.('[InfiniTabs] Failed to release bookmark shadow migration fence', error);
        }
        if (!this.#shadowEnabled()) return;
        try {
            await this.#ensureShadowInitialized();
            if (typeof this.shadowCoordinator?.refreshStatus === 'function') {
                const status = await this.shadowCoordinator.refreshStatus();
                if ((status?.pendingOutboxCount ?? 0) > 0 || (status?.pendingInboxCount ?? 0) > 0) {
                    this.shadowCoordinator.scheduleFlush?.();
                }
            }
        } catch (error) {
            this.logger.warn?.('[InfiniTabs] Failed to initialize bookmark shadow after legacy migration', error);
        }
    }

    async #settleLegacyMruVisits({ dropUnmapped = true } = {}) {
        const recencyStore = this.mru?.recencyStore ?? null;
        if (!recencyStore) return;
        try {
            let resolution = null;
            if (typeof recencyStore.resolvePendingLegacyVisits === 'function') {
                resolution = await recencyStore.resolvePendingLegacyVisits();
            }
            // A transient shadowLinks read failure keeps unresolved visits retained for a later retry instead of dropping them.
            if (resolution?.transientFailures > 0 || recencyStore.lastLegacyTransientFailures > 0) return;
            if (dropUnmapped && typeof recencyStore.finalizePendingLegacyVisits === 'function') {
                await recencyStore.finalizePendingLegacyVisits({ dropUnmapped: true });
            }
        } catch (error) {
            this.logger.warn?.('[InfiniTabs] Legacy MRU visit migration deferred:', error);
        }
    }

    #settleLegacyMruVisitsWhenDisabled() {
        void (async () => {
            try {
                const stored = (await this.chrome.storage?.local?.get?.('legacyMigration.v1')) ?? {};
                const checkpoint = stored['legacyMigration.v1'];
                if (checkpoint?.done === true && checkpoint?.bookmarkRootScanDone === true) {
                    await this.#settleLegacyMruVisits({ dropUnmapped: true });
                }
            } catch { /* best-effort cleanup; pending visits stay retained */ }
        })();
    }

    async #handleShadowDisabledDuringMigration() {
        if (this.#legacyMigrationTask) return; // Active task observes shouldContinue=false and releases the fence when paused.
        if (!this.#shadowMigrationFence) {
            if (this.#legacyMigrationNeedsRun && !this.#legacyMigrationSettled) {
                this.#setLegacyMigrationStatus({
                    phase: 'idle',
                    totalFolders: 0,
                    completedFolders: 0,
                    currentFolderTitle: null,
                    migratedSessions: this.#legacyMigrationProgress.migratedSessions,
                    error: null
                });
                this.#legacyMigrationChecked = false;
                this.#legacyMigrationPrepared = null;
            }
            return;
        }
        this.#shadowMigrationFence = false;
        try {
            this.shadowCoordinator?.endExternalMaintenance?.();
        } catch { /* best-effort fence release */ }
        this.#legacyMigrationSettled = false;
        this.#legacyMigrationNeedsRun = true;
        this.#legacyMigrationChecked = false;
        this.#legacyMigrationPrepared = null;
        const migratedSessions = this.#legacyMigrationProgress.migratedSessions;
        this.#legacyMigrationProgress = normalizeLegacyMigrationStatus({ phase: 'idle' });
        this.#setLegacyMigrationStatus({
            phase: 'idle',
            totalFolders: 0,
            completedFolders: 0,
            currentFolderTitle: null,
            migratedSessions,
            error: null
        });
    }

    #startPreparedLegacyMigration() {
        if (this.#legacyMigrationTask) return this.#legacyMigrationTask;
        const preparedLaunch = this.#legacyMigrationPrepared;
        if (!preparedLaunch || preparedLaunch.prepareError) return Promise.resolve();
        this.#legacyMigrationPrepared = null;
        this.#lastLegacyMigrator = preparedLaunch.migrator ?? null;
        const task = (async () => {
            try {
                let result;
                if (preparedLaunch.migrator) {
                    result = await preparedLaunch.migrator.execute();
                } else {
                    const legacyModule = await this.#loadLegacyMigrationModuleOnce();
                    if (!legacyModule || typeof legacyModule.runLegacyMigration !== 'function') {
                        throw new Error('Legacy migration module is unavailable');
                    }
                    result = await legacyModule.runLegacyMigration({
                        repository: this.repository,
                        sessionService: this.sessionService,
                        chrome: this.chrome,
                        importer: this.importer,
                        mru: this.mru,
                        logger: this.logger,
                        onProgress: status => this.#handleLegacyMigrationProgress(status),
                        operationDelayMs: this.#legacyMigrationTestDelayMs
                    });
                }
                if (result?.paused) {
                    const migratedSessions = Number.isSafeInteger(result.migratedSessions)
                        ? result.migratedSessions
                        : this.#legacyMigrationProgress.migratedSessions;
                    await this.#releaseShadowMigrationFence();
                    this.#legacyMigrationSettled = false;
                    this.#legacyMigrationNeedsRun = true;
                    this.#legacyMigrationChecked = false;
                    this.#legacyMigrationPrepared = null;
                    this.#legacyMigrationProgress = normalizeLegacyMigrationStatus({ phase: 'idle', migratedSessions });
                    this.#setLegacyMigrationStatus({
                        phase: 'idle',
                        totalFolders: 0,
                        completedFolders: 0,
                        currentFolderTitle: null,
                        migratedSessions,
                        error: null
                    });
                    return;
                }
                if (this.#legacyMigrationProgress.phase === 'error') {
                    // Unresolved folders/warnings: keep the fence and retry path active; never silently mark done.
                    this.#legacyMigrationSettled = false;
                    this.#legacyMigrationNeedsRun = true;
                    this.#legacyMigrationChecked = true;
                    return;
                }
                await this.#settleLegacyMruVisits({ dropUnmapped: true });
                this.#legacyMigrationSettled = true;
                this.#legacyMigrationNeedsRun = false;
                this.#legacyMigrationChecked = true;
                const progress = this.#legacyMigrationProgress;
                const migratedSessions = Number.isSafeInteger(result?.migratedSessions)
                    ? result.migratedSessions
                    : progress.migratedSessions;
                if (progress.phase !== 'done') {
                    // Custom/injected legacy modules may not publish progress; publish a bounded completion status here.
                    this.#legacyMigrationProgress = normalizeLegacyMigrationStatus({
                        phase: 'done',
                        totalFolders: progress.totalFolders,
                        completedFolders: progress.completedFolders,
                        currentFolderTitle: null,
                        migratedSessions,
                        error: null
                    });
                }
                await this.#releaseShadowMigrationFence();
                this.#setLegacyMigrationStatus({
                    phase: 'done',
                    totalFolders: this.#legacyMigrationProgress.totalFolders,
                    completedFolders: Math.max(this.#legacyMigrationProgress.completedFolders, this.#legacyMigrationProgress.totalFolders),
                    currentFolderTitle: null,
                    migratedSessions,
                    error: null
                });
                await this.#runDeferredStartupRestoreIfNeeded();
            } catch (error) {
                const progress = this.#legacyMigrationProgress;
                if (!this.#shadowEnabled()) {
                    // Disabling shadow while a task is active pauses the migration; if an error occurs before the task
                    // reaches its own pause check, still release the fence and return to clean idle state so re-enabling
                    // or retrying is not administratively blocked until a second disable/worker restart.
                    this.logger.warn('[InfiniTabs] Stopped legacy migration after error while shadow is disabled; pending state preserved for retry:', error);
                    await this.#releaseShadowMigrationFence();
                    const migratedSessions = progress.migratedSessions;
                    this.#legacyMigrationSettled = false;
                    this.#legacyMigrationNeedsRun = true;
                    this.#legacyMigrationChecked = false;
                    this.#legacyMigrationPrepared = null;
                    this.#legacyMigrationProgress = normalizeLegacyMigrationStatus({ phase: 'idle', migratedSessions });
                    this.#setLegacyMigrationStatus({
                        phase: 'idle',
                        totalFolders: 0,
                        completedFolders: 0,
                        currentFolderTitle: null,
                        migratedSessions,
                        error: null
                    });
                    return;
                }
                this.logger.warn('[InfiniTabs] Legacy migration deferred:', error);
                this.#legacyMigrationSettled = false;
                this.#legacyMigrationNeedsRun = true;
                this.#legacyMigrationChecked = true;
                this.#legacyMigrationPrepared = null;
                this.#setLegacyMigrationStatus({
                    phase: 'error',
                    totalFolders: progress.totalFolders,
                    completedFolders: progress.completedFolders,
                    currentFolderTitle: null,
                    migratedSessions: progress.migratedSessions,
                    error: error?.message ?? String(error)
                });
                // Keep the shadow migration fence active while migration is incomplete; retry or disabling shadow releases it.
            } finally {
                this.#legacyMigrationTask = null;
            }
        })();
        this.#legacyMigrationTask = task;
        return task;
    }

    async #handleRetryLegacyMigration() {
        if (!this.#shadowEnabled()) {
            return {
                ok: false,
                code: 'SHADOW_DISABLED',
                error: 'Smart Bookmark Shadow is disabled; legacy bookmark import is paused.',
                status: this.getLegacyMigrationStatus()
            };
        }
        if (this.#legacyMigrationTask) {
            return { ok: true, status: this.getLegacyMigrationStatus() };
        }
        let needsRun = false;
        try {
            needsRun = await this.#prepareLegacyMigrationForRetry();
        } catch (error) {
            this.logger.warn('[InfiniTabs] Legacy migration retry preparation failed', error);
            this.#legacyMigrationSettled = false;
            this.#legacyMigrationNeedsRun = true;
            this.#legacyMigrationChecked = true;
            this.#legacyMigrationPrepared = null;
            const status = this.#setLegacyMigrationStatus({
                ...this.#legacyMigrationProgress,
                phase: 'error',
                error: error?.message ?? String(error)
            });
            return { ok: false, code: 'ERROR', error: error?.message ?? String(error), status };
        }
        if (!needsRun) {
            await this.#releaseShadowMigrationFence();
            this.#legacyMigrationSettled = true;
            this.#legacyMigrationNeedsRun = false;
            this.#legacyMigrationChecked = true;
            await this.#settleLegacyMruVisits({ dropUnmapped: true });
            this.#legacyMigrationProgress = normalizeLegacyMigrationStatus({ phase: 'idle' });
            this.#setLegacyMigrationStatus({ phase: 'idle' });
            await this.#runDeferredStartupRestoreIfNeeded();
            return { ok: true, status: this.getLegacyMigrationStatus() };
        }
        await this.#beginShadowMigrationFence();
        this.#resetLegacyMigrationProgress({ phase: 'checking', totalFolders: 0, completedFolders: 0, currentFolderTitle: null, migratedSessions: 0, error: null });
        this.#startPreparedLegacyMigration();
        return { ok: true, status: this.getLegacyMigrationStatus() };
    }

    /** Single shared lifecycle promise: callers await ready() or init() before touching services. */
    ready(options = {}) {
        return this.init(options);
    }

    /**
     * Initializes the core once (including any legacy journal migration during store open) before serving operations. A failed
     * startup workspace restoration is retryable without tearing down already initialized services.
     */
    init(options = {}) {
        if (this.#initialized) return Promise.resolve(this);
        if (this.#initializing) return this.#initializing;
        this.#initOptions = { ...this.#initOptions, ...options };
        // Each worker core initialization gets a fresh in-memory epoch; sessions start sequences at zero for it.
        this.#workerEpoch = createWorkerEpoch();
        const attempt = (async () => {
            if (this.repository && typeof this.repository.setWorkerEpoch === 'function') {
                this.repository.setWorkerEpoch(this.#workerEpoch);
            }
            if (!this.#coreServicesReady()) await this.#initializeCore(this.#initOptions);
            if (this.#startupRestorePending) {
                await this.#restoreStartupWorkspace();
                this.#startupRestorePending = false;
            }
            await this.#ensureMruStarted();
            const browserSession = this.chrome.storage?.session;
            if (browserSession && typeof browserSession.set === 'function') {
                try {
                    await browserSession.set({ 'infinitabs.workspaceReady': true });
                } catch (error) {
                    this.logger.warn('InfiniTabs: Failed to persist browser workspace marker', error);
                }
            }
            // Launch background legacy bookmark import only after core services, live sync, MRU and window
            // bindings are ready; init() never awaits it so the sidebar and live actions stay responsive.
            this.#launchPendingLegacyMigration();
            this.#initialized = true;
            return this;
        })();
        this.#initializing = attempt;
        attempt.then(
            () => { this.#initializing = null; },
            () => { this.#initializing = null; }
        );
        return attempt;
    }

    #coreServicesReady() {
        return Boolean(
            this.store && this.repository && this.gateway &&
            this.sessionService && this.eventBridge && this.liveSync && this.shadowCoordinator && this.mru
        );
    }

    /**
     * Reads startup preferences and test-only pacing keys. When the test-only startup gate key is present, waits for
     * the verifier to inject legacy storage before any configuration is observed; production profiles never set it.
     */
    async #readStartupStorageWhileTestGateHeld(storage) {
        const keys = [...STORAGE_PREFERENCE_KEYS, LEGACY_MIGRATION_TEST_DELAY_KEY, STARTUP_GATE_TEST_KEY];
        const deadline = Date.now() + MAX_STARTUP_GATE_WAIT_MS;
        for (;;) {
            let stored = {};
            try {
                stored = (await storage?.get?.(keys)) ?? {};
            } catch (error) {
                this.logger.warn('InfiniTabs: Failed to read startup storage', error);
                return {};
            }
            if (!stored?.[STARTUP_GATE_TEST_KEY]) return stored;
            if (Date.now() >= deadline) {
                this.logger.warn?.('InfiniTabs: Test startup gate was not released in time; continuing startup');
                return stored;
            }
            await new Promise(resolve => setTimeout(resolve, 15));
        }
    }

    async #initializeCore(options = {}) {
        try {
            const storage = this.chrome.storage?.local;
            const stored = await this.#readStartupStorageWhileTestGateHeld(storage);
            this.#applyPreferences(stored);
            const requestedLegacyDelay = Number(stored?.[LEGACY_MIGRATION_TEST_DELAY_KEY]);
            this.#legacyMigrationTestDelayMs = Number.isFinite(requestedLegacyDelay) && requestedLegacyDelay > 0
                ? Math.min(MAX_LEGACY_MIGRATION_TEST_DELAY_MS, Math.floor(requestedLegacyDelay))
                : 0;
            this.#legacyMigrationModule = null;
            this.#legacyMigrationModuleLoaded = false;
            this.#legacyMigrationChecked = false;
            this.#legacyMigrationNeedsRun = false;
            this.#legacyMigrationSettled = false;
            this.#legacyMigrationPrepared = null;
            this.#legacyMigrationTask = null;
            this.#lastLegacyMigrator = null;
            this.#shadowMigrationFence = false;
            this.#legacyMigrationProgress = createIdleLegacyMigrationStatus();
            this.#legacyMigrationStatus = createIdleLegacyMigrationStatus();
            if (this.chrome.sidePanel && typeof this.chrome.sidePanel.setPanelBehavior === 'function') {
                try {
                    this.chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(error => {
                        this.logger.warn?.('setPanelBehavior failed', error);
                    });
                } catch (error) {
                    this.logger.warn?.('setPanelBehavior failed', error);
                }
            }
            const shadowSettings = mergeBookmarkShadowSettings(stored.bookmarkShadow ?? {});

            if (!this.store) {
                const storeOptions = this.indexedDBFactory
                    ? { databaseName: DATABASE_NAME, idbFactory: this.indexedDBFactory }
                    : { databaseName: DATABASE_NAME };
                this.store = new LogicalStore(storeOptions);
            }
            if (!this.repository) {
                this.repository = new LogicalRepository({ store: this.store, clock: this.clock });
            }
            if (this.#workerEpoch && typeof this.repository.setWorkerEpoch === 'function') {
                this.repository.setWorkerEpoch(this.#workerEpoch);
            }
            await this.repository.init();

            if (!this.gateway) this.gateway = new BookmarkGateway({ chrome: this.chrome });
            if (!this.importer) this.importer = new BookmarkImporter({ gateway: this.gateway, domain: this.repository });
            if (!this.sessionService) {
                this.sessionService = new SessionService({
                    chrome: this.chrome,
                    repository: this.repository,
                    storage: this.chrome.storage?.local,
                    clock: this.clock
                });
            }
            if (!this.eventBridge) {
                this.eventBridge = new SessionEventBridge({
                    repository: this.repository,
                    // Always pass a closure: SessionService.init() reassigns windowToSession.
                    getWindowToSession: () => this.sessionService.windowToSession,
                    sendMessage: message => {
                        try {
                            const result = this.chrome.runtime?.sendMessage?.(message);
                            return result && typeof result.catch === 'function' ? result.catch(() => {}) : Promise.resolve();
                        } catch {
                            return Promise.resolve();
                        }
                    },
                    maxPageSize: 200,
                    chrome: this.chrome
                });
            }

            // LiveTabSync receives a forwarder whose provider is replaced once the MRU adapter is
            // built, avoiding a private-field reassignment or construction order dependency.
            const mruProvider = { current: this.mru ?? null };
            const mruHookForwarder = {
                observeLogicalVisit: (logicalId, windowId) => mruProvider.current?.observeLogicalVisit?.(logicalId, windowId)
            };
            if (!this.liveSync) {
                this.liveSync = new LiveTabSync({
                    chrome: this.chrome,
                    repository: this.repository,
                    getWindowSession: windowId => this.#getLiveWindowSession(windowId),
                    sessionService: this.sessionService,
                    mru: mruHookForwarder
                });
            }
            if (typeof this.sessionService.setLiveSync === 'function') this.sessionService.setLiveSync(this.liveSync);
            if (typeof this.sessionService.setEventBridge === 'function') this.sessionService.setEventBridge(this.eventBridge);

            if (!this.mru) {
                const wiringModule = await this.#loadIntegrationModule('MRU wiring module', this.importMruWiring);
                const dependencies = {
                    chrome: this.chrome,
                    repository: this.repository,
                    liveSync: this.liveSync,
                    sessionService: this.sessionService,
                    windowToSessionRef: () => this.sessionService.windowToSession,
                    getWindowSessionId: windowId => this.sessionService.getWindowSession(windowId),
                    // Legacy bookmark-keyed MRU visits may become resolvable only after background migration writes shadowLinks.
                    deferUnmappedLegacyVisits: true,
                    logger: this.logger
                };
                let built = null;
                if (wiringModule === null) {
                    // The default loader already logged why the optional module is unavailable.
                } else if (wiringModule && typeof wiringModule.createMruChromeAdapter === 'function') {
                    try {
                        built = this.createMruAdapter(wiringModule, dependencies);
                    } catch (error) {
                        this.logger.warn('[InfiniTabs] Failed to construct MRU adapter; using null-safe shim', error);
                    }
                    if (!built) {
                        this.logger.warn('[InfiniTabs] MRU wiring factory did not return an adapter; using null-safe shim');
                    }
                } else {
                    this.logger.warn('[InfiniTabs] MRU wiring module does not export createMruChromeAdapter; using null-safe shim');
                }
                this.mru = built ?? createFallbackMruAdapter(this.chrome, this.logger);
            }
            mruProvider.current = this.mru;
            this.mruIsFallback = this.mru.fallback === true;

            if (!this.shadowCoordinator) {
                this.shadowCoordinator = new BookmarkShadowCoordinator({
                    gateway: this.gateway,
                    domain: this.repository,
                    shadowStore: this.repository.store,
                    settings: shadowSettings,
                    timers: this.timers,
                    clock: this.clock
                });
            }
            if (typeof this.sessionService.setBookmarkShadow === 'function') {
                this.sessionService.setBookmarkShadow(this.shadowCoordinator);
            }

            await this.sessionService.init();

            // Startup ordering: bounded local legacy-migration preparation runs first (zero bookmark calls); when
            // legacy bookmark work exists, bookmark shadow is fenced and current windows are bound to independent
            // fresh sessions immediately, while bookmark scanning/import runs asynchronously after init() resolves.
            // Fresh/completed profiles keep their zero-bookmark fast path and shadow initializes immediately.
            let legacyMigrationPending = false;
            if (this.#shadowEnabled()) {
                legacyMigrationPending = await this.#prepareLegacyMigrationForEnabledShadow();
            } else {
                // Disabled shadow boot makes zero bookmark API calls and performs no legacy checkpoint mutation.
                this.#settleLegacyMruVisitsWhenDisabled();
            }
            this.#shadowInitialized = false;
            if (legacyMigrationPending) {
                await this.#beginShadowMigrationFence();
                if (this.#legacyMigrationPrepared?.prepareError) {
                    // Preparation itself failed: keep error status and retry path; core remains usable.
                } else {
                    this.#resetLegacyMigrationProgress({
                        phase: 'checking',
                        totalFolders: 0,
                        completedFolders: 0,
                        currentFolderTitle: null,
                        migratedSessions: 0,
                        error: null
                    });
                }
            } else if (this.#shadowEnabled()) {
                await this.#ensureShadowInitialized();
                void this.#settleLegacyMruVisits({ dropUnmapped: true });
            }

            // Start bridge then live sync synchronously back-to-back to minimize the MV3 event gap.
            this.eventBridge.start();
            if (typeof this.liveSync.start === 'function') this.liveSync.start();

            // Schedule coalesced shadow exports whenever a committed action actually wrote bookmark outbox rows; disabled coordinators no-op without bookmark calls.
            if (!this.#repositoryEventListener && typeof this.repository.onDomainEvent === 'function') {
                this.#repositoryEventListener = this.repository.onDomainEvent(event => {
                    if (event?.outboxChanged === true) this.shadowCoordinator?.scheduleFlush?.();
                });
            }

            this.logicalSearch = new LogicalSearch({ repository: this.repository });
            this.#installStorageChangeListener();

            let browserSession = null;
            const webSessionStorage = this.chrome.storage?.session;
            if (webSessionStorage && typeof webSessionStorage.get === 'function') {
                try { browserSession = await webSessionStorage.get('infinitabs.workspaceReady'); } catch { browserSession = null; }
            }
            const isStartup = !options.isInstallation && (webSessionStorage ? !browserSession?.['infinitabs.workspaceReady'] : options.isStartup === true);
            this.#startupRestorePending = this.#shouldRestoreWorkspaceOnStartup({ ...options, isStartup }, stored);
            this.#startupRestoreDeferred = false;
            this.#startupRestoreDeferredSnapshot = null;
            if (this.#startupRestorePending) {
                // Legacy profiles store bookmark-folder IDs in lastKnownWorkspace. Restoring that raw snapshot before
                // background translation would fail SESSION_NOT_FOUND and brick init() forever. Classify the snapshot
                // with bounded repository reads: valid UUID sessions keep the existing immediate restore path, while
                // unresolved legacy references defer restoration until background migration translates storage. Open
                // windows are bound to independent fresh sessions in the interim so the sidebar stays usable.
                const decision = await this.#decideStartupWorkspaceRestore(stored?.lastKnownWorkspace, { legacyMigrationPending });
                if (decision === 'defer') {
                    this.#startupRestorePending = false;
                    this.#startupRestoreDeferred = true;
                    // Preserve the raw snapshot classified here independently of mutable lastKnownWorkspace so later
                    // workspace tracking cannot replace the startup workspace that must be translated and restored.
                    this.#startupRestoreDeferredSnapshot = stored?.lastKnownWorkspace ? clone(stored.lastKnownWorkspace) : null;
                    this.logger.warn('InfiniTabs: Startup workspace restore deferred until legacy bookmark translation completes; current windows stay usable with fresh sessions');
                } else if (decision === 'skip') {
                    this.#startupRestorePending = false;
                    this.logger.warn('InfiniTabs: Startup workspace snapshot references unavailable sessions and was not restored; current windows stay usable with fresh sessions');
                }
            }
            if (!this.#startupRestorePending) {
                await this.#bindAndReconcileWindows();
            }
        } catch (error) {
            await this.#cleanupFailedCore();
            throw error;
        }
    }

    /** Starts the prepared background migration without blocking init(); called once core/window binding is live. */
    #launchPendingLegacyMigration() {
        if (!this.#legacyMigrationNeedsRun || this.#legacyMigrationSettled || this.#legacyMigrationTask) return;
        if (!this.#legacyMigrationPrepared || this.#legacyMigrationPrepared.prepareError) return;
        this.#startPreparedLegacyMigration();
    }

    async #cleanupFailedCore() {
        if (this.#cleaningCore) return;
        this.#cleaningCore = true;
        try {
            if (typeof this.#repositoryEventListener === 'function') {
                try { this.#repositoryEventListener(); } catch { /* ignore */ }
                this.#repositoryEventListener = null;
            }
            if (!this.#injectedServices.has('liveSync')) {
                try { this.liveSync?.stop?.(); } catch { /* ignore */ }
            }
            if (!this.#injectedServices.has('eventBridge')) {
                try { this.eventBridge?.stop?.(); } catch { /* ignore */ }
            }
            if (!this.#injectedServices.has('bookmarkShadow')) {
                try { await this.shadowCoordinator?.dispose?.(); } catch { /* ignore */ }
            }
            if (!this.#injectedServices.has('store')) {
                try { this.store?.close?.(); } catch { /* ignore */ }
            }
        } finally {
            this.#cleaningCore = false;
        }
        const clearIfInternal = (key, value) => (!this.#injectedServices.has(key) ? null : value);
        this.store = clearIfInternal('store', this.store);
        this.repository = clearIfInternal('repository', this.repository);
        this.gateway = clearIfInternal('gateway', this.gateway);
        this.sessionService = clearIfInternal('sessionService', this.sessionService);
        this.eventBridge = clearIfInternal('eventBridge', this.eventBridge);
        this.liveSync = clearIfInternal('liveSync', this.liveSync);
        this.importer = clearIfInternal('importer', this.importer);
        this.shadowCoordinator = clearIfInternal('bookmarkShadow', this.shadowCoordinator);
        this.mru = clearIfInternal('mru', this.mru);
        this.logicalSearch = null;
        this.#mruStarted = false;
        this.#startupRestorePending = false;
        this.#startupRestoreDeferred = false;
        this.#startupRestoreDeferredSnapshot = null;
        this.#lastLegacyMigrator = null;
        this.#shadowInitialized = false;
        this.#legacyMigrationModule = null;
        this.#legacyMigrationModuleLoaded = false;
        this.#legacyMigrationChecked = false;
        this.#legacyMigrationNeedsRun = false;
        this.#legacyMigrationSettled = false;
        this.#legacyMigrationPrepared = null;
        this.#legacyMigrationTask = null;
        this.#legacyMigrationProgress = createIdleLegacyMigrationStatus();
        this.#legacyMigrationStatus = createIdleLegacyMigrationStatus();
        this.#shadowMigrationFence = false;
    }

    /** Invokes an injected/default module loader and logs rejections instead of swallowing them. */
    async #loadIntegrationModule(label, loader) {
        try {
            return await loader(this.logger);
        } catch (error) {
            this.logger.warn?.(`[InfiniTabs] Failed to load ${label}; using fallback`, error);
            return null;
        }
    }

    #shadowEnabled() {
        if (!this.shadowCoordinator) return false;
        if (typeof this.shadowCoordinator.getSettings === 'function') {
            return Boolean(this.shadowCoordinator.getSettings().enabled);
        }
        return true;
    }

    /**
     * Runs BookmarkShadowCoordinator.init() lazily at most once. The coordinator's init always
     * subscribes bookmark event listeners even when enabled is false, so boot skips it while
     * disabled; enabling transitions initialize before calling setEnabled(true).
     */
    async #ensureShadowInitialized() {
        if (this.#shadowInitialized) return;
        if (this.#shadowMigrationFence) return;
        if (this.shadowCoordinator && typeof this.shadowCoordinator.init === 'function') {
            await this.shadowCoordinator.init();
        }
        this.#shadowInitialized = true;
    }

    async #ensureMruStarted() {
        if (this.#mruStarted) return;
        try {
            await this.mru?.start?.();
        } catch (error) {
            this.logger.warn('InfiniTabs: MRU listener startup failed', error);
        }
        this.#mruStarted = true;
    }

    #applyPreferences(stored) {
        if (!stored || typeof stored !== 'object') return;
        if (stored.reloadOnRestart !== undefined) this.preferences.reloadOnRestart = Boolean(stored.reloadOnRestart);
        if (stored.nameSessionsWithWords !== undefined) this.preferences.nameSessionsWithWords = Boolean(stored.nameSessionsWithWords);
        if (stored.selectLastActiveTab !== undefined) this.preferences.selectLastActiveTab = Boolean(stored.selectLastActiveTab);
        if (stored.maxTabHistory !== undefined) {
            const parsed = Number.parseInt(stored.maxTabHistory, 10);
            if (Number.isFinite(parsed) && parsed > 0) this.preferences.maxTabHistory = parsed;
        }
    }

    #installStorageChangeListener() {
        const event = this.chrome.storage?.onChanged;
        if (!event || typeof event.addListener !== 'function') return;
        this.#storageChangeHandler = (changes, areaName) => {
            if (areaName !== 'local' || !changes) return;
            if (changes.reloadOnRestart) this.preferences.reloadOnRestart = Boolean(changes.reloadOnRestart.newValue);
            if (changes.nameSessionsWithWords) this.preferences.nameSessionsWithWords = Boolean(changes.nameSessionsWithWords.newValue);
            if (changes.selectLastActiveTab) this.preferences.selectLastActiveTab = Boolean(changes.selectLastActiveTab.newValue);
            if (changes.maxTabHistory) {
                const parsed = Number.parseInt(changes.maxTabHistory.newValue, 10);
                if (Number.isFinite(parsed) && parsed > 0) this.preferences.maxTabHistory = parsed;
                for (const history of this.tabHistory.values()) {
                    if (history.length > this.preferences.maxTabHistory) history.splice(0, history.length - this.preferences.maxTabHistory);
                }
            }
        };
        event.addListener(this.#storageChangeHandler);
    }

    #shouldRestoreWorkspaceOnStartup(options, stored) {
        if (options?.isInstallation) return false;
        if (options?.isStartup !== true) return false;
        if (!this.preferences.reloadOnRestart) return false;
        const lastKnown = stored?.lastKnownWorkspace;
        if (!lastKnown || !Array.isArray(lastKnown.sessions) || lastKnown.sessions.length === 0) return false;
        return true;
    }

    /**
     * Classifies a reloadOnRestart snapshot using bounded getSession checks per referenced window (never N logical nodes).
     * 'immediate' preserves normal UUID reloadOnRestart behavior; 'defer' holds a snapshot containing unresolved legacy
     * references until migration rewrites it; 'skip' drops a permanently unresolved snapshot after migration settled so
     * startup never rejects on raw or missing session references.
     */
    async #decideStartupWorkspaceRestore(snapshot, { legacyMigrationPending = false } = {}) {
        if (!snapshot || !Array.isArray(snapshot.sessions) || snapshot.sessions.length === 0) return 'immediate';
        let unresolved = false;
        for (const entry of snapshot.sessions) {
            const rawSessionId = entry?.sessionId;
            if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
                unresolved = true;
                continue;
            }
            let session = null;
            try {
                session = await this.repository.getSession(rawSessionId);
            } catch (error) {
                if (!(error instanceof TypeError)) throw error;
                session = null;
            }
            if (!session) {
                unresolved = true;
                break;
            }
        }
        if (!unresolved) return 'immediate';
        if (legacyMigrationPending || !this.#shadowEnabled()) return 'defer';
        return 'skip';
    }

    /** Runs a deferred startup workspace restore once migration has translated the captured snapshot into UUID sessions. */
    async #runDeferredStartupRestoreIfNeeded() {
        if (!this.#startupRestoreDeferred) return;
        this.#startupRestoreDeferred = false;
        const deferredSnapshot = this.#startupRestoreDeferredSnapshot;
        this.#startupRestoreDeferredSnapshot = null;
        try {
            let lastKnown = null;
            if (deferredSnapshot && this.#lastLegacyMigrator
                && typeof this.#lastLegacyMigrator.translateWorkspaceSnapshot === 'function') {
                // Translate the snapshot classified at startup rather than re-reading storage that live workspace
                // tracking may have overwritten with fresh interim sessions while migration was paused or retrying.
                lastKnown = await this.#lastLegacyMigrator.translateWorkspaceSnapshot(deferredSnapshot);
            } else {
                // Compatibility fallback for custom legacy-migration modules without a LegacyMigrator instance.
                const storage = this.chrome.storage?.local;
                const stored = (await storage?.get?.('lastKnownWorkspace')) ?? {};
                lastKnown = stored.lastKnownWorkspace ?? null;
            }
            if (!lastKnown || !Array.isArray(lastKnown.sessions) || lastKnown.sessions.length === 0) return;
            for (const entry of lastKnown.sessions) {
                const sessionId = entry?.sessionId;
                if (typeof sessionId !== 'string' || sessionId.length === 0 || !(await this.repository.getSession(sessionId).catch(() => null))) {
                    this.logger.warn('InfiniTabs: Deferred startup workspace restore skipped because the translated snapshot still references an unavailable session');
                    return;
                }
            }
            await this.sessionService.restoreWorkspace(lastKnown);
        } catch (error) {
            // Never turn a translated restore failure into a startup/migration rejection; current fresh windows stay usable.
            this.logger.warn('InfiniTabs: Deferred startup workspace restore failed; current windows remain usable', error);
        }
    }

    async #restoreStartupWorkspace() {
        const storage = this.chrome.storage?.local;
        let lastKnown = null;
        try {
            const stored = (await storage?.get?.('lastKnownWorkspace')) ?? {};
            lastKnown = stored.lastKnownWorkspace ?? null;
        } catch (error) {
            this.logger.warn('InfiniTabs: Failed to read lastKnownWorkspace for startup restore', error);
            return;
        }
        if (!lastKnown || !Array.isArray(lastKnown.sessions) || lastKnown.sessions.length === 0) return;
        try {
            await this.sessionService.restoreWorkspace(lastKnown);
        } catch (error) {
            // Keep startupRestorePending true so the next wake/message retries restoration.
            this.#startupRestorePending = true;
            throw error;
        }
    }

    async #bindAndReconcileWindows() {
        const windowsApi = this.chrome.windows;
        if (!windowsApi || typeof windowsApi.getAll !== 'function') return;
        let windows = [];
        try {
            windows = (await windowsApi.getAll()) ?? [];
        } catch (error) {
            this.logger.warn('InfiniTabs: Failed to list windows during startup reconciliation', error);
            return;
        }
        if (!Array.isArray(windows)) return;
        const sorted = [...windows].sort((left, right) => Number(left?.id) - Number(right?.id));
        for (const win of sorted) {
            if (!win || win.id === undefined || win.id === null) continue;
            let internal = false;
            try { internal = Boolean(await this.mru.isInternalWindow?.(win)); } catch { internal = false; }
            if (internal) continue;
            const windowId = Number(win.id);
            if (!Number.isSafeInteger(windowId)) continue;
            const existingSessionId = this.sessionService.getWindowSession(windowId);
            if (existingSessionId) {
                const session = await this.repository.getSession(existingSessionId).catch(() => null);
                if (session) {
                    try {
                        await this.liveSync.syncWindowToSession(windowId, existingSessionId, {
                            excludeNativeTabIds: [...(this.sessionService.protectedBridgeTabIds ?? [])]
                        });
                    } catch (error) {
                        this.logger.warn(`[InfiniTabs] Failed to sync live tabs for window ${windowId}`, error);
                    }
                    continue;
                }
                // A legacy bookmark-folder id or stale UUID is not a usable binding: bind this open window to its own
                // fresh session immediately. Background legacy migration may later import the referenced folder as a
                // separate saved session without hijacking this window's fresh binding.
                this.logger.warn(`InfiniTabs: Stored binding for window ${windowId} references missing session ${existingSessionId}; binding a fresh session`);
            }
            try {
                await this.sessionService.createSession({ name: this.generateSessionName(), windowId });
            } catch (error) {
                this.logger.warn(`[InfiniTabs] Failed to bind fresh session for window ${windowId}`, error);
            }
        }
    }

    #getLiveWindowSession(windowId) {
        const numeric = Number(windowId);
        const pending = Number.isSafeInteger(numeric) ? this.#pendingSessionTargets.get(numeric) : undefined;
        if (pending) return pending;
        return this.sessionService.getWindowSession(windowId);
    }

    generateSessionName() {
        if (!this.preferences.nameSessionsWithWords) return this.clock().toString();
        if (!Array.isArray(WORD_LIST) || WORD_LIST.length === 0) return this.clock().toString();
        const words = [];
        for (let index = 0; index < 6; index += 1) {
            const word = WORD_LIST[Math.floor(Math.random() * WORD_LIST.length)];
            words.push(word.charAt(0).toUpperCase() + word.slice(1));
        }
        return words.join(' ');
    }

    // --- Event listener registration glue (called synchronously by background.js at module top) ---

    /**
     * Registers all MV3 event listeners on this runtime's chrome object. background.js calls this
     * synchronously during module evaluation so the event that woke a suspended worker is not
     * missed. The Node regression harness calls the same method on an injected-store runtime.
     */
    attachChromeListeners(chromeApi = this.chrome) {
        if (this.#listenersAttached) return this;
        this.#listenersAttached = true;
        const report = (promise, label) => {
            if (promise && typeof promise.catch === 'function') {
                promise.catch(error => this.logger.error?.(`[InfiniTabs] ${label} failed`, error));
            }
            return promise;
        };
        // MV3 wake invariant: chrome.runtime.onMessage is registered synchronously during module
        // evaluation. The callback performs async work, responds once via sendResponse, and returns
        // true so Chrome keeps the message channel open until ready()/init() resolves.
        chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
            (async () => {
                try {
                    const result = await this.handleMessage(message, sender);
                    sendResponse(result);
                } catch (error) {
                    this.logger.error?.('[InfiniTabs] Message handler error', error);
                    sendResponse({ error: error?.message ?? String(error) });
                }
            })();
            return true;
        });
        chromeApi.runtime.onInstalled?.addListener(details => report(this.handleInstalled(details), 'onInstalled'));
        chromeApi.runtime.onStartup?.addListener(() => report(this.handleStartup(), 'onStartup'));
        chromeApi.windows?.onCreated?.addListener(window => report(this.handleWindowCreated(window), 'windows.onCreated'));
        chromeApi.windows?.onRemoved?.addListener(windowId => report(this.handleWindowRemoved(windowId), 'windows.onRemoved'));
        chromeApi.windows?.onBoundsChanged?.addListener(window => this.handleBoundsChanged(window));
        chromeApi.tabs?.onCreated?.addListener(tab => report(this.handleTabCreated(tab), 'tabs.onCreated'));
        chromeApi.tabs?.onRemoved?.addListener((tabId, removeInfo) => this.handleTabRemoved(tabId, removeInfo));
        chromeApi.tabs?.onActivated?.addListener(activeInfo => report(this.handleTabActivated(activeInfo), 'tabs.onActivated'));
        return this;
    }

    // --- Event listener handlers called by background.js registration glue ---

    async handleInstalled(details = {}) {
        this.logger.log?.('InfiniTabs: Installation event', details?.reason);
        await this.init({ isInstallation: true, isStartup: false });
    }

    async handleStartup() {
        await this.init({ isStartup: true });
    }

    async handleWindowCreated(window) {
        if (!window || window.id === undefined || window.id === null) return;
        if (!this.#initialized) await this.init();
        let internal = false;
        try { internal = Boolean(await this.mru.isInternalWindow?.(window)); } catch { internal = false; }
        if (internal) return;
        // Replacement windows created by SessionService.restoreWorkspace are bound by the
        // restore operation itself. Wait until restore settles, then bind only still-unbound
        // windows so unrelated user windows opened during restoration are not lost.
        if (this.sessionService?.restoringWorkspace) {
            await this.#waitForRestoreSettled();
            if (this.sessionService?.restoringWorkspace) return;
        }
        const windowId = Number(window.id);
        if (!Number.isSafeInteger(windowId)) return;
        if (this.sessionService.getWindowSession(windowId)) return;
        const exists = this.chrome.windows?.get
            ? await this.chrome.windows.get(windowId).catch(() => null)
            : window;
        if (!exists) return;
        try {
            await this.sessionService.createSession({ name: this.generateSessionName(), windowId });
        } catch (error) {
            this.logger.warn(`[InfiniTabs] Failed to bind session for new window ${windowId}`, error);
        }
    }

    async #waitForRestoreSettled() {
        const deadline = Date.now() + 5000;
        while (this.sessionService?.restoringWorkspace && Date.now() < deadline) {
            await new Promise(resolve => this.timers.setTimeout(resolve, 10));
        }
    }

    async handleWindowRemoved(windowId) {
        if (!this.#initialized) await this.init();
        let removedInternal = false;
        try {
            // MRU windowRemoved removes internalWindows/popupWindowId/popupContext state and
            // reports whether the removed window was an internal switcher popup. Call it first:
            // checking isInternalWindowId before windowRemoved would return early and leak state.
            removedInternal = Boolean(this.mru.windowRemoved?.(windowId));
        } catch (error) {
            this.logger.warn('[InfiniTabs] MRU window removal cleanup failed', error);
        }
        this.tabHistory.delete(Number(windowId));
        if (removedInternal) return;
        await this.sessionService.handleNativeWindowClosed(windowId);
        const remainingBindings = Object.values(this.sessionService.windowToSession ?? {});
        if (remainingBindings.length === 0) {
            if (!this.preferences.reloadOnRestart) {
                // Clean shutdown clears crash recovery state unless automatic reload is enabled. Route the clear through
                // SessionService's serialized state queue so it cannot interleave with or be overwritten by migration.
                try {
                    if (typeof this.sessionService.mutatePersistedState === 'function') {
                        await this.sessionService.mutatePersistedState(draft => {
                            draft.lastKnownWorkspace = null;
                            return { changedKeys: ['lastKnownWorkspace'] };
                        });
                    } else {
                        this.sessionService.lastKnownWorkspace = null;
                        await this.chrome.storage?.local?.set?.({ lastKnownWorkspace: null });
                    }
                } catch { /* Clearing recovery state is best effort during teardown. */ }
            }
            return;
        }
        if (!this.preferences.reloadOnRestart) {
            try {
                await this.sessionService.trackCurrentWorkspace();
            } catch (error) {
                this.logger.warn('[InfiniTabs] Failed to track workspace after window close', error);
            }
        }
    }

    handleBoundsChanged(window) {
        if (!window || this.mru?.isInternalWindowId?.(Number(window.id))) return;
        this.sessionService?.scheduleWorkspaceUpdate?.();
    }

    async handleTabActivated(activeInfo) {
        if (!activeInfo || activeInfo.windowId === undefined) return;
        if (!this.#initialized) await this.init();
        if (this.mru.isInternalWindowId?.(Number(activeInfo.windowId))) return;
        const windowId = Number(activeInfo.windowId);
        const tabId = activeInfo.tabId;
        if (!Number.isSafeInteger(windowId)) return;
        let history = this.tabHistory.get(windowId);
        if (!history) {
            history = [];
            this.tabHistory.set(windowId, history);
        }
        const existing = history.indexOf(tabId);
        if (existing !== -1) history.splice(existing, 1);
        history.push(tabId);
        if (history.length > this.preferences.maxTabHistory) {
            history.splice(0, history.length - this.preferences.maxTabHistory);
        }
    }

    async handleTabCreated(tab) {
        if (!tab || tab.id === undefined || tab.id === null) return;
        if (this.mru?.isInternalTab?.(tab)) return;
        if (!this.#initialized) await this.init();
        // Re-check after init: the MRU adapter is constructed during initialization.
        if (this.mru?.isInternalTab?.(tab)) return;
        // A user-created ordinary tab in a bridge-only window replaces the temporary workspace
        // bridge. This is background-specific lifecycle cleanup outside LiveTabSync ownership.
        if (this.sessionService?.switchingWindows?.has?.(Number(tab.windowId))) return;
        const windowId = Number(tab.windowId);
        if (!Number.isSafeInteger(windowId)) return;
        const tabs = await this.chrome.tabs?.query?.({ windowId }).catch(() => []);
        if (!Array.isArray(tabs)) return;
        if (!tabs.some(candidate => !this.mru.isInternalTab?.(candidate))) return;
        const bridgeIds = tabs.filter(candidate => this.mru.isWorkspaceBridgeTab?.(candidate)).map(candidate => candidate.id);
        if (bridgeIds.length === 0) return;
        // Never close the last native tab if the newly created tab disappeared meanwhile.
        if (tabs.some(candidate => candidate.id === tab.id)) {
            await this.chrome.tabs.remove(bridgeIds).catch(error => this.logger.warn('[InfiniTabs] Failed to remove workspace bridge', error));
        }
    }

    handleTabRemoved(tabId, removeInfo) {
        if (!removeInfo) return;
        const windowId = Number(removeInfo.windowId);
        const history = this.tabHistory.get(windowId);
        if (!history) return;
        const index = history.indexOf(tabId);
        if (index !== -1) history.splice(index, 1);
    }

    handleStorageChanged(changes, areaName) {
        this.#storageChangeHandler?.(changes, areaName);
    }

    // --- Runtime message routing ---

    async handleMessage(message, sender = {}) {
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') return undefined;
        const type = message.type;
        if (type.startsWith('MRU_')) {
            try {
                await this.init();
                return await this.mru.handleMessage(message, sender);
            } catch (error) {
                this.logger.error?.('[InfiniTabs] MRU message failed', error);
                return { error: error.message };
            }
        }
        if (SHADOW_MESSAGE_TYPES.has(type)) {
            try {
                await this.init();
                return await this.#handleShadowMessage(message);
            } catch (error) {
                return {
                    ok: false,
                    code: error?.code || 'ERROR',
                    error: error?.message ?? String(error),
                    ...(error?.retryable === true ? { retryable: true } : {})
                };
            }
        }
        try {
            await this.init();
            return await this.#handleCoreMessage(message, sender);
        } catch (error) {
            this.logger.error?.('Message handler error', error);
            return { error: error?.message ?? String(error) };
        }
    }

    async #handleCoreMessage(message, sender) {
        const type = message.type;
        if (BRIDGE_QUERY_TYPES.has(type)) {
            const result = await this.eventBridge.handleMessage(message);
            return this.#decorateBridgeResult(type, result);
        }
        switch (type) {
            case 'SEARCH_LOGICAL_NODES':
                return this.logicalSearch.search(message);
            case 'GET_CURRENT_SESSION_STATE':
                return this.#handleGetCurrentSessionState(message);
            case 'GET_SESSION_LIST': {
                const sessions = await this.repository.listSessions();
                return { sessions };
            }
            case 'SWITCH_SESSION': {
                const targetSessionId = await this.#resolveSessionId(message.sessionId);
                await this.sessionService.switchSession(message.windowId, targetSessionId);
                return { success: true, sessionId: targetSessionId };
            }
            case 'RENAME_SESSION': {
                const sessionId = await this.#resolveSessionId(message.sessionId);
                const nextName = message.name ?? message.newName;
                const updated = await this.sessionService.renameSession(sessionId, nextName);
                return { success: true, sessionId, name: updated?.name ?? nextName };
            }
            case 'CREATE_EMPTY_SESSION':
                return this.#handleCreateEmptySession(message);
            case 'ADD_NEW_TAB':
                return this.#handleAddNewTab(message);
            case 'UNMOUNT_LOGICAL_TAB':
                return this.#handleUnmountLogicalTab(message);
            case 'UNMOUNT_ALL_EXCEPT':
                return this.#handleUnmountAllExcept(message);
            case 'DELETE_LOGICAL_TAB':
                return this.#handleDeleteLogicalTab(message);
            case 'FOCUS_OR_MOUNT_TAB':
                return this.#handleFocusOrMountTab(message);
            case 'MOVE_LOGICAL_TABS':
                return this.#handleMoveLogicalTabs(message);
            case 'DELETE_LOGICAL_GROUP':
                return this.#handleDeleteLogicalGroup(message);
            case 'DELETE_MOUNTED_TABS_IN_GROUP':
                return this.#handleDeleteMountedTabsInGroup(message);
            case 'CREATE_LOGICAL_GROUP':
            case 'CREATE_GROUP':
                return this.#handleCreateLogicalGroup(message);
            case 'UPDATE_LOGICAL_GROUP':
            case 'UPDATE_GROUP_META':
                return this.#handleUpdateLogicalGroup(message);
            case 'GET_WORKSPACE_HISTORY':
                return {
                    history: clone(this.sessionService.workspaceHistory ?? []),
                    favorites: clone(this.sessionService.favoriteWorkspaces ?? [])
                };
            case 'SAVE_FAVORITE_WORKSPACE': {
                const favorite = await this.sessionService.saveFavoriteWorkspace(message.name);
                return { success: true, favorite: clone(favorite) };
            }
            case 'RESTORE_WORKSPACE': {
                const snapshot = await this.#resolveWorkspaceSnapshot(message);
                if (!snapshot) return { error: 'Snapshot not found' };
                const result = await this.sessionService.restoreWorkspace(snapshot);
                return { success: true, result };
            }
            case 'CHECK_CRASH_STATUS':
                return this.#handleCheckCrashStatus();
            case LEGACY_MIGRATION_MESSAGE_TYPES.GET:
                return { ok: true, status: this.getLegacyMigrationStatus() };
            case LEGACY_MIGRATION_MESSAGE_TYPES.RETRY:
                return this.#handleRetryLegacyMigration();
            default:
                return undefined;
        }
    }

    #decorateBridgeResult(type, result) {
        if (!result || typeof result !== 'object') return result;
        if (type === 'GET_CONTAINER_PAGE' && Array.isArray(result.items)) {
            return { ...result, items: result.items.map(item => this.#decorateNode(item)) };
        }
        if (type === 'GET_LOGICAL_ITEMS' && Array.isArray(result.items)) {
            return { ...result, items: result.items.map(item => this.#decorateNode(item)) };
        }
        return result;
    }

    #decorateNode(item) {
        if (!item || typeof item !== 'object') return item;
        const liveSet = this.repository.liveByLogicalId?.get?.(item.logicalId);
        const liveTabIds = liveSet ? [...liveSet].filter(id => Number.isInteger(id)).sort((a, b) => a - b) : [];
        return { ...item, liveTabIds };
    }

    async #resolveSessionId(sessionId) {
        if (typeof sessionId === 'string' && sessionId.length > 0) {
            const existing = await this.repository.getSession(sessionId).catch(() => null);
            if (existing) return sessionId;
            // Migration compatibility: an old numeric bookmark-folder ID may arrive from a stale
            // sidebar page. Resolve it only through shadowContainers, never bookmark folder reads.
            try {
                const containers = await this.repository.store.readAll('shadowContainers');
                const match = containers.find(container => String(container.bookmarkContainerId) === String(sessionId));
                if (match && await this.repository.getSession(match.containerId)) return match.containerId;
            } catch { /* fall through */ }
        }
        const error = makeCodedError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
        throw error;
    }

    /**
     * GET_CURRENT_SESSION_STATE compatibility boundary. The default response carries only bounded session
     * metadata (counts, activeLogicalId, name) and never walks N logical containers into a logicalTabs array.
     * The legacy full snapshot remains available only through the explicit non-default constructor flag
     * `legacyFullStateCompatibility` / `enableLegacyFullState` used by legacy regression fixtures.
     */
    async #handleGetCurrentSessionState(message = {}) {
        const windowId = message.windowId;
        if (windowId === undefined || windowId === null) return { session: null };
        if (this.legacyFullStateCompatibility) {
            return { session: await this.#legacySessionState(windowId) };
        }
        const sessionId = this.sessionService.getWindowSession(windowId);
        if (!sessionId) return { session: null };
        const session = await this.repository.getSession(sessionId);
        if (!session) return { session: null };
        return {
            session: {
                sessionId: session.sessionId,
                name: session.name,
                windowId: Number(windowId),
                lastActiveLogicalTabId: session.lastActiveLogicalId ?? null,
                lastActiveLogicalId: session.lastActiveLogicalId ?? null,
                logicalTabCount: Number.isSafeInteger(session.logicalTabCount) ? session.logicalTabCount : 0,
                rootItemCount: Number.isSafeInteger(session.rootItemCount) ? session.rootItemCount : 0
            }
        };
    }

    async #legacySessionState(windowId) {
        if (windowId === undefined || windowId === null) return null;
        const sessionId = this.sessionService.getWindowSession(windowId);
        if (!sessionId) return null;
        const session = await this.repository.getSession(sessionId);
        if (!session) return null;
        // Deprecated compatibility read used only behind the explicit non-default full-state flag.
        const logicalTabs = [];
        const groups = {};
        const visitedGroups = new Set();
        const walkContainer = async containerId => {
            let afterLabel = null;
            for (;;) {
                const page = await this.repository.getContainerPage(containerId, { afterLabel, limit: 200 });
                const items = Array.isArray(page.items) ? page.items : [];
                for (const item of items) {
                    if (item.kind === 'group') {
                        groups[item.logicalId] = {
                            groupId: item.logicalId,
                            sessionId,
                            title: formatGroupTitle(item.name, item.color),
                            name: item.name,
                            color: item.color,
                            indexInSession: logicalTabs.length
                        };
                        if (!visitedGroups.has(item.logicalId)) {
                            visitedGroups.add(item.logicalId);
                            await walkContainer(item.logicalId);
                        }
                    } else {
                        const liveSet = this.repository.liveByLogicalId?.get?.(item.logicalId);
                        const parentIsGroup = item.containerId !== sessionId;
                        logicalTabs.push({
                            ...clone(item),
                            groupId: parentIsGroup ? item.containerId : null,
                            indexInSession: logicalTabs.length,
                            liveTabIds: liveSet ? [...liveSet].sort((a, b) => a - b) : [],
                            lastUpdated: item.updatedAt ?? 0
                        });
                    }
                }
                const last = items[items.length - 1];
                if (!last || page.hasMoreAfter !== true || !Number.isSafeInteger(last.label) || last.label === afterLabel) break;
                afterLabel = last.label;
            }
        };
        await walkContainer(sessionId);
        return {
            sessionId,
            name: session.name,
            windowId: Number(windowId),
            logicalTabs,
            groups,
            lastActiveLogicalTabId: session.lastActiveLogicalId ?? null,
            lastActiveLogicalId: session.lastActiveLogicalId ?? null
        };
    }

    async #resolveWorkspaceSnapshot(message) {
        if (message.snapshot && typeof message.snapshot === 'object') return message.snapshot;
        const snapshotId = message.snapshotId;
        if (snapshotId === undefined || snapshotId === null) return null;
        const list = message.source === 'favorite'
            ? this.sessionService.favoriteWorkspaces
            : this.sessionService.workspaceHistory;
        return (Array.isArray(list) ? list : []).find(entry => String(entry?.id) === String(snapshotId)) ?? null;
    }

    async #handleCheckCrashStatus() {
        const last = this.sessionService.lastKnownWorkspace;
        if (!last) return { crashed: false };
        const lastWasTrivial = last.isTrivial !== undefined
            ? Boolean(last.isTrivial)
            : await this.sessionService.isWorkspaceTrivial(last);
        const current = this.sessionService.getCurrentWorkspaceSnapshot();
        const currentIsTrivial = await this.sessionService.isWorkspaceTrivial(current);
        if (!lastWasTrivial && currentIsTrivial) return { crashed: true, lastWorkspace: clone(last) };
        return { crashed: false };
    }

    async #handleCreateEmptySession(message) {
        const windowId = message.windowId;
        const sourceSessionId = await this.#resolveSessionId(message.sourceSessionId);
        if (this.sessionService.getWindowSession(windowId) !== sourceSessionId) {
            throw makeCodedError('SOURCE_SESSION_CHANGED', 'The current session has changed. Try again from the sidebar.');
        }
        const tabs = (await this.chrome.tabs.query({ windowId })).filter(tab => !this.mru.isInternalTab?.(tab));
        const ids = tabs.map(tab => tab.id);
        const confirmed = new Set(Array.isArray(message.confirmedTabIds) ? message.confirmedTabIds : []);
        if ((message.confirmedTabIds !== undefined || ids.length > 1) && ids.some(id => !confirmed.has(id))) {
            return { confirmationRequired: ids };
        }
        if (this.sessionService.getWindowSession(windowId) !== sourceSessionId) {
            throw makeCodedError('SOURCE_SESSION_CHANGED', 'The current session changed while saving tabs.');
        }
        const latestTabs = (await this.chrome.tabs.query({ windowId })).filter(tab => !this.mru.isInternalTab?.(tab));
        const latestIds = latestTabs.map(tab => tab.id);
        if (latestIds.length !== ids.length || latestIds.some((id, index) => id !== ids[index])) {
            throw makeCodedError('TABS_CHANGED', 'The browser tabs changed while saving. Try again.');
        }
        const session = await this.sessionService.createSession({ name: this.generateSessionName() });
        const numericWindowId = Number(windowId);
        this.#pendingSessionTargets.set(numericWindowId, session.sessionId);
        try {
            await this.sessionService.switchSession(windowId, session.sessionId);
        } catch (error) {
            // The freshly created empty session was not bound anywhere; keep history clean by
            // removing only this just-created unreferenced session.
            await this.repository.deleteSession(session.sessionId).catch(() => {});
            await this.eventBridge.notifySessionListChanged().catch(() => {});
            throw error;
        } finally {
            if (this.#pendingSessionTargets.get(numericWindowId) === session.sessionId) {
                this.#pendingSessionTargets.delete(numericWindowId);
            }
        }
        return { success: true, sessionId: session.sessionId, session: clone(session) };
    }

    async #handleAddNewTab(message) {
        const windowId = Number(message.windowId);
        if (!Number.isSafeInteger(windowId)) {
            throw makeCodedError('INVALID_ARGUMENT', 'ADD_NEW_TAB requires an integer windowId');
        }
        const sessionId = this.sessionService.getWindowSession(windowId);
        const rawUrl = typeof message.url === 'string' ? message.url.trim() : '';
        const url = rawUrl.length > 0 ? rawUrl : 'chrome://newtab/';
        const ctrlKey = Boolean(message.ctrlKey);
        const placement = await this.#resolveAddNewTabLogicalPlacement(message, sessionId);
        const targetNativeGroupId = placement.targetContainerId && placement.targetContainerId !== sessionId
            ? await this.#resolveNativeGroupIdForLogicalContainer(windowId, placement.targetContainerId)
            : undefined;
        const activeTabs = await this.chrome.tabs.query({ windowId, active: true });
        const activeTab = activeTabs.length > 0 ? activeTabs[0] : null;
        let insertIndex;
        let groupId;
        let anchoredNative = false;
        if (placement.anchorLogicalId) {
            // Anchor placement is bounded: prefer the anchor's live native tab in this window so the
            // native insertion and resulting logical import both land on the requested side of the anchor.
            const anchorNativeId = await this.#firstLiveNativeTabIdForLogical(placement.anchorLogicalId);
            if (anchorNativeId !== null) {
                try {
                    const anchorTab = await this.chrome.tabs.get(anchorNativeId);
                    if (anchorTab && anchorTab.windowId === windowId && Number.isInteger(anchorTab.index)) {
                        const relation = placement.position.relation === 'before' ? 'before' : 'after';
                        insertIndex = relation === 'before'
                            ? Math.max(0, anchorTab.index)
                            : anchorTab.index + 1;
                        if (anchorTab.groupId !== undefined && anchorTab.groupId !== -1) groupId = anchorTab.groupId;
                        anchoredNative = true;
                    }
                } catch { /* Anchor may be unmounted; fall back to active-tab placement and logical repositioning. */ }
            }
        }
        if (!anchoredNative && activeTab) {
            if (!ctrlKey) {
                insertIndex = activeTab.index + 1;
                if (targetNativeGroupId === undefined && activeTab.groupId !== undefined && activeTab.groupId !== -1) {
                    groupId = activeTab.groupId;
                }
            } else if (activeTab.groupId !== undefined && activeTab.groupId !== -1) {
                const allTabs = await this.chrome.tabs.query({ windowId });
                let highestIndex = -1;
                for (const tab of allTabs) {
                    if (tab.groupId !== activeTab.groupId) continue;
                    if (tab.index > highestIndex) highestIndex = tab.index;
                }
                insertIndex = highestIndex + 1;
                if (targetNativeGroupId === undefined) groupId = activeTab.groupId;
            }
        }
        if (targetNativeGroupId !== undefined && !anchoredNative) {
            // Explicit target group container: place the native tab at the group's end when the
            // group already has live members, then join it to the mapped native group below.
            try {
                const allTabs = await this.chrome.tabs.query({ windowId });
                let highestGroupIndex = -1;
                for (const tab of allTabs) {
                    if (tab.groupId !== targetNativeGroupId || !Number.isInteger(tab.index)) continue;
                    if (tab.index > highestGroupIndex) highestGroupIndex = tab.index;
                }
                if (highestGroupIndex >= 0) insertIndex = highestGroupIndex + 1;
            } catch { /* Keep active-tab index; the explicit group call still joins the target group. */ }
            groupId = undefined;
        }
        const createProps = { windowId, url, active: true };
        if (insertIndex !== undefined) createProps.index = insertIndex;
        const newTab = await this.chrome.tabs.create(createProps);
        if (!newTab || newTab.id === undefined || newTab.id === null) {
            throw makeCodedError('TAB_CREATE_FAILED', 'chrome.tabs.create did not return a native tab id');
        }
        const joinGroupId = groupId ?? targetNativeGroupId;
        if (joinGroupId !== undefined) {
            await this.chrome.tabs.group({ tabIds: newTab.id, groupId: joinGroupId });
        }
        let logicalId = await this.#waitForNativeLogicalMapping(newTab.id);
        if (!logicalId && sessionId) {
            // Robust fallback when LiveTabSync's onCreated import did not commit within the bounded
            // wait: create the logical tab directly at the requested anchor/container and attach the
            // native tab so ADD_NEW_TAB never resolves with a null logicalId for a live native tab.
            const title = typeof message.title === 'string' && message.title.trim().length > 0
                ? message.title.trim()
                : (url || 'New Tab');
            const createReceipt = await this.repository.createTab({
                sessionId,
                containerId: placement.targetContainerId,
                url,
                title,
                anchorLogicalId: placement.position.anchorLogicalId ?? null,
                relation: placement.position.relation ?? 'after'
            });
            if (createReceipt?.materialized) await createReceipt.materialized;
            const createdLogicalId = createReceipt?.value?.logicalId ?? null;
            // Re-check after the create await: a slow LiveTabSync onCreated import may have completed
            // concurrently. If it mapped the native tab, discard our duplicate node and use its id.
            const existingMapping = this.repository.liveByNativeTabId?.get?.(newTab.id) ?? null;
            if (existingMapping) {
                if (createdLogicalId && createdLogicalId !== existingMapping) {
                    const deleteReceipt = await this.repository.deleteNodes([createdLogicalId]).catch(() => null);
                    if (deleteReceipt?.materialized) await deleteReceipt.materialized;
                }
                logicalId = existingMapping;
            } else if (createdLogicalId) {
                logicalId = createdLogicalId;
                const latestTab = await this.chrome.tabs.get(newTab.id).catch(() => newTab);
                const linkReceipt = await this.repository.attachLive({
                    nativeTabId: newTab.id,
                    windowId: latestTab?.windowId ?? windowId,
                    nativeGroupId: Number.isInteger(latestTab?.groupId) ? latestTab.groupId : (groupId ?? -1),
                    lastKnownIndex: Number.isInteger(latestTab?.index) ? latestTab.index : 0,
                    lastKnownUrl: url,
                    lastKnownTitle: typeof latestTab?.title === 'string' ? latestTab.title : ''
                }, logicalId);
                if (linkReceipt?.materialized) await linkReceipt.materialized;
            }
        } else if (logicalId && placement.shouldReposition) {
            await this.#ensureNewTabLogicalPlacement(logicalId, placement);
        }
        return { success: true, logicalId, tabId: newTab.id };
    }

    /**
     * Resolves optional ADD_NEW_TAB anchor/container targeting without loading a session. Only the
     * named anchor/container node is read (O(1)); absent anchor keeps the legacy active-tab behavior.
     */
    async #resolveAddNewTabLogicalPlacement(message, sessionId) {
        const anchorLogicalId = typeof message.anchorLogicalId === 'string' && message.anchorLogicalId.length > 0
            ? message.anchorLogicalId
            : null;
        const explicitContainer = typeof message.containerId === 'string' && message.containerId.length > 0
            ? message.containerId
            : (typeof message.targetContainerId === 'string' && message.targetContainerId.length > 0 ? message.targetContainerId : null);
        let anchorNode = null;
        if (anchorLogicalId) {
            anchorNode = await this.repository.getNode(anchorLogicalId).catch(() => null);
            if (!anchorNode) throw makeCodedError('NODE_NOT_FOUND', `Anchor logical node not found: ${anchorLogicalId}`);
            if (sessionId && anchorNode.sessionId !== sessionId) {
                throw makeCodedError('NODE_NOT_FOUND', `Anchor logical node does not belong to the current session: ${anchorLogicalId}`);
            }
        }
        let targetContainerId = explicitContainer ?? anchorNode?.containerId ?? sessionId;
        if (!targetContainerId) throw makeCodedError('SESSION_NOT_FOUND', `No session bound for window ${message.windowId}`);
        if (sessionId && targetContainerId !== sessionId) {
            const containerNode = await this.repository.getNode(targetContainerId).catch(() => null);
            if (!containerNode || containerNode.kind !== 'group' || containerNode.sessionId !== sessionId) {
                throw makeCodedError('CONTAINER_NOT_FOUND', `Target container does not belong to the current session: ${targetContainerId}`);
            }
        }
        const relation = message.relation === 'before' ? 'before' : 'after';
        const anchorApplies = Boolean(anchorLogicalId && anchorNode && anchorNode.containerId === targetContainerId);
        const position = anchorApplies
            ? { anchorLogicalId, relation }
            : { endOfContainer: true };
        return {
            anchorLogicalId,
            anchorNode,
            targetContainerId,
            position,
            shouldReposition: Boolean(anchorLogicalId || explicitContainer)
        };
    }

    /** Resolves the live native group mapped to one logical group container in a window, if any. */
    async #resolveNativeGroupIdForLogicalContainer(windowId, logicalContainerId) {
        if (!logicalContainerId) return undefined;
        try {
            const links = await this.repository.getNativeGroupLinks(windowId);
            const match = (Array.isArray(links) ? links : [])
                .find(link => link?.logicalGroupId === logicalContainerId && Number.isInteger(link?.nativeGroupId));
            if (!match) return undefined;
            const exists = await this.#nativeGroupExists(match.nativeGroupId);
            return exists ? match.nativeGroupId : undefined;
        } catch {
            return undefined;
        }
    }

    async #firstLiveNativeTabIdForLogical(logicalId) {
        const liveSet = this.repository.liveByLogicalId?.get?.(logicalId);
        if (liveSet) {
            const ids = [...liveSet].filter(id => Number.isSafeInteger(id)).sort((a, b) => a - b);
            return ids[0] ?? null;
        }
        try {
            const links = await this.repository.getLiveLinksForLogical(logicalId);
            const link = (Array.isArray(links) ? links : []).find(entry => Number.isSafeInteger(entry?.nativeTabId));
            return link?.nativeTabId ?? null;
        } catch {
            return null;
        }
    }

    async #ensureNewTabLogicalPlacement(logicalId, placement) {
        const node = await this.repository.getNode(logicalId).catch(() => null);
        if (!node) return;
        const targetContainerId = placement.targetContainerId;
        let needsMove = node.containerId !== targetContainerId;
        if (!needsMove) {
            if (placement.position.anchorLogicalId) {
                const relation = placement.position.relation === 'before' ? 'before' : 'after';
                const direction = relation === 'after' ? 'prev' : 'next';
                try {
                    const adjacent = await this.repository.getAdjacentInContainer(
                        targetContainerId,
                        node.label,
                        direction,
                        new Set([logicalId])
                    );
                    needsMove = adjacent?.logicalId !== placement.position.anchorLogicalId;
                } catch {
                    needsMove = false;
                }
            } else {
                try {
                    const adjacent = await this.repository.getAdjacentInContainer(
                        targetContainerId,
                        node.label,
                        'next',
                        new Set([logicalId])
                    );
                    needsMove = adjacent !== null && adjacent !== undefined;
                } catch {
                    needsMove = false;
                }
            }
        }
        if (!needsMove) return;
        const receipt = await this.repository.moveNodes([logicalId], targetContainerId, placement.position);
        if (receipt?.materialized) await receipt.materialized;
    }

    async #waitForNativeLogicalMapping(nativeTabId) {
        if (nativeTabId === undefined || nativeTabId === null) return null;
        const deadline = this.clock() + 2000;
        for (;;) {
            const mapped = this.repository.liveByNativeTabId?.get?.(nativeTabId);
            if (mapped) return mapped;
            if (this.clock() > deadline) return null;
            await new Promise(resolve => this.timers.setTimeout(resolve, 5));
        }
    }

    async #handleUnmountLogicalTab(message) {
        const logicalIds = [message.logicalId];
        await this.#activatePreviousIfClosingActive(message.windowId, logicalIds);
        const result = await this.liveSync.unmountLogicalIds(logicalIds);
        return { success: true, ...result };
    }

    async #handleUnmountAllExcept(message) {
        const windowId = message.windowId;
        const sessionId = this.sessionService.getWindowSession(windowId);
        if (!sessionId) return { success: true, unmountedIds: [], failedIds: [] };
        const keep = new Set(Array.isArray(message.logicalIdsToKeep) ? message.logicalIdsToKeep : []);
        const links = await this.repository.getLiveLinksForWindow(windowId);
        const toUnmount = [...new Set(links
            .filter(link => link.sessionId === sessionId && !keep.has(link.logicalId))
            .map(link => link.logicalId))];
        if (toUnmount.length === 0) return { success: true, unmountedIds: [], failedIds: [] };
        const keepLiveExists = links.some(link => link.sessionId === sessionId && keep.has(link.logicalId));
        if (!keepLiveExists) {
            // Closing the last native tab destroys the window. Preserve a placeholder when no kept
            // live tab survives, mirroring the existing sidebar semantics.
            await this.chrome.tabs.create({ windowId, url: 'about:blank', active: true }).catch(() => null);
        }
        await this.#activatePreviousIfClosingActive(windowId, toUnmount);
        const result = await this.liveSync.unmountLogicalIds(toUnmount);
        return { success: true, ...result };
    }

    async #activatePreviousIfClosingActive(windowId, logicalIds) {
        if (!this.preferences.selectLastActiveTab) return;
        const ids = new Set(logicalIds);
        if (ids.size === 0) return;
        const activeTabs = await this.chrome.tabs.query({ windowId, active: true }).catch(() => []);
        const activeTab = activeTabs[0];
        if (!activeTab) return;
        const activeLogical = this.repository.liveByNativeTabId?.get?.(activeTab.id);
        if (!activeLogical || !ids.has(activeLogical)) return;
        const history = this.tabHistory.get(Number(windowId)) ?? [];
        const closingNativeIds = new Set();
        for (const logicalId of ids) {
            const nativeIds = this.repository.liveByLogicalId?.get?.(logicalId);
            if (nativeIds) for (const nativeId of nativeIds) closingNativeIds.add(nativeId);
        }
        for (let index = history.length - 1; index >= 0; index -= 1) {
            const tabId = history[index];
            if (closingNativeIds.has(tabId)) continue;
            const candidate = await this.chrome.tabs.get?.(tabId).catch(() => null);
            if (candidate && candidate.windowId === windowId) {
                await this.chrome.tabs.update?.(tabId, { active: true }).catch(() => null);
                return;
            }
        }
    }

    async #handleFocusOrMountTab(message) {
        const result = await this.liveSync.focusOrMountLogicalTab(message.windowId, message.logicalId);
        await this.chrome.windows?.update?.(message.windowId, { focused: true }).catch(() => null);
        return { success: true, result };
    }

    async #handleDeleteLogicalTab(message) {
        const node = await this.repository.getNode(message.logicalId);
        if (!node || node.kind !== 'tab') return { success: true, logicalId: message.logicalId, deleted: false };
        const links = await this.repository.getLiveLinksForLogical(node.logicalId);
        const nativeTabIds = links.map(link => link.nativeTabId);
        await this.#activatePreviousIfClosingActive(message.windowId, [node.logicalId]);
        await this.mru.captureLogicalDeletion?.([{
            logicalId: node.logicalId,
            title: node.title,
            url: node.url,
            sessionId: node.sessionId
        }]);
        const receipt = await this.repository.deleteNodes([node.logicalId], { childrenBehavior: 'preserve-in-parent' });
        if (receipt?.durable) await receipt.durable;
        if (nativeTabIds.length > 0) {
            await this.chrome.tabs.remove(nativeTabIds).catch(error => this.logger.warn('[InfiniTabs] Failed to close native tabs for deleted logical tab', error));
        }
        return { success: true, logicalId: node.logicalId, deleted: true };
    }

    async #handleCreateLogicalGroup(message) {
        const windowId = Number(message.windowId);
        const sessionId = message.sessionId ?? this.sessionService.getWindowSession(windowId);
        if (!sessionId) throw makeCodedError('SESSION_NOT_FOUND', `No session bound for window ${message.windowId}`);
        const containerId = message.containerId ?? sessionId;
        const receipt = await this.repository.createGroup({
            sessionId,
            containerId,
            name: message.name ?? 'Group',
            color: message.color ?? 'grey',
            anchorLogicalId: message.anchorLogicalId ?? null,
            relation: message.relation ?? 'after'
        });
        if (receipt?.materialized) await receipt.materialized;
        return { success: true, groupId: receipt.value?.logicalId ?? null, group: clone(receipt.value) };
    }

    async #handleUpdateLogicalGroup(message) {
        const groupId = message.groupId ?? message.logicalId;
        const receipt = await this.repository.updateGroupMeta(groupId, {
            name: message.name,
            color: message.color
        });
        if (receipt?.materialized) await receipt.materialized;
        return { success: true, groupId, group: clone(receipt.value) };
    }

    /**
     * Walks a logical group container tree with bounded container pages (no N-item arrays) and
     * returns nested group nodes and tab nodes for explicit group deletion / mounted-only group
     * cleanup handlers.
     */
    async #collectGroupSubtree(groupId) {
        const groupNodes = [];
        const tabNodes = [];
        const stack = [groupId];
        const visited = new Set();
        while (stack.length > 0) {
            const containerId = stack.pop();
            if (visited.has(containerId)) continue;
            visited.add(containerId);
            let afterLabel = null;
            for (;;) {
                const page = await this.repository.getContainerPage(containerId, { afterLabel, limit: 200 });
                const items = Array.isArray(page.items) ? page.items : [];
                for (const item of items) {
                    if (!item || typeof item !== 'object') continue;
                    if (item.kind === 'group') {
                        groupNodes.push(item);
                        stack.push(item.logicalId);
                    } else if (item.kind === 'tab') {
                        tabNodes.push(item);
                    }
                }
                const last = items[items.length - 1];
                if (!last || page.hasMoreAfter !== true || !Number.isSafeInteger(last.label) || last.label === afterLabel) break;
                afterLabel = last.label;
            }
        }
        return { groupNodes, tabNodes };
    }

    #mruDeletionSnapshots(tabNodes) {
        return tabNodes.map(node => ({
            logicalId: node.logicalId,
            title: node.title,
            url: node.url,
            sessionId: node.sessionId
        }));
    }

    async #handleDeleteLogicalGroup(message) {
        const windowId = Number(message.windowId);
        const groupId = message.groupId ?? message.logicalId;
        const group = await this.repository.getNode(groupId);
        if (!group || group.kind !== 'group') return { success: true, groupId, deleted: false, deletedLogicalIds: [] };
        const { groupNodes, tabNodes } = await this.#collectGroupSubtree(groupId);
        const nativeIds = tabNodes.flatMap(node => [...(this.repository.liveByLogicalId?.get?.(node.logicalId) ?? [])]);
        await this.#activatePreviousIfClosingActive(windowId, tabNodes.map(node => node.logicalId));
        // Explicit group deletion UX removes the group and every contained logical tab. Capture
        // MRU recovery snapshots before the durable repository delete so deleted tabs remain
        // recoverable according to the MRU recovery consent policy.
        await this.mru.captureLogicalDeletion?.(this.#mruDeletionSnapshots(tabNodes));
        const receipt = await this.repository.deleteGroupIncludingChildren(groupId);
        if (receipt?.durable) await receipt.durable;
        // Remove native group links and ungroup surviving native members before closing tabs so
        // native group feedback cannot immediately recreate a logical container for this group.
        const deletedGroupIds = new Set([groupId, ...groupNodes.map(node => node.logicalId)]);
        try {
            const nativeGroupLinks = await this.repository.getNativeGroupLinks(windowId);
            for (const link of nativeGroupLinks.filter(entry => deletedGroupIds.has(entry.logicalGroupId))) {
                const tabs = await this.chrome.tabs.query({ windowId, groupId: link.nativeGroupId }).catch(() => []);
                const memberIds = (Array.isArray(tabs) ? tabs : []).map(tab => tab.id).filter(id => Number.isInteger(id));
                if (memberIds.length > 0 && typeof this.chrome.tabs.ungroup === 'function') {
                    try { await this.chrome.tabs.ungroup(memberIds); } catch { /* Native tabs are closing below. */ }
                }
                await this.repository.deleteNativeGroupLink(windowId, link.nativeGroupId).catch(() => null);
            }
        } catch (error) {
            this.logger.warn('[InfiniTabs] Failed to remove native links for deleted logical group', error);
        }
        if (nativeIds.length > 0) {
            await this.chrome.tabs.remove(nativeIds).catch(error => this.logger.warn('[InfiniTabs] Failed to close native tabs in deleted group', error));
        }
        const deletedLogicalIds = [groupId, ...groupNodes.map(node => node.logicalId), ...tabNodes.map(node => node.logicalId)];
        return { success: true, groupId, deleted: true, deletedLogicalIds };
    }

    async #handleDeleteMountedTabsInGroup(message) {
        const windowId = Number(message.windowId);
        const groupId = message.groupId ?? message.logicalId;
        const group = await this.repository.getNode(groupId);
        if (!group || group.kind !== 'group') return { success: true, groupId, deletedLogicalIds: [] };
        const { tabNodes } = await this.#collectGroupSubtree(groupId);
        // Only mounted/logical tabs with a current live attachment are deleted; saved-only tabs
        // and every group container (group node + nested groups) stay intact.
        const targets = tabNodes.filter(node => {
            const live = this.repository.liveByLogicalId?.get?.(node.logicalId);
            return Boolean(live && typeof live[Symbol.iterator] === 'function' && [...live].length > 0);
        });
        if (targets.length === 0) return { success: true, groupId, deletedLogicalIds: [] };
        const nativeIds = targets.flatMap(node => [...(this.repository.liveByLogicalId?.get?.(node.logicalId) ?? [])]);
        await this.#activatePreviousIfClosingActive(windowId, targets.map(node => node.logicalId));
        await this.mru.captureLogicalDeletion?.(this.#mruDeletionSnapshots(targets));
        const receipt = await this.repository.deleteNodes(targets.map(node => node.logicalId), { childrenBehavior: 'preserve-in-parent' });
        if (receipt?.durable) await receipt.durable;
        if (nativeIds.length > 0) {
            await this.chrome.tabs.remove(nativeIds).catch(error => this.logger.warn('[InfiniTabs] Failed to close native tabs in deleted group', error));
        }
        return { success: true, groupId, deletedLogicalIds: targets.map(node => node.logicalId) };
    }

    #enqueueMove(operation) {
        const run = this.#moveQueue.then(operation, operation);
        this.#moveQueue = run.catch(() => {});
        return run;
    }

    async #resolveMoveTarget(message) {
        const sessionId = this.sessionService.getWindowSession(message.windowId);
        if (!sessionId) throw makeCodedError('SESSION_NOT_FOUND', `No session bound for window ${message.windowId}`);
        const requestedPosition = message.position ?? null;
        // Semantic anchor fields from Lane B3: relation is 'before' | 'after' | null while
        // position keeps legacy 'before' | 'after' | 'inside' (inside = target group container).
        const semanticRelation = message.relation === 'before' || message.relation === 'after' ? message.relation : null;
        const fallbackRelation = requestedPosition === 'before' ? 'before' : 'after';
        const relation = semanticRelation ?? fallbackRelation;
        const explicitContainer = message.targetContainerId ?? message.groupId ?? null;
        const targetLogicalId = message.targetLogicalId ?? null;
        if (explicitContainer) {
            let anchorLogicalId = message.anchorLogicalId ?? null;
            if (!anchorLogicalId && targetLogicalId && targetLogicalId !== explicitContainer && targetLogicalId !== sessionId) {
                // Legacy targetLogicalId can identify an item inside the explicit destination
                // container (for example before/after a tab inside a group). Use it as anchor
                // only when it actually lives in that destination container.
                const candidate = await this.repository.getNode(targetLogicalId).catch(() => null);
                if (candidate && candidate.containerId === explicitContainer) anchorLogicalId = candidate.logicalId;
            }
            if (anchorLogicalId) {
                return { targetContainerId: explicitContainer, position: { anchorLogicalId, relation } };
            }
            return { targetContainerId: explicitContainer, position: { endOfContainer: true } };
        }
        if (targetLogicalId === null || targetLogicalId === undefined || targetLogicalId === sessionId) {
            if (message.anchorLogicalId) {
                return { targetContainerId: sessionId, position: { anchorLogicalId: message.anchorLogicalId, relation } };
            }
            return { targetContainerId: sessionId, position: { endOfContainer: true } };
        }
        const target = await this.repository.getNode(targetLogicalId);
        if (!target) throw makeCodedError('NODE_NOT_FOUND', `Move target not found: ${targetLogicalId}`);
        if (requestedPosition === 'inside') {
            if (target.kind !== 'group') throw new TypeError('position "inside" requires a group target');
            return {
                targetContainerId: target.logicalId,
                position: message.anchorLogicalId
                    ? { anchorLogicalId: message.anchorLogicalId, relation: 'after' }
                    : { endOfContainer: true }
            };
        }
        return {
            targetContainerId: target.containerId,
            position: { anchorLogicalId: message.anchorLogicalId ?? target.logicalId, relation }
        };
    }

    async #handleMoveLogicalTabs(message) {
        return this.#enqueueMove(() => this.#performMoveLogicalTabs(message));
    }

    async #performMoveLogicalTabs(message) {
        const windowId = Number(message.windowId);
        const logicalIds = Array.isArray(message.logicalIds) ? [...message.logicalIds] : [];
        if (logicalIds.length === 0) return { success: true };
        const { targetContainerId, position } = await this.#resolveMoveTarget(message);
        const movingLinks = [];
        for (const logicalId of logicalIds) {
            const links = await this.repository.getLiveLinksForLogical(logicalId);
            for (const link of links) movingLinks.push(link);
        }
        // Include live descendants when a group node itself is in the moving selection.
        for (const logicalId of logicalIds) {
            const node = await this.repository.getNode(logicalId);
            if (node?.kind !== 'group') continue;
            const links = await this.repository.getLiveLogicalIdsForSession(node.sessionId);
            for (const childLogicalId of links) {
                const child = await this.repository.getNode(childLogicalId);
                if (!child) continue;
                let container = child.containerId;
                let within = false;
                const visited = new Set();
                while (container && !visited.has(container) && visited.size < MAX_GROUP_DEPTH) {
                    visited.add(container);
                    if (container === logicalId) { within = true; break; }
                    const parent = await this.repository.getNode(container);
                    if (!parent || parent.kind !== 'group') break;
                    container = parent.containerId;
                }
                if (within) {
                    const childLinks = await this.repository.getLiveLinksForLogical(childLogicalId);
                    for (const link of childLinks) movingLinks.push(link);
                }
            }
        }
        const movingTabIds = [...new Set(movingLinks.map(link => link.nativeTabId).filter(id => Number.isInteger(id)))];
        const ownership = this.liveSync.getOwnership?.();
        for (const id of movingTabIds) ownership?.add?.(id);
        try {
            // The repository move applies logical placement immediately after planning; native
            // tab order/grouping then follows the same destination without bookmark reloads.
            await this.repository.moveNodes(logicalIds, targetContainerId, position);
            await this.#syncNativeTabsAfterMove({
                windowId,
                movedLogicalIds: logicalIds,
                targetContainerId,
                movingTabIds,
                movingLinks
            });
            return { success: true };
        } finally {
            for (const id of movingTabIds) ownership?.delete?.(id);
        }
    }

    async #syncNativeTabsAfterMove({ windowId, movedLogicalIds, targetContainerId, movingTabIds, movingLinks }) {
        if (movingTabIds.length === 0) return;
        {
            const linksInWindow = await this.repository.getLiveLinksForWindow(windowId);
            const liveLogicalIds = [...new Set(linksInWindow.map(link => link.logicalId))];
            // Index window links by logical ID once so per-node lookup is O(1) instead of filtering the full M-link list per node.
            const linksByLogicalId = new Map();
            for (const link of linksInWindow) {
                if (!link || typeof link.logicalId !== 'string') continue;
                let links = linksByLogicalId.get(link.logicalId);
                if (!links) {
                    links = [];
                    linksByLogicalId.set(link.logicalId, links);
                }
                links.push(link);
            }
            const movedLogicalIdSet = new Set(movedLogicalIds);
            const nodes = [];
            for (let offset = 0; offset < liveLogicalIds.length; offset += 500) {
                const chunk = await this.repository.getNodesByIds(liveLogicalIds.slice(offset, offset + 500));
                nodes.push(...chunk);
            }
            const nodeById = new Map(nodes.map(node => [node.logicalId, node]));
            const sessionId = this.sessionService.getWindowSession(windowId);
            const pathCache = new Map();
            const pathFor = async node => {
                if (!node) return null;
                if (pathCache.has(node.logicalId)) return pathCache.get(node.logicalId);
                const chain = [];
                let current = node;
                const visited = new Set();
                while (current && current.kind !== undefined && visited.size < MAX_GROUP_DEPTH) {
                    visited.add(current.logicalId);
                    chain.unshift(current.label ?? 0);
                    if (!current.containerId || current.containerId === current.sessionId) break;
                    let parent = nodeById.get(current.containerId) ?? pathCache.get(current.containerId) ?? null;
                    if (!parent) {
                        try { parent = await this.repository.getNode(current.containerId); } catch { parent = null; }
                    }
                    current = parent;
                }
                pathCache.set(node.logicalId, chain);
                return chain;
            };
            const desiredLive = [];
            for (const node of nodes) {
                if (!node || node.kind !== 'tab') continue;
                if (sessionId && node.sessionId !== sessionId && !movedLogicalIdSet.has(node.logicalId)) continue;
                const path = await pathFor(node);
                if (!path) continue;
                const links = linksByLogicalId.get(node.logicalId) || [];
                for (const link of links) desiredLive.push({ nativeTabId: link.nativeTabId, path });
            }
            desiredLive.sort((left, right) => comparePathLabels(left.path, right.path) || left.nativeTabId - right.nativeTabId);
            const movedNativeSet = new Set(movingTabIds);
            // Anchor: nearest preceding live native tab before the moved block in desired order.
            const firstMovedIndex = desiredLive.findIndex(entry => movedNativeSet.has(entry.nativeTabId));
            const anchorCandidates = firstMovedIndex > 0
                ? desiredLive.slice(0, firstMovedIndex).filter(entry => !movedNativeSet.has(entry.nativeTabId)).map(entry => entry.nativeTabId).reverse()
                : [];
            // Order moved tabs in desired traversal order for each moved logical node; Set membership keeps duplicate native IDs O(1).
            const movedNativeOrder = [];
            const seenMovedNativeIds = new Set();
            for (const entry of desiredLive) {
                if (movedNativeSet.has(entry.nativeTabId) && !seenMovedNativeIds.has(entry.nativeTabId)) {
                    seenMovedNativeIds.add(entry.nativeTabId);
                    movedNativeOrder.push(entry.nativeTabId);
                }
            }
            // Move in reverse so earlier members do not shift later targets.
            for (let index = movedNativeOrder.length - 1; index >= 0; index -= 1) {
                const tabId = movedNativeOrder[index];
                let tab = await this.chrome.tabs.get?.(tabId).catch(() => null);
                if (!tab || tab.windowId !== windowId) continue;
                let anchor = null;
                for (const candidateId of anchorCandidates) {
                    anchor = await this.chrome.tabs.get?.(candidateId).catch(() => null);
                    if (anchor && anchor.windowId === windowId) break;
                    anchor = null;
                }
                const targetIndex = anchor
                    ? anchor.index + (tab.index < anchor.index ? 0 : 1)
                    : 0;
                try {
                    await this.chrome.tabs.move(tabId, { index: targetIndex });
                } catch (error) {
                    this.logger.warn('[InfiniTabs] Failed to move native tab', tabId, error);
                }
            }
            // Apply native group membership after positioning, one destination container at a time.
            // Follow-up: getNativeGroupLinks(windowId) still reads all nativeGroupLinks rows because the repository has
            // no bounded per-window native-group index; replace this call once such an index exists.
            const nativeLinks = await this.repository.getNativeGroupLinks(windowId).catch(() => []);
            const groupNativeByLogical = new Map(nativeLinks.map(link => [link.logicalGroupId, link.nativeGroupId]));
            const byDestinationContainer = new Map();
            const movingLinkByNative = new Map(movingLinks.map(entry => [entry.nativeTabId, entry]));
            const movedNativeSetForGrouping = new Set(movedNativeOrder);
            for (const tabId of movingTabIds) {
                if (!movedNativeSetForGrouping.has(tabId)) continue;
                const link = movingLinkByNative.get(tabId);
                if (!link) continue;
                const node = await this.repository.getNode(link.logicalId);
                if (!node || node.kind !== 'tab') continue;
                const container = node.containerId;
                if (!byDestinationContainer.has(container)) byDestinationContainer.set(container, []);
                byDestinationContainer.get(container).push(tabId);
            }
            const sessionIdForGroup = this.sessionService.getWindowSession(windowId);
            for (const [containerId, tabIds] of byDestinationContainer) {
                if (tabIds.length === 0) continue;
                if (containerId === sessionIdForGroup) {
                    try {
                        if (typeof this.chrome.tabs.ungroup === 'function') await this.chrome.tabs.ungroup(tabIds);
                    } catch (error) {
                        this.logger.warn('[InfiniTabs] Failed to ungroup moved tabs', tabIds, error);
                    }
                    continue;
                }
                const containerNode = await this.repository.getNode(containerId);
                if (!containerNode || containerNode.kind !== 'group') continue;
                let nativeGroupId = groupNativeByLogical.get(containerId) ?? null;
                if (nativeGroupId !== null) {
                    const exists = await this.#nativeGroupExists(nativeGroupId);
                    if (!exists) nativeGroupId = null;
                }
                if (nativeGroupId !== null) {
                    try {
                        if (typeof this.chrome.tabs.group === 'function') await this.chrome.tabs.group({ tabIds, groupId: nativeGroupId });
                    } catch (error) {
                        this.logger.warn('[InfiniTabs] Failed to group moved tabs', tabIds, error);
                    }
                } else {
                    let result = null;
                    try {
                        if (typeof this.chrome.tabs.group === 'function') result = await this.chrome.tabs.group({ tabIds });
                    } catch (error) {
                        this.logger.warn('[InfiniTabs] Failed to create native group for moved tabs', tabIds, error);
                    }
                    if (Number.isInteger(result)) {
                        nativeGroupId = result;
                        try {
                            await this.chrome.tabGroups?.update?.(nativeGroupId, { title: containerNode.name, color: containerNode.color });
                        } catch { /* Group appearance update is best effort. */ }
                        groupNativeByLogical.set(containerId, nativeGroupId);
                        const linkReceipt = await this.repository.upsertNativeGroupLink({
                            windowId,
                            nativeGroupId,
                            sessionId: containerNode.sessionId,
                            logicalGroupId: containerId,
                            updatedAt: this.clock()
                        });
                        if (linkReceipt?.materialized) await linkReceipt.materialized;
                    }
                }
            }
        }
    }

    async #nativeGroupExists(nativeGroupId) {
        if (!Number.isInteger(nativeGroupId) || nativeGroupId < 0) return false;
        if (this.chrome.tabGroups?.get) {
            const group = await this.chrome.tabGroups.get(nativeGroupId).catch(() => null);
            return Boolean(group);
        }
        return true;
    }

    // --- Shadow runtime message handlers (exact Section 3.5 envelope) ---

    async #handleShadowMessage(message) {
        switch (message.type) {
            case 'GET_BOOKMARK_SHADOW_STATUS':
                return this.#handleShadowStatus();
            case 'SET_BOOKMARK_SHADOW_ENABLED':
                return this.#handleSetShadowEnabled(message);
            case 'SET_BOOKMARK_SHADOW_SETTINGS':
                return this.#handleSetShadowSettings(message);
            case 'FLUSH_BOOKMARK_SHADOW':
                return this.#handleFlushShadow();
            case 'LIST_BOOKMARK_RESTORE_SOURCES':
                return this.#handleListRestoreSources();
            case 'RESTORE_SESSION_FROM_BOOKMARKS':
                return this.#handleRestoreSessionFromBookmarks(message);
            case 'LIST_BOOKMARK_CONFLICTS':
                return this.#handleListConflicts();
            case 'RESOLVE_BOOKMARK_CONFLICT':
                return this.#handleResolveConflict(message);
            default:
                throw makeCodedError('UNSUPPORTED_MESSAGE', `Unsupported bookmark shadow message: ${message.type}`);
        }
    }

    async #shadowSnapshot() {
        return {
            settings: this.shadowCoordinator.getSettings(),
            status: await this.shadowCoordinator.refreshStatus()
        };
    }

    async #handleShadowStatus() {
        return { ok: true, ...(await this.#shadowSnapshot()) };
    }

    async #persistShadowSettings() {
        const settings = this.shadowCoordinator.getSettings();
        await this.chrome.storage.local.set({ bookmarkShadow: settings });
        return settings;
    }

    #isShadowMaintenanceFenced() {
        return this.#shadowMigrationFence || this.shadowCoordinator?.isMaintenanceFenced?.() === true;
    }

    #makeShadowBusyError(message = 'Bookmark Smart Shadow cannot be enabled while legacy bookmark import maintenance is active; retry after migration completes.') {
        const busy = makeCodedError('BOOKMARK_SHADOW_BUSY', message);
        busy.retryable = true;
        return busy;
    }

    async #applyShadowSettingsPartial(partial = {}) {
        const current = this.shadowCoordinator.getSettings();
        const enabledRequested = partial.enabled;
        const otherPartial = { ...partial };
        delete otherPartial.enabled;
        const hasOtherPartial = Object.keys(otherPartial).length > 0;
        // Validate non-enabled fields through the same merge rules before any fence transition or in-memory mutation.
        if (hasOtherPartial) mergeBookmarkShadowSettings(otherPartial, current);

        if (enabledRequested === undefined) {
            if (hasOtherPartial) this.shadowCoordinator.setSettings(otherPartial);
            return this.#persistShadowSettings();
        }

        const nextEnabled = Boolean(enabledRequested);
        if (!nextEnabled) {
            if (hasOtherPartial) this.shadowCoordinator.setSettings(otherPartial);
            // Disabling during an error/paused migration releases the fence and keeps the checkpoint for a later enable.
            await this.#handleShadowDisabledDuringMigration();
            if (nextEnabled !== Boolean(current.enabled)) {
                await this.shadowCoordinator.setEnabled(nextEnabled);
            }
            return this.#persistShadowSettings();
        }

        // Enabling is an admin transition that must fail fast with retryable BOOKMARK_SHADOW_BUSY while any legacy
        // maintenance fence is active. Check before preparing/retrying migration or mutating any field so combined
        // messages leave both coordinator settings and persisted settings untouched.
        if (this.#isShadowMaintenanceFenced() || this.#legacyMigrationTask) {
            throw this.#makeShadowBusyError();
        }

        // Enabling shadow on a profile that booted disabled must inspect legacy migration state first
        // (bounded local reads only). If bookmark migration is needed, fence shadow and run it in the
        // background before initializing the coordinator or scheduling any bookmark flush.
        if (!this.#legacyMigrationChecked && !this.#legacyMigrationSettled) {
            const needsMigration = await this.#prepareLegacyMigrationForEnabledShadow();
            if (this.#isShadowMaintenanceFenced()) throw this.#makeShadowBusyError();
            if (needsMigration) {
                await this.#beginShadowMigrationFence();
                // This transition owns the new fence: apply the requested fields together (including enabled) after
                // the fence exists, without calling setEnabled so coordinator init/flush remain deferred until release.
                this.shadowCoordinator.setSettings({ ...otherPartial, enabled: true });
                if (!this.#legacyMigrationPrepared?.prepareError) {
                    this.#resetLegacyMigrationProgress({
                        phase: 'checking',
                        totalFolders: 0,
                        completedFolders: 0,
                        currentFolderTitle: null,
                        migratedSessions: 0,
                        error: null
                    });
                    this.#startPreparedLegacyMigration();
                }
                return this.#persistShadowSettings();
            }
        } else if (this.#legacyMigrationNeedsRun && !this.#legacyMigrationSettled) {
            // Unsettled migration maintenance always rejects enabling; never restart migration from a settings message.
            throw this.#makeShadowBusyError();
        }

        // All gates passed. Apply non-enabled fields first (setSettings validates/merges), establish bookmark
        // subscriptions when booted disabled, then invoke setEnabled(true) in the required order.
        if (hasOtherPartial) this.shadowCoordinator.setSettings(otherPartial);
        await this.#ensureShadowInitialized();
        if (nextEnabled !== Boolean(current.enabled)) {
            await this.shadowCoordinator.setEnabled(nextEnabled);
        }
        return this.#persistShadowSettings();
    }

    async #handleSetShadowEnabled(message) {
        if (typeof message.enabled !== 'boolean') throw makeCodedError('INVALID_ARGUMENT', 'enabled must be a boolean');
        await this.#applyShadowSettingsPartial({ enabled: message.enabled });
        return { ok: true, ...(await this.#shadowSnapshot()) };
    }

    #collectShadowSettingsPartial(message) {
        const partial = {};
        if (message.settings && typeof message.settings === 'object') Object.assign(partial, message.settings);
        for (const key of [
            'enabled', 'quietDelayMs', 'maxDelayMs', 'batchSize',
            'externalContentImport', 'externalOrderImport', 'externalDeletePolicy',
            'externalLiveChangePolicy', 'importManualBookmarksInManagedFolders'
        ]) {
            if (message[key] !== undefined) partial[key] = message[key];
        }
        if (partial.quietDelayMs !== undefined) {
            const quiet = Number(partial.quietDelayMs);
            if (!Number.isFinite(quiet)) throw makeCodedError('INVALID_SETTING', 'quietDelayMs must be finite');
            partial.quietDelayMs = Math.min(MAX_SHADOW_DELAY_MS, Math.max(MIN_SHADOW_DELAY_MS, Math.round(quiet)));
        }
        if (partial.maxDelayMs !== undefined) {
            const max = Number(partial.maxDelayMs);
            if (!Number.isFinite(max)) throw makeCodedError('INVALID_SETTING', 'maxDelayMs must be finite');
            partial.maxDelayMs = Math.min(MAX_SHADOW_DELAY_MS, Math.max(MIN_SHADOW_DELAY_MS, Math.round(max)));
        }
        if (partial.quietDelayMs !== undefined && partial.maxDelayMs === undefined) {
            const currentMax = this.shadowCoordinator.getSettings().maxDelayMs;
            partial.maxDelayMs = Math.max(partial.quietDelayMs, currentMax);
        } else if (partial.maxDelayMs !== undefined) {
            const quiet = partial.quietDelayMs ?? this.shadowCoordinator.getSettings().quietDelayMs;
            if (partial.maxDelayMs < quiet) partial.maxDelayMs = quiet;
        }
        return partial;
    }

    async #handleSetShadowSettings(message) {
        const partial = this.#collectShadowSettingsPartial(message);
        await this.#applyShadowSettingsPartial(partial);
        const status = await this.shadowCoordinator.refreshStatus();
        if (status.pendingOutboxCount > 0) this.shadowCoordinator.scheduleFlush();
        return { ok: true, settings: this.shadowCoordinator.getSettings(), status };
    }

    async #handleFlushShadow() {
        const result = await this.shadowCoordinator.flushNow();
        return {
            ok: true,
            result: clone(result),
            settings: this.shadowCoordinator.getSettings(),
            status: await this.shadowCoordinator.refreshStatus()
        };
    }

    async #handleListRestoreSources() {
        const discovered = await this.importer.discoverRoot();
        const rootBookmarkId = discovered?.rootId ?? null;
        if (!rootBookmarkId) return { ok: true, rootBookmarkId: null, sources: [] };
        const children = await this.gateway.getChildren(rootBookmarkId);
        const containers = await this.repository.store.readAll('shadowContainers');
        const mappedByBookmark = new Map();
        for (const container of containers) {
            if (container?.bookmarkContainerId && !mappedByBookmark.has(container.bookmarkContainerId)) {
                mappedByBookmark.set(container.bookmarkContainerId, container.containerId);
            }
        }
        const sources = [];
        for (const child of children) {
            if (!child || child.url != null) continue;
            const folderChildren = await this.gateway.getChildren(child.id);
            let mappedSessionId = null;
            const mappedContainerId = mappedByBookmark.get(child.id) ?? null;
            if (mappedContainerId) {
                // shadowContainers.containerId is the session UUID for a root session folder,
                // or a group node's logicalId for a nested group folder. Resolve the owning
                // session only through repository reads, never bookmark folder titles.
                const directSession = await this.repository.getSession(mappedContainerId).catch(() => null);
                if (directSession) mappedSessionId = directSession.sessionId;
                else {
                    const groupNode = await this.repository.getNode(mappedContainerId).catch(() => null);
                    if (groupNode?.sessionId) mappedSessionId = groupNode.sessionId;
                }
            }
            sources.push({
                bookmarkFolderId: child.id,
                title: child.title,
                mappedSessionId,
                childCount: folderChildren.length
            });
        }
        return { ok: true, rootBookmarkId, sources };
    }

    async #handleRestoreSessionFromBookmarks(message) {
        if (message.confirmed !== true) {
            throw makeCodedError('CONFIRMATION_REQUIRED', 'Restoring a session from bookmarks requires confirmed: true');
        }
        const mode = message.mode;
        const bookmarkFolderId = message.bookmarkFolderId;
        if (typeof bookmarkFolderId !== 'string' || bookmarkFolderId.length === 0) {
            throw makeCodedError('INVALID_ARGUMENT', 'bookmarkFolderId must be a non-empty string');
        }
        let result;
        let sessionIds;
        if (mode === 'new-session') {
            const discovered = await this.importer.discoverRoot();
            if (!discovered?.rootId) throw makeCodedError('ROOT_NOT_FOUND', 'InfiniTabs Sessions bookmark root was not found');
            const imported = await this.importer.importInitialFromBookmarks({
                rootBookmarkId: discovered.rootId,
                sessionFolderIds: [bookmarkFolderId],
                forceNewSession: true,
                allowTakeover: false
            });
            const importedList = Array.isArray(imported) ? imported : [];
            if (importedList.length === 0) {
                throw makeCodedError('BOOKMARK_FOLDER_NOT_FOUND', `Bookmark session folder not found: ${bookmarkFolderId}`);
            }
            const first = importedList[0];
            result = { sessionId: first?.sessionId ?? null, imported: importedList };
            sessionIds = importedList.map(entry => entry?.sessionId).filter(Boolean);
        } else if (mode === 'replace-session') {
            const sessionId = await this.#resolveSessionId(message.sessionId);
            result = await this.importer.restoreSession({
                sessionId,
                bookmarkFolderId,
                confirmed: true,
                allowTakeover: false
            });
            sessionIds = [result?.sessionId ?? sessionId].filter(Boolean);
        } else {
            throw makeCodedError('INVALID_MODE', `Unsupported restore mode: ${String(mode)}`);
        }
        // Restore never auto-navigates live tabs; refresh the sidebar session list only.
        await this.eventBridge.notifySessionListChanged();
        const snapshot = await this.#shadowSnapshot();
        return {
            ok: true,
            result,
            sessionIds,
            ...snapshot
        };
    }

    async #handleListConflicts() {
        const rows = await this.repository.store.readAll('shadowConflicts');
        const conflicts = (Array.isArray(rows) ? rows : [])
            .filter(row => row && row.status === 'pending')
            .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
        return { ok: true, conflicts };
    }

    /**
     * Collects bounded conflict-deletion effects before the coordinator mutates IDB:
     * - MRU snapshots for tab conflicts and all live tabs of a deleted session-folder conflict
     * - live native tab IDs for tab and session-folder conflicts so native tabs can be closed only
     *   after resolveConflict succeeds
     * Already-resolved conflicts collect nothing, and group/folder conflicts preserve surviving
     * child tabs in parent containers so their nodes, live links and native tabs stay open.
     */
    async #collectConflictResolutionDetails(conflict) {
        const nativeTabIds = new Set();
        const mruSnapshots = [];
        let deletedSessionId = null;
        if (!conflict || typeof conflict !== 'object' || conflict.status === 'resolved') {
            return { nativeTabIds, mruSnapshots, deletedSessionId };
        }
        if (conflict.type === 'session-folder') {
            deletedSessionId = typeof conflict.logicalId === 'string' && conflict.logicalId.length > 0
                ? conflict.logicalId
                : null;
            if (deletedSessionId) {
                // Source node/live-link state is already committed; only live link metadata needs bounded capture before deleteSession.
                const liveLinks = await this.#collectSessionLiveLinks(deletedSessionId);
                for (const link of liveLinks) {
                    if (!Number.isSafeInteger(link.nativeTabId)) continue;
                    nativeTabIds.add(link.nativeTabId);
                    const logicalId = typeof link.logicalId === 'string' && link.logicalId.length > 0 ? link.logicalId : null;
                    let node = null;
                    if (logicalId) node = await this.repository.getNode(logicalId).catch(() => null);
                    if (node && node.kind && node.kind !== 'tab') continue;
                    const snapshotLogicalId = node?.logicalId ?? logicalId;
                    if (!snapshotLogicalId) continue;
                    mruSnapshots.push({
                        logicalId: snapshotLogicalId,
                        title: node?.title ?? link.lastKnownTitle ?? link.lastKnownUrl ?? '',
                        url: node?.url ?? link.lastKnownUrl ?? '',
                        sessionId: deletedSessionId
                    });
                }
            }
            return { nativeTabIds, mruSnapshots, deletedSessionId };
        }
        const logicalId = typeof conflict.logicalId === 'string' && conflict.logicalId.length > 0
            ? conflict.logicalId
            : null;
        if (!logicalId) return { nativeTabIds, mruSnapshots, deletedSessionId };
        const node = await this.repository.getNode(logicalId).catch(() => null);
        if (!node) return { nativeTabIds, mruSnapshots, deletedSessionId };
        if (node.kind === 'tab') {
            mruSnapshots.push({
                logicalId: node.logicalId,
                title: node.title,
                url: node.url,
                sessionId: node.sessionId
            });
            await this.#addLogicalNativeTabIds(node.logicalId, nativeTabIds);
        }
        // Folder/group conflicts delete only the group container; deleteNodes preserves children in
        // the parent container, so descendant child tabs are not captured or closed here.
        return { nativeTabIds, mruSnapshots, deletedSessionId };
    }

    async #addLogicalNativeTabIds(logicalId, target) {
        if (!logicalId) return;
        const liveView = this.repository.liveByLogicalId;
        if (liveView && typeof liveView.get === 'function') {
            const liveSet = liveView.get(logicalId);
            if (liveSet) {
                for (const nativeTabId of liveSet) {
                    if (Number.isSafeInteger(nativeTabId)) target.add(nativeTabId);
                }
            }
            return;
        }
        try {
            const links = await this.repository.getLiveLinksForLogical(logicalId);
            for (const link of Array.isArray(links) ? links : []) {
                if (Number.isSafeInteger(link?.nativeTabId)) target.add(link.nativeTabId);
            }
        } catch { /* Native tab cleanup remains best effort after a successful conflict resolution. */ }
    }

    /**
     * Collects the live links belonging to one session in O(M live tabs) without scanning all
     * session nodes. Repository live-map lookups are primary (including links for unbound windows),
     * with bounded store-index and window-binding fallbacks for reduced test mocks.
     */
    async #collectSessionLiveLinks(sessionId) {
        const links = [];
        const seenNativeIds = new Set();
        const addRow = row => {
            if (!row || typeof row !== 'object') return;
            const nativeTabId = row.nativeTabId;
            if (!Number.isSafeInteger(nativeTabId) || seenNativeIds.has(nativeTabId)) return;
            if (row.sessionId !== undefined && row.sessionId !== null && String(row.sessionId) !== String(sessionId)) return;
            seenNativeIds.add(nativeTabId);
            links.push(row);
        };
        if (typeof this.repository.getLiveLogicalIdsForSession === 'function') {
            let logicalIds = new Set();
            try {
                logicalIds = await this.repository.getLiveLogicalIdsForSession(sessionId);
            } catch {
                logicalIds = new Set();
            }
            if (typeof this.repository.getLiveLinksForLogical === 'function') {
                for (const logicalId of logicalIds) {
                    try {
                        const rows = await this.repository.getLiveLinksForLogical(logicalId);
                        for (const row of Array.isArray(rows) ? rows : []) addRow(row);
                    } catch { /* Continue with other links / bounded fallbacks. */ }
                }
            }
        }
        if (links.length === 0) {
            try {
                const rows = await this.repository.store?.getAllByIndex?.('liveLinks', 'bySessionId', sessionId);
                for (const row of Array.isArray(rows) ? rows : []) addRow(row);
            } catch { /* Fall through to bound-window fallback. */ }
        }
        if (links.length === 0 && typeof this.repository.getLiveLinksForWindow === 'function') {
            const map = this.sessionService?.windowToSession;
            if (map && typeof map === 'object') {
                for (const [key, value] of Object.entries(map)) {
                    if (String(value) !== String(sessionId)) continue;
                    const windowId = Number(key);
                    if (!Number.isSafeInteger(windowId)) continue;
                    try {
                        const rows = await this.repository.getLiveLinksForWindow(windowId);
                        for (const row of Array.isArray(rows) ? rows : []) addRow(row);
                    } catch { /* Bounded window fallback is best effort. */ }
                }
            }
        }
        return links;
    }

    #shouldPreserveNativeTab(tab, tabId) {
        const id = tab?.id ?? tabId;
        if (this.sessionService?.isProtectedBridgeTab?.(id)) return true;
        if (this.liveSync?.isProtectedTabId?.(id)) return true;
        if (tab && typeof tab === 'object') {
            if (this.liveSync?.isInternalTab?.(tab) === true) return true;
            if (this.mru?.isInternalTab?.(tab) === true) return true;
            if (this.mru?.isWorkspaceBridgeTab?.(tab) === true) return true;
        }
        return false;
    }

    async #closeCapturedNativeTabs(nativeTabIds) {
        const ids = [...new Set([...(nativeTabIds ?? [])].filter(id => Number.isSafeInteger(id)))];
        if (ids.length === 0) return;
        const closeIds = [];
        for (const id of ids) {
            let tab = { id };
            if (typeof this.chrome.tabs?.get === 'function') {
                try {
                    tab = await this.chrome.tabs.get(id);
                } catch {
                    // The native tab already vanished; nothing left to close.
                    continue;
                }
            }
            if (!tab || typeof tab !== 'object') tab = { id };
            if (this.#shouldPreserveNativeTab(tab, id)) continue;
            closeIds.push(id);
        }
        if (closeIds.length === 0) return;
        try {
            await this.chrome.tabs.remove(closeIds);
        } catch (error) {
            this.logger.warn('[InfiniTabs] Failed to close native tabs for resolved bookmark conflict', closeIds, error);
        }
    }

    /** Capture MRU recovery snapshots best-effort; recovery failures must not abort conflict resolution. */
    async #captureConflictDeletionSnapshots(snapshots) {
        if (!Array.isArray(snapshots) || snapshots.length === 0) return [];
        try {
            const captured = await this.mru.captureLogicalDeletion?.(snapshots);
            return Array.isArray(captured) ? captured : [];
        } catch (error) {
            this.logger.warn('[InfiniTabs] Failed to capture MRU deletion snapshots before bookmark conflict resolution', error);
            return [];
        }
    }

    /** Removes recovery records captured by an attempted conflict resolution that the coordinator rejected as fenced. */
    async #discardCapturedRecoveryRecords(records) {
        if (!Array.isArray(records) || records.length === 0) return;
        try {
            if (typeof this.mru?.discardCapturedRecoveryEntries === 'function') {
                await this.mru.discardCapturedRecoveryEntries(records);
                return;
            }
        } catch (error) {
            this.logger.warn('[InfiniTabs] Failed to discard rolled-back MRU deletion snapshots', error);
        }
        const recoveryStore = this.mru?.recoveryStore;
        if (!recoveryStore || typeof recoveryStore.remove !== 'function') return;
        for (const record of records) {
            const recoveryId = record?.recoveryId;
            if (typeof recoveryId !== 'string' || recoveryId.length === 0) continue;
            try {
                await recoveryStore.remove(recoveryId);
            } catch (error) {
                this.logger.warn('[InfiniTabs] Failed to remove rolled-back MRU deletion snapshot', error);
            }
        }
    }

    /** Filters one deleted session out of a workspace snapshot, updating bounded window/session counters. */
    #pruneDeletedSessionFromWorkspaceSnapshot(sessionId, snapshot) {
        if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.sessions)) {
            return { changed: false, value: snapshot };
        }
        const sessions = snapshot.sessions.filter(entry => String(entry?.sessionId ?? '') !== String(sessionId));
        if (sessions.length === snapshot.sessions.length) return { changed: false, value: snapshot };
        if (sessions.length === 0) return { changed: true, value: null };
        const updated = clone(snapshot);
        updated.sessions = clone(sessions);
        updated.windowCount = sessions.length;
        updated.sessionCount = sessions.length;
        return { changed: true, value: updated };
    }

    /** Prunes deleted-session references from a workspace snapshot array, dropping snapshots left empty. */
    #pruneDeletedSessionFromWorkspaceArray(sessionId, snapshots) {
        if (!Array.isArray(snapshots)) return { changed: false, value: snapshots };
        const next = [];
        let changed = false;
        for (const snapshot of snapshots) {
            const result = this.#pruneDeletedSessionFromWorkspaceSnapshot(sessionId, snapshot);
            if (result.changed) changed = true;
            if (result.value !== null) next.push(result.value);
        }
        return changed ? { changed: true, value: next } : { changed: false, value: snapshots };
    }

    async #clearDeletedSessionBindings(sessionId) {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return;
        const clearedWindowIds = [];
        // Runs on the same serialized SessionService state queue as live bindings and guarded legacy migration updates,
        // so pruning a deleted session can never be overwritten by a stale migration draft (or erase concurrent edits).
        const applyPrune = draft => {
            const changedKeys = [];
            const map = draft.windowToSession && typeof draft.windowToSession === 'object' ? draft.windowToSession : null;
            if (map) {
                let mapChanged = false;
                for (const [key, value] of Object.entries(map)) {
                    if (String(value) !== String(sessionId)) continue;
                    delete map[key];
                    mapChanged = true;
                    const numeric = Number(key);
                    clearedWindowIds.push(Number.isSafeInteger(numeric) ? numeric : key);
                }
                if (mapChanged) changedKeys.push('windowToSession');
            }
            const history = this.#pruneDeletedSessionFromWorkspaceArray(sessionId, draft.workspaceHistory);
            if (history.changed) {
                draft.workspaceHistory = history.value;
                changedKeys.push('workspaceHistory');
            }
            const favorites = this.#pruneDeletedSessionFromWorkspaceArray(sessionId, draft.favoriteWorkspaces);
            if (favorites.changed) {
                draft.favoriteWorkspaces = favorites.value;
                changedKeys.push('favoriteWorkspaces');
            }
            const lastKnown = this.#pruneDeletedSessionFromWorkspaceSnapshot(sessionId, draft.lastKnownWorkspace);
            if (lastKnown.changed) {
                draft.lastKnownWorkspace = lastKnown.value;
                changedKeys.push('lastKnownWorkspace');
            }
            return { changedKeys };
        };
        if (this.sessionService && typeof this.sessionService.mutatePersistedState === 'function') {
            try {
                await this.sessionService.mutatePersistedState(draft => applyPrune(draft));
            } catch (error) {
                this.logger.warn('[InfiniTabs] Failed to persist cleared deleted-session bindings/workspaces', error);
            }
        } else if (this.sessionService) {
            // Fallback for injected SessionService doubles without the serialized state mutation API.
            const updates = {};
            const draft = {
                windowToSession: { ...(this.sessionService.windowToSession ?? {}) },
                workspaceHistory: this.sessionService.workspaceHistory,
                favoriteWorkspaces: this.sessionService.favoriteWorkspaces,
                lastKnownWorkspace: this.sessionService.lastKnownWorkspace
            };
            const result = applyPrune(draft);
            if (result.changedKeys.includes('windowToSession')) {
                this.sessionService.windowToSession = draft.windowToSession;
                updates.windowToSession = { ...draft.windowToSession };
            }
            if (result.changedKeys.includes('workspaceHistory')) {
                this.sessionService.workspaceHistory = draft.workspaceHistory;
                updates.workspaceHistory = clone(draft.workspaceHistory);
            }
            if (result.changedKeys.includes('favoriteWorkspaces')) {
                this.sessionService.favoriteWorkspaces = draft.favoriteWorkspaces;
                updates.favoriteWorkspaces = clone(draft.favoriteWorkspaces);
            }
            if (result.changedKeys.includes('lastKnownWorkspace')) {
                this.sessionService.lastKnownWorkspace = draft.lastKnownWorkspace;
                updates.lastKnownWorkspace = clone(draft.lastKnownWorkspace);
            }
            if (Object.keys(updates).length > 0) {
                try {
                    const persist = this.sessionService?.storage?.set
                        ? this.sessionService.storage.set.bind(this.sessionService.storage)
                        : this.chrome.storage?.local?.set?.bind(this.chrome.storage.local);
                    await persist?.(updates);
                } catch (error) {
                    this.logger.warn('[InfiniTabs] Failed to persist cleared deleted-session bindings/workspaces', error);
                }
            }
        }
        try {
            await this.eventBridge?.notifySessionListChanged?.();
        } catch (error) {
            this.logger.warn('[InfiniTabs] Failed to notify session list after deleting conflicted session', error);
        }
        for (const windowId of clearedWindowIds) {
            try {
                await this.eventBridge?.sessionBound?.(windowId, sessionId);
            } catch (error) {
                this.logger.warn('[InfiniTabs] Failed to notify cleared window session meta', windowId, error);
            }
        }
    }

    async #handleResolveConflict(message) {
        if (typeof message.conflictId !== 'string' || message.conflictId.length === 0) {
            throw makeCodedError('INVALID_ARGUMENT', 'conflictId must be a non-empty string');
        }
        if (typeof message.choice !== 'string' || message.choice.length === 0) {
            throw makeCodedError('INVALID_ARGUMENT', 'choice must be a non-empty string');
        }
        const conflictBusyMessage = 'Bookmark conflict resolution is temporarily unavailable while legacy bookmark import is pending; retry after migration completes or disable Smart Bookmark Shadow.';
        // Fenced conflict resolution must fail before reading/capturing recovery snapshots; checking again around the
        // async capture below also covers a fence that begins while capture is in flight.
        if (this.#isShadowMaintenanceFenced()) throw this.#makeShadowBusyError(conflictBusyMessage);
        const deletingLogical = message.choice === 'delete-logical' && message.confirmed === true;
        let details = null;
        let capturedRecoveryRecords = [];
        if (deletingLogical) {
            // Read conflict metadata and capture MRU snapshots/native tab effects before the coordinator
            // durably deletes logical nodes or the whole session. Unconfirmed delete-logical skips this
            // and is rejected by the coordinator without closing native tabs.
            const conflict = await this.repository.store.read('shadowConflicts', message.conflictId);
            details = await this.#collectConflictResolutionDetails(conflict);
            if (conflict?.status !== 'resolved') {
                if (this.#isShadowMaintenanceFenced()) throw this.#makeShadowBusyError(conflictBusyMessage);
                capturedRecoveryRecords = await this.#captureConflictDeletionSnapshots(details.mruSnapshots);
            }
        }
        let result;
        try {
            result = await this.shadowCoordinator.resolveConflict(message.conflictId, message.choice, {
                confirmed: message.confirmed === true
            });
        } catch (error) {
            if (error?.code === 'BOOKMARK_SHADOW_BUSY') {
                // The coordinator rejected before any logical mutation; undo recovery rows persisted during a racing capture.
                await this.#discardCapturedRecoveryRecords(capturedRecoveryRecords);
            }
            throw error;
        }
        if (deletingLogical && result?.alreadyResolved !== true) {
            await this.#closeCapturedNativeTabs(details.nativeTabIds);
            if (details.deletedSessionId) await this.#clearDeletedSessionBindings(details.deletedSessionId);
        }
        const snapshot = await this.#shadowSnapshot();
        return { ok: true, result, ...snapshot };
    }
}

export default BackgroundRuntime;

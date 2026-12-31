// sidebar.js
import { MruClient, MruView } from './mru/view.js';
import { TabRow } from './ui/tab-row.js';
import { TabDisplaySettings } from './ui/tab-display-settings.js';

// Keep the sidebar runtime on the bounded logical protocol:
// - rows come from SidebarSessionView (paginated GET_CONTAINER_PAGE + LOGICAL_NODES_CHANGED)
// - legacy full-session push payloads are never rendered or diffed
// - the DOM row set stays bounded by visible rows + overscan through VirtualTabsRenderer.
const sessionSelector = document.getElementById('session-selector');
const renameSessionBtn = document.getElementById('rename-session-btn');
const newSessionBtn = document.getElementById('new-session-btn');
const newSessionDialog = document.getElementById('new-session-dialog');
const refreshSessionsBtn = document.getElementById('refresh-sessions');
const unmountOthersBtn = document.getElementById('unmount-others-btn');
const showLiveOnlyBtn = document.getElementById('show-live-only-btn');
const recentTabsBtn = document.getElementById('recent-tabs-btn');
const openSwitcherBtn = document.getElementById('open-switcher-btn');
const addNewTabBtn = document.getElementById('add-new-tab-btn');
const themeToggleBtn = document.getElementById('theme-toggle-btn');
const settingsBtn = document.getElementById('settings-btn');
const tabsContainer = document.getElementById('tabs-container');
const tabsVirtualSpacer = document.getElementById('tabs-virtual-spacer');
const tabsVirtualWindow = document.getElementById('tabs-virtual-window');
const tabsEmptyState = document.getElementById('tabs-empty-state');
const legacyImportStatusEl = document.getElementById('legacy-import-status');
const legacyImportStatusTextEl = document.getElementById('legacy-import-status-text');
const legacyImportStatusDetailEl = document.getElementById('legacy-import-status-detail');
const legacyImportStatusProgressEl = document.getElementById('legacy-import-status-progress');
const legacyImportStatusRetryEl = document.getElementById('legacy-import-status-retry');

// Search Elements
const searchInput = document.getElementById('search-input');
const searchClearBtn = document.getElementById('search-clear');
const searchPrevBtn = document.getElementById('search-prev');
const searchNextBtn = document.getElementById('search-next');
const locateCurrentBtn = document.getElementById('locate-current');

// Workspace Elements
const pastWorkspacesSelector = document.getElementById('past-workspaces-selector');
const reloadWorkspaceBtn = document.getElementById('reload-workspace-btn');
const favoriteWorkspaceBtn = document.getElementById('favorite-workspace-btn');
const crashRecoveryContainer = document.getElementById('crash-recovery-container');
const crashRestoreBtn = document.getElementById('crash-restore-btn');
const crashDismissBtn = document.getElementById('crash-dismiss-btn');

// Crash Popup Elements
const crashPopup = document.getElementById('crash-popup');
const crashPopupClose = document.getElementById('crash-popup-close');
const crashPopupRestoreBtn = document.getElementById('crash-popup-restore-btn');
const crashPopupNoBtn = document.getElementById('crash-popup-no-btn');

// currentSession intentionally holds compact metadata only; logical tab rows live in the bounded SidebarSessionView.
let currentSession = null;
let currentWindowId = null;
let isDarkMode = false;
let currentMatches = [];
let currentMatchIndex = -1;
let showLiveOnly = false;
let recentActive = false;
let mruAvailable = true;
let recentView = null;
let view = null;
let tabsRenderer = null;
let serverMatches = [];
let serverMatchIndex = -1;
let lastServerSearchQuery = '';
let lastServerSearchToken = null;
let legacyImportStatusView = null;
let legacyImportStatusToken = 0;
// Mutating sidebar actions whose reply triggers a cheap worker sync-token check (no reconcile on match).
const SYNC_CHECK_ACTION_TYPES = new Set([
    'ADD_NEW_TAB',
    'UNMOUNT_LOGICAL_TAB',
    'UNMOUNT_ALL_EXCEPT',
    'DELETE_LOGICAL_TAB',
    'FOCUS_OR_MOUNT_TAB',
    'MOVE_LOGICAL_TABS',
    'DELETE_LOGICAL_GROUP',
    'DELETE_MOUNTED_TABS_IN_GROUP',
    'CREATE_LOGICAL_GROUP',
    'CREATE_GROUP',
    'UPDATE_LOGICAL_GROUP',
    'UPDATE_GROUP_META',
    'CREATE_EMPTY_SESSION',
    'SWITCH_SESSION',
    'RENAME_SESSION',
    'RESTORE_SESSION_FROM_BOOKMARKS',
    'RESOLVE_BOOKMARK_CONFLICT'
]);
const mruClient = new MruClient(chrome);
const tabDisplay = new TabDisplaySettings({ chrome, onChange: mode => {
    document.body.dataset.tabDisplay = mode;
    view?.refreshRendering();
} });
document.body.dataset.tabDisplay = tabDisplay.mode;
window.addEventListener('pagehide', () => {
    tabDisplay.dispose();
    legacyImportStatusView?.dispose?.();
    view?.dispose();
});

// Selection & Drag State
let selectedLogicalIds = new Set();
let lastSelectedLogicalId = null; // For shift-click range
let draggedLogicalIds = [];
let dragStartTime = 0;
let ignoreNextAutoScroll = false;

// Quick-drag timing threshold
const QUICK_DRAG_THRESHOLD_MS = 500;

// Group Collapse State (mirrored into SidebarSessionView so the bounded flattened window collapses without DOM surgery)
let collapsedGroups = new Set();

// --- Runtime transport ---

/**
 * Routes every sidebar runtime request through one seam so isolated Chromium tests can supply a
 * deterministic responder backed by the real IndexedDB repository without changing production code.
 */
function getRuntimeTransport() {
    const injected = globalThis.__INFINITABS_SIDEBAR_TRANSPORT__;
    if (injected) {
        if (typeof injected === 'function') return injected;
        if (typeof injected.sendMessage === 'function') return message => injected.sendMessage(message);
    }
    return message => chrome.runtime.sendMessage(message);
}

function sendSidebarMessage(message) {
    // Invoke synchronously so legacy VM harnesses observe a sendMessage call immediately, then normalize to a promise.
    let request;
    try {
        request = Promise.resolve(getRuntimeTransport()(message));
    } catch (error) {
        return Promise.reject(error);
    }
    if (message && typeof message === 'object' && SYNC_CHECK_ACTION_TYPES.has(message.type)) {
        // Action replies are a cheap sync checkpoint: a matching token does zero reads; a lost delta reconciles visibly.
        return request.then(response => {
            void view?.checkSync?.({ reason: 'action-reply' }).catch(() => {});
            return response;
        });
    }
    return request;
}

// --- Initialization ---

async function init() {
    await tabDisplay.ready();
    // Get current window
    const window = await chrome.windows.getCurrent();
    currentWindowId = window.id;
    mruAvailable = !window.incognito;
    recentTabsBtn.disabled = !mruAvailable;
    openSwitcherBtn.disabled = !mruAvailable;
    recentTabsBtn.addEventListener('click', toggleRecentView);
    openSwitcherBtn.addEventListener('click', () => {
        mruClient.request({ type: 'MRU_OPEN', sourceWindowId: currentWindowId }).catch(error => console.error('Failed to open MRU:', error));
    });

    // Setup Listeners
    renameSessionBtn.addEventListener('click', onRenameSession);
    newSessionBtn.addEventListener('click', onCreateEmptySession);
    refreshSessionsBtn.addEventListener('click', loadSessionsList);
    sessionSelector.addEventListener('change', onSessionSwitch);
    unmountOthersBtn.addEventListener('click', onUnmountOthers);
    showLiveOnlyBtn.addEventListener('click', onShowLiveOnlyToggle);
    addNewTabBtn.addEventListener('click', onAddNewTab);
    themeToggleBtn.addEventListener('click', toggleTheme);
    settingsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());

    // Search Listeners
    searchInput.addEventListener('input', onSearchInputChanged);
    searchInput.parentElement.addEventListener('input', updateSearchClearButton);
    searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            clearSearch();
            syncMainSearchToView();
        }
    });
    searchClearBtn.addEventListener('click', () => {
        clearSearch();
        syncMainSearchToView();
    });
    searchPrevBtn.addEventListener('click', () => navigateSearchWithView(-1));
    searchNextBtn.addEventListener('click', () => navigateSearchWithView(1));
    locateCurrentBtn.addEventListener('click', scrollToActiveTab);
    document.addEventListener('keydown', onKeyDown);

    // Workspace Listeners
    reloadWorkspaceBtn.addEventListener('click', onReloadWorkspace);
    favoriteWorkspaceBtn.addEventListener('click', onFavoriteWorkspace);
    crashRestoreBtn.addEventListener('click', onCrashRestore);
    crashDismissBtn.addEventListener('click', onCrashDismiss);

    // Crash Popup Listeners
    crashPopupRestoreBtn.addEventListener('click', onCrashRestore);
    crashPopupClose.addEventListener('click', onCrashPopupClose);
    crashPopupNoBtn.addEventListener('click', onCrashPopupClose);

    // Build the incremental view and bounded DOM renderer after window/metadata resolution.
    await buildSessionView();

    chrome.runtime.onMessage.addListener(onMessage);
    await setupLegacyImportStatus();

    // Load Theme & Migrate Old Key
    const oldTheme = localStorage.getItem('lazyTabsTheme');
    if (oldTheme) {
        localStorage.setItem('infiniTabsTheme', oldTheme);
        localStorage.removeItem('lazyTabsTheme');
    }

    const stored = localStorage.getItem('infiniTabsTheme');
    if (stored === 'dark') {
        setTheme(true);
    } else {
        setTheme(false);
    }

    // Initial Data Load
    await loadSessionsList();
    await refreshCurrentSession();
    newSessionBtn.disabled = false;
    if (mruAvailable) await syncMruFilter();
    await loadPastWorkspaces();
    await checkCrashStatus();
    chrome.storage.local.get({ activeTabBg: '', selectedTabBg: '' }, (items) => {
        applyUserColors(items.activeTabBg, items.selectedTabBg);
    });

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local') {
            if (changes.activeTabBg || changes.selectedTabBg) {
                applyUserColors(
                    changes.activeTabBg ? changes.activeTabBg.newValue : undefined,
                    changes.selectedTabBg ? changes.selectedTabBg.newValue : undefined
                );
            }
        }
    });

    // Top-level tabs logic
    const topLevelTabs = document.querySelectorAll('.top-level-tab');
    const tabContents = document.querySelectorAll('.tab-content');

    topLevelTabs.forEach(tab => {
        tab.addEventListener('click', () => {
            // Remove active class from all tabs
            topLevelTabs.forEach(t => t.classList.remove('active'));
            // Add active class to clicked tab
            tab.classList.add('active');

            // Hide all contents
            tabContents.forEach(c => c.classList.remove('active'));
            // Show target content
            const targetId = tab.dataset.tab + '-content';
            document.getElementById(targetId).classList.add('active');
        });
    });
}

async function buildSessionView() {
    // Dynamic import keeps the pure view module out of legacy VM harnesses that evaluate sidebar.js without imports.
    const { SidebarSessionView } = await import('./sidebar-session-view.js');
    const rootStyles = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
    const listPaddingY = Number.parseFloat(rootStyles?.getPropertyValue('--tabs-list-padding-y') ?? '') || 10;
    tabsRenderer = new VirtualTabsRenderer({
        document,
        viewport: tabsContainer,
        spacer: tabsVirtualSpacer,
        windowEl: tabsVirtualWindow,
        emptyEl: tabsEmptyState,
        chrome
    });
    view = new SidebarSessionView({
        sendMessage: sendSidebarMessage,
        windowId: currentWindowId,
        renderer: tabsRenderer,
        pageSize: 100,
        maxCachedItems: 2000,
        overscan: 20,
        rowHeight: 32,
        listPaddingTop: listPaddingY,
        listPaddingBottom: listPaddingY,
        onMetaUpdated: meta => onSessionMetaUpdated(meta),
        onSearchUpdated: payload => onServerSearchUpdated(payload),
        onError: error => console.warn('[InfiniTabs] Sidebar view error:', error?.message ?? error),
        isVisible: () => (typeof document === 'undefined' || document.visibilityState !== 'hidden')
    });
    tabsRenderer.view = view;
    // Isolated Chromium tests inject a transport; expose read-only view diagnostics only under that seam.
    if (globalThis.__INFINITABS_SIDEBAR_TRANSPORT__) globalThis.__sidebarTestView = view;
    view.setLiveOnly(showLiveOnly);

    // Scroll rendering is throttled to at most one rAF per frame; cursor page loads are initiated by the view.
    let scrollFrame = null;
    tabsContainer.addEventListener('scroll', () => {
        if (scrollFrame !== null) return;
        scrollFrame = requestAnimationFrame(() => {
            scrollFrame = null;
            view?.handleViewportScroll();
        });
    }, { passive: true });
    window.addEventListener('resize', () => {
        view?.refreshRendering();
    });
    // Focus/visibility/page-show are cheap token checkpoints; hidden views do zero work.
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void view?.checkSync?.({ reason: 'visibility' }).catch(() => {});
    });
    window.addEventListener('focus', () => {
        void view?.checkSync?.({ reason: 'focus' }).catch(() => {});
    });
    window.addEventListener('pageshow', () => {
        void view?.checkSync?.({ reason: 'pageshow' }).catch(() => {});
    });
}

// --- Logic ---

async function setupLegacyImportStatus() {
    if (!legacyImportStatusEl || !legacyImportStatusTextEl) return;
    try {
        const { LegacyImportStatusView } = await import('./legacy-import-status-view.js');
        legacyImportStatusView = new LegacyImportStatusView({
            root: legacyImportStatusEl,
            text: legacyImportStatusTextEl,
            detail: legacyImportStatusDetailEl,
            progress: legacyImportStatusProgressEl,
            retryButton: legacyImportStatusRetryEl,
            onRetry: retryLegacyMigration
        });
    } catch (error) {
        console.warn('[InfiniTabs] Legacy import status view unavailable:', error?.message ?? error);
        return;
    }
    void refreshLegacyImportStatus();
}

async function refreshLegacyImportStatus() {
    if (!legacyImportStatusView) return;
    const token = ++legacyImportStatusToken;
    const response = await sendSidebarMessage({ type: 'GET_LEGACY_MIGRATION_STATUS' }).catch(() => null);
    if (token !== legacyImportStatusToken) return;
    const status = response?.status ?? response;
    if (status && typeof status === 'object' && 'phase' in status) legacyImportStatusView.apply(status);
}

function onLegacyImportStatusChanged(status) {
    if (!legacyImportStatusView || !status || typeof status !== 'object') return;
    // Invalidate an older in-flight GET response so a stale snapshot cannot overwrite a newer broadcast.
    legacyImportStatusToken += 1;
    legacyImportStatusView.apply(status);
}

async function retryLegacyMigration() {
    const response = await sendSidebarMessage({ type: 'RETRY_LEGACY_MIGRATION' }).catch(error => ({
        ok: false,
        error: error?.message ?? String(error)
    }));
    if (response?.status) {
        onLegacyImportStatusChanged(response.status);
    } else if (response?.error && legacyImportStatusView) {
        legacyImportStatusView.apply({
            ...(legacyImportStatusView.getStatus?.() ?? {}),
            phase: 'error',
            error: response.error
        });
    }
}

function setTheme(dark) {
    isDarkMode = dark;
    if (dark) {
        document.body.classList.add('dark-mode');
        themeToggleBtn.textContent = "🌙"; // Moon
    } else {
        document.body.classList.remove('dark-mode');
        themeToggleBtn.textContent = "☀"; // Sun
    }
    localStorage.setItem('infiniTabsTheme', dark ? 'dark' : 'light');
}

function toggleTheme() {
    setTheme(!isDarkMode);
}

function applyUserColors(activeBg, selectedBg) {
    if (activeBg !== undefined) applyColorVar('--active-bg', activeBg);
    if (selectedBg !== undefined) applyColorVar('--selected-bg', selectedBg);
}

function applyColorVar(varName, value) {
    const v = (value || '').trim();
    if (v && CSS.supports('color', v)) {
        document.body.style.setProperty(varName, v);
    } else {
        document.body.style.removeProperty(varName);
    }
}

function normalizeSessionSummaries(sessions) {
    return (Array.isArray(sessions) ? sessions : []).map(s => ({
        sessionId: s.sessionId ?? s.id,
        name: s.name ?? '',
        lastActiveLogicalId: s.lastActiveLogicalId ?? null,
        logicalTabCount: Number.isSafeInteger(s.logicalTabCount) ? s.logicalTabCount : (Number.isSafeInteger(s.count) ? s.count : 0)
    })).filter(s => s.sessionId);
}

function renderSessionsList(sessions) {
    sessionSelector.innerHTML = '<option value="" disabled>Select Session...</option>';
    sessions.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s.sessionId;
        opt.textContent = s.name;
        sessionSelector.appendChild(opt);
    });

    // If we have a current session, select it
    if (currentSession?.sessionId) {
        const exists = Array.from(sessionSelector.options || []).some(opt => opt.value === currentSession.sessionId);
        if (exists || sessionSelector.querySelector?.(`option[value="${currentSession.sessionId}"]`)) {
            sessionSelector.value = currentSession.sessionId;
        }
    }
}

function extractSessionSummaries(response) {
    if (Array.isArray(response)) return response;
    if (Array.isArray(response?.sessions)) return response.sessions;
    return null;
}

async function loadSessionsList() {
    let response = await sendSidebarMessage({ type: 'GET_SESSIONS_LIST' }).catch((err) => {
        console.error('Failed to get session list', err);
        return null;
    });
    let sessions = extractSessionSummaries(response);
    if (!sessions) {
        // Transitional compatibility while a background worker only implements the legacy name.
        response = await sendSidebarMessage({ type: 'GET_SESSION_LIST' }).catch((err) => {
            console.error('Failed to get session list', err);
            return null;
        });
        sessions = extractSessionSummaries(response) ?? [];
    }
    renderSessionsList(normalizeSessionSummaries(sessions));
}

function updateSessionSelectorForCurrentSession() {
    if (!currentSession?.sessionId) return;
    if (sessionSelector.value === currentSession.sessionId) return;
    const opt = sessionSelector.querySelector?.(`option[value="${currentSession.sessionId}"]`);
    if (opt) {
        sessionSelector.value = currentSession.sessionId;
    } else {
        // The bound session may not be in the last list yet (for example a fresh empty session).
        loadSessionsList().then(() => {
            if (currentSession?.sessionId) sessionSelector.value = currentSession.sessionId;
        });
    }
}

function syncCurrentSessionMeta(meta) {
    if (!meta) {
        currentSession = null;
        if (sessionSelector && sessionSelector.value) sessionSelector.value = '';
        return;
    }
    currentSession = {
        sessionId: meta.sessionId,
        name: meta.name ?? '',
        lastActiveLogicalId: meta.lastActiveLogicalId ?? null,
        logicalTabCount: Number.isSafeInteger(meta.logicalTabCount) ? meta.logicalTabCount : 0,
        rootItemCount: Number.isSafeInteger(meta.rootItemCount) ? meta.rootItemCount : 0
    };
    updateSessionSelectorForCurrentSession();
}

function onSessionMetaUpdated(meta) {
    syncCurrentSessionMeta(meta);
}

async function refreshCurrentSession({ sessionId = null } = {}) {
    if (!view) return;
    const meta = await view.loadInitial(sessionId ? { sessionId } : {});
    syncCurrentSessionMeta(meta ?? view.getMeta());
    if (!meta) {
        currentSession = null;
        if (sessionSelector.value) sessionSelector.value = '';
        return;
    }
    if (sessionSelector.value !== meta.sessionId) {
        updateSessionSelectorForCurrentSession();
    }
    const activeId = view.getActiveLogicalId();
    if (activeId) {
        void revealLogicalIdRow(activeId, { contextRows: 2, block: 'start', expandCollapsed: false });
    }
}

async function onSessionSwitch(e) {
    const newSessionId = e.target.value;
    if (!newSessionId) return;

    const response = await sendSidebarMessage({
        type: "SWITCH_SESSION",
        windowId: currentWindowId,
        sessionId: newSessionId
    }).catch((err) => {
        console.error("Failed to switch session", err);
        return null;
    });
    if (response?.error) {
        alert("Failed to switch session. Please try again.");
        return;
    }

    // The background binds the window and replies; reload bounded metadata/pages for the new session.
    await refreshCurrentSession({ sessionId: newSessionId });
}

async function onRenameSession() {
    if (!currentSession) {
        alert("No session selected.");
        return;
    }

    const newName = prompt("Enter new session name:", currentSession.name);
    if (newName && newName.trim() !== "" && newName !== currentSession.name) {
        try {
            const trimmed = newName.trim();
            // `name` follows the pinned Wave 3 contract; `newName` keeps compatibility with the legacy handler.
            const response = await sendSidebarMessage({
                type: "RENAME_SESSION",
                sessionId: currentSession.sessionId,
                name: trimmed,
                newName: trimmed
            });
            if (response?.error) {
                alert("Failed to rename session: " + response.error);
                return;
            }
            // Optimistically reflect the name if the repository delta has not arrived yet; the delta reconciles it.
            syncCurrentSessionMeta({ ...currentSession, name: trimmed });
            await loadSessionsList();
        } catch (err) {
            console.error("Failed to rename session", err);
            alert("Failed to rename session. Please try again.");
        }
    }
}

function confirmNewSession(tabCount) {
    const tabs = tabCount === 1 ? 'The browser tab in this window will be saved as a logical tab' : `The ${tabCount} browser tabs in this window will be saved as logical tabs`;
    document.getElementById('new-session-description').textContent =
        `${tabs} in the previous session and unloaded from this window.`;
    // Escape closes without submitting the form; reset a previous dialog's result.
    newSessionDialog.returnValue = '';
    return new Promise(resolve => {
        newSessionDialog.addEventListener('close', () => resolve(newSessionDialog.returnValue === 'create'), { once: true });
        newSessionDialog.showModal();
    });
}

async function onCreateEmptySession() {
    if (!currentSession || newSessionBtn.disabled) return;
    const request = { type: 'CREATE_EMPTY_SESSION', windowId: currentWindowId, sourceSessionId: currentSession.sessionId };
    newSessionBtn.disabled = true;
    try {
        let created = null;
        for (;;) {
            const result = await sendSidebarMessage(request);
            if (result?.success) { created = result; break; }
            if (!result?.confirmationRequired) throw new Error(result?.error || 'No response from InfiniTabs');
            if (!await confirmNewSession(result.confirmationRequired.length)) return;
            request.confirmedTabIds = result.confirmationRequired;
        }
        await loadSessionsList();
        await refreshCurrentSession({ sessionId: created?.sessionId ?? null });
    } catch (error) {
        console.error('Failed to create empty session', error);
        alert(`Could not create an empty session: ${error.message}`);
    } finally {
        newSessionBtn.disabled = false;
        newSessionBtn.focus();
    }
}

async function onUnmountOthers() {
    if (!currentSession) return;

    // Keep the active logical tab (bridge meta lastActiveLogicalId / view activeLogicalId).
    const keepId = view?.getActiveLogicalId() ?? view?.getMeta()?.lastActiveLogicalId ?? null;
    const toKeep = keepId ? [keepId] : [];

    if (confirm("Close all live tabs except the active one? logical tabs (bookmarks) will remain.")) {
        await sendSidebarMessage({
            type: "UNMOUNT_ALL_EXCEPT",
            windowId: currentWindowId,
            logicalIdsToKeep: toKeep
        }).catch((err) => {
            console.error("Failed to unmount all logical tabs except active one", err);
        });
    }
}

async function loadPastWorkspaces() {
    const response = await sendSidebarMessage({
        type: "GET_WORKSPACE_HISTORY"
    }).catch((err) => {
        console.error("Failed to get workspace history", err);
        return null;
    });
    const history = response?.history || [];
    const favorites = response?.favorites || [];

    pastWorkspacesSelector.innerHTML = '<option value="" disabled selected>Select a workspace...</option>';

    if (favorites.length > 0) {
        const grp = document.createElement('optgroup');
        grp.label = "Favorites";
        favorites.forEach(w => {
            const opt = document.createElement('option');
            opt.value = `fav_${w.id}`;
            const time = new Date(w.timestamp).toLocaleString();
            opt.textContent = w.name ? `${w.name} (${w.windowCount} wins, ${w.sessionCount} sess)` : `Favorite - ${time}`;
            grp.appendChild(opt);
        });
        pastWorkspacesSelector.appendChild(grp);
    }

    if (history.length > 0) {
        const grp = document.createElement('optgroup');
        grp.label = "History";
        // Show newest first
        [...history].reverse().forEach(w => {
            const opt = document.createElement('option');
            opt.value = `past_${w.id}`;
            const time = new Date(w.timestamp).toLocaleString();
            opt.textContent = `${time} (${w.windowCount} wins, ${w.sessionCount} sess)`;
            grp.appendChild(opt);
        });
        pastWorkspacesSelector.appendChild(grp);
    }
}

async function onReloadWorkspace() {
    const val = pastWorkspacesSelector.value;
    if (!val) return;

    if (!confirm("Are you sure you want to reload this workspace? This will close all current windows.")) return;

    const isFav = val.startsWith('fav_');
    const id = val.replace(/^(fav_|past_)/, '');

    await sendSidebarMessage({
        type: "RESTORE_WORKSPACE",
        snapshotId: id,
        source: isFav ? 'favorite' : 'history'
    }).catch((err) => {
        console.error("Failed to restore workspace", err);
        alert("Failed to restore workspace. Please try again.");
    });
}

async function onFavoriteWorkspace() {
    const name = prompt("Enter a name for this workspace favorite:");
    if (name) {
        await sendSidebarMessage({
            type: "SAVE_FAVORITE_WORKSPACE",
            name: name
        }).catch((err) => {
            console.error("Failed to save favorite workspace", err);
            alert("Failed to save favorite workspace. Please try again.");
        });
        await loadPastWorkspaces();
    }
}

async function checkCrashStatus() {
    const response = await sendSidebarMessage({
        type: "CHECK_CRASH_STATUS"
    }).catch((err) => {
        console.error("Failed to check crash status", err);
        return null;
    });
    if (response?.crashed && response?.lastWorkspace) {
        crashRecoveryContainer.style.display = 'block';
        crashRecoveryContainer.dataset.workspace = JSON.stringify(response.lastWorkspace);

        // Also show the popup
        crashPopup.style.display = 'flex';
        crashPopup.dataset.workspace = JSON.stringify(response.lastWorkspace);
    }
}

async function onCrashRestore() {
    const wsJson = crashRecoveryContainer.dataset.workspace;
    if (wsJson) {
        const ws = JSON.parse(wsJson);
        await sendSidebarMessage({
            type: "RESTORE_WORKSPACE",
            snapshot: ws
        }).catch((err) => {
            console.error("Failed to restore workspace", err);
            alert("Failed to restore workspace. Please try again.");
        });
        crashRecoveryContainer.style.display = 'none';
        crashPopup.style.display = 'none';
    }
}

function onCrashPopupClose() {
    crashPopup.style.display = 'none';
}

function onCrashDismiss() {
    crashRecoveryContainer.style.display = 'none';
    // Optionally tell background to clear lastKnownWorkspace or mark as dismissed?
    // Not strictly required by spec.
}

function onMessage(message, sender, sendResponse) {
    if (message?.type === 'LEGACY_MIGRATION_STATUS_CHANGED') {
        onLegacyImportStatusChanged(message.status);
        return;
    }
    if (message?.type === 'MRU_UPDATED') {
        if (mruAvailable) syncMruFilter().then(() => { if (recentActive) recentView?.refresh(); });
        return;
    }
    if (message?.type === 'LOGICAL_NODES_CHANGED') {
        if (!view) return;
        if (message.windowId !== undefined && message.windowId !== null
            && currentWindowId !== null && String(message.windowId) !== String(currentWindowId)) return;
        const summary = view.applyDelta(message);
        if (!summary.handled) return;
        if (summary.sessionDeleted) {
            syncCurrentSessionMeta(null);
            sessionSelector.value = '';
            return;
        }
        if (message.sessionMeta) syncCurrentSessionMeta(view.getMeta());
        if (summary.activeChanged && summary.activeLogicalId) {
            if (ignoreNextAutoScroll) {
                ignoreNextAutoScroll = false;
            } else {
                void revealLogicalIdRow(summary.activeLogicalId, { contextRows: 2, block: 'start', expandCollapsed: false });
            }
        }
        // Passive search refresh follows repository updates without stealing scroll position.
        if (searchInput.value) {
            performSearch({ navigate: false });
            resetServerSearchNavigation();
        }
        return;
    }
    if (message?.type === 'SESSION_META') {
        if (!view) return;
        if (message.windowId !== undefined && message.windowId !== null
            && currentWindowId !== null && String(message.windowId) !== String(currentWindowId)) return;
        if (message.sessionId && message.sessionId !== view.getSessionId()) {
            // This push may be a stale notification for an older session; reload the window-bound metadata
            // without pinning the possibly stale sessionId, so a valid newer view is never cleared by mistake.
            void refreshCurrentSession();
            return;
        }
        if (message.sessionMeta) {
            view.applyDelta({
                type: 'LOGICAL_NODES_CHANGED',
                windowId: currentWindowId,
                sessionId: view.getSessionId(),
                upserts: [],
                moved: [],
                deleted: [],
                liveChanges: [],
                activeLogicalId: message.sessionMeta.lastActiveLogicalId ?? null,
                sessionMeta: {
                    name: message.sessionMeta.name,
                    lastActiveLogicalId: message.sessionMeta.lastActiveLogicalId ?? null,
                    logicalTabCount: message.sessionMeta.logicalTabCount,
                    ...(Number.isSafeInteger(message.sessionMeta.rootItemCount) ? { rootItemCount: message.sessionMeta.rootItemCount } : {})
                }
            });
            syncCurrentSessionMeta(view.getMeta());
        } else if (message.sessionMeta === null) {
            // Explicit unbound notification clears the sidebar instead of retaining the previous session's rows.
            view.clearSession();
            currentSession = null;
            sessionSelector.value = '';
            if (searchInput.value) performSearch({ navigate: false });
        }
        return;
    }
    if (message?.type === 'SESSIONS_LIST_CHANGED') {
        if (Array.isArray(message.sessions)) renderSessionsList(normalizeSessionSummaries(message.sessions));
        else void loadSessionsList();
        return;
    }
    if (message?.type === 'HISTORY_UPDATED') {
        loadPastWorkspaces();
        return;
    }
    // Legacy full-session push messages are intentionally ignored: logical rows are maintained incrementally from
    // LOGICAL_NODES_CHANGED deltas and bounded container pages even when an older worker broadcasts them.
}

// --- Search Logic ---

function parseSearchQuery(query) {
    const terms = [];
    const regex = /"([^"]+)"|(\S+)/g;
    let match;
    while ((match = regex.exec(query)) !== null) {
        if (match[1]) {
            // Quoted term
            terms.push({ term: match[1].toLowerCase(), exact: true });
        } else {
            // Regular term
            terms.push({ term: match[2].toLowerCase(), exact: false });
        }
    }
    return terms;
}

function getActiveSearchInput() {
    return recentActive && recentView?.input ? recentView.input : searchInput;
}

function updateSearchClearButton() {
    searchClearBtn.style.display = getActiveSearchInput().value.length ? 'block' : 'none';
}

function clearSearch() {
    const input = getActiveSearchInput();
    input.value = '';
    if (recentActive) recentView?.controller.search('');
    else performSearch();
    updateSearchClearButton();
    input.focus();
}

// Virtual rows are recycled while scrolling, so search matches keep logical IDs (and positions) instead of
// long-lived DOM element references; elements are resolved from the currently rendered rows at navigation time.
let activeSearchMatchLogicalId = null;

function resolveSearchMatchElement(match) {
    if (!match) return null;
    if (match.logicalId && typeof tabsContainer.querySelector === 'function') {
        const escaped = String(match.logicalId).replace(/["\\]/g, '\\$&');
        const found = tabsContainer.querySelector(`.tab-item[data-id="${escaped}"]`);
        if (found) return found;
    }
    return match.element ?? null;
}

function performSearch({ navigate = true } = {}) {
    const query = searchInput.value;

    // Background tree refreshes may reapply its query while Recent is visible. Only the visible input should control the shared clear button.
    updateSearchClearButton();

    currentMatches = [];
    currentMatchIndex = -1;
    activeSearchMatchLogicalId = null;

    const tabItems = tabsContainer.querySelectorAll('.tab-item');
    tabItems.forEach(el => {
        el.classList.remove('search-match', 'active-match');
    });

    if (!query) return;

    const terms = parseSearchQuery(query);
    if (terms.length === 0) return;

    tabItems.forEach((el, index) => {
        const title = el.querySelector('.tab-title').textContent.toLowerCase();
        const url = el.title.toLowerCase(); // Render sets title attribute to URL

        let matches = false;

        // OR Logic: Match any term
        for (const { term, exact } of terms) {
            if (exact) {
                // Exact match (must contain the full phrase)
                if (title.includes(term) || url.includes(term)) {
                    matches = true;
                    break;
                }
            } else {
                // Regular match
                if (title.includes(term) || url.includes(term)) {
                    matches = true;
                    break;
                }
            }
        }

        if (matches) {
            el.classList.add('search-match');
            const logicalId = el.dataset?.id ?? null;
            const match = { logicalId, index };
            // Only test doubles without a logical id need an element fallback; real virtual rows resolve by id.
            if (!logicalId) match.element = el;
            currentMatches.push(match);
        }
    });

    // A hidden tree refresh may rebuild normal matches, but must never route its automatic first-match selection into Recent's shared navigation buttons.
    if (currentMatches.length > 0 && !recentActive && navigate) {
        navigateSearch(1); // Go to first match
    }
}

function navigateSearch(direction) {
    if (recentActive) return recentView?.advanceSelection(direction);
    if (currentMatches.length === 0) return;

    // Clear active style on current (resolve the currently rendered element; the row may have been recycled)
    if (currentMatchIndex !== -1 && currentMatches[currentMatchIndex]) {
        const previous = currentMatches[currentMatchIndex];
        resolveSearchMatchElement(previous)?.classList.remove('active-match');
        if (previous.logicalId && activeSearchMatchLogicalId === previous.logicalId) activeSearchMatchLogicalId = null;
    }

    currentMatchIndex += direction;

    // Cycle
    if (currentMatchIndex >= currentMatches.length) currentMatchIndex = 0;
    if (currentMatchIndex < 0) currentMatchIndex = currentMatches.length - 1;

    const activeMatch = currentMatches[currentMatchIndex];
    activeSearchMatchLogicalId = activeMatch.logicalId ?? null;
    const activeEl = resolveSearchMatchElement(activeMatch);
    if (!activeEl) {
        // The matching row is outside the rendered virtual slice: reveal it via a bounded anchor page.
        if (activeSearchMatchLogicalId && typeof requestSearchMatchReveal === 'function') {
            requestSearchMatchReveal(activeSearchMatchLogicalId);
        }
        return;
    }
    activeEl.classList.add('active-match');
    scrollElementIntoViewWithContext(activeEl);  // prefer this over: `activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });`
}

function scrollToActiveTab() {
    const activeId = view?.getActiveLogicalId() ?? view?.getMeta()?.lastActiveLogicalId ?? null;
    if (!activeId) return;
    void revealLogicalIdRow(activeId, { contextRows: 0, block: 'center', expandCollapsed: true });
}

/** Reveals a search match whose logical row was outside the rendered virtual slice (bounded anchor page). */
async function requestSearchMatchReveal(logicalId) {
    if (!view || !logicalId) return;
    await revealLogicalIdRow(logicalId, { contextRows: 2, block: 'start', expandCollapsed: true });
    const element = view.getRowElement(logicalId);
    if (element) {
        element.classList.add('active-match');
        scrollElementIntoViewWithContext(element);
    }
}

/** Clears local visible-row search highlight before server-backed result navigation owns the active marker. */
function clearLocalSearchMatchHighlight() {
    activeSearchMatchLogicalId = null;
    currentMatchIndex = -1;
    for (const element of tabsContainer.querySelectorAll?.('.tab-item.active-match') ?? []) {
        element.classList.remove('active-match');
    }
}

function onKeyDown(e) {
    // Ctrl+Shift+F
    if (e.ctrlKey && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
        e.preventDefault();
        getActiveSearchInput().focus();
    }
}

function onShowLiveOnlyToggle() {
    showLiveOnly = !showLiveOnly;
    if (mruAvailable) mruClient.request({ type: 'MRU_SET_LIVE_ONLY', sourceWindowId: currentWindowId, value: showLiveOnly }).catch(error => console.error('Failed to share Live Only:', error));

    if (showLiveOnly) {
        showLiveOnlyBtn.classList.add('active');
    } else {
        showLiveOnlyBtn.classList.remove('active');
    }

    if (view) {
        view.setLiveOnly(showLiveOnly);

        // After either toggle direction, the visible tab set changes and the active live
        // tab can drift out of view. Reuse the existing locator behavior so users keep
        // context without manually searching for the selected tab.
        requestAnimationFrame(() => {
            scrollToActiveTab();
        });
    }
}

async function syncMruFilter() {
    try {
        const context = await mruClient.request({ type: 'MRU_CONTEXT', sourceWindowId: currentWindowId });
        if (context.liveOnly !== showLiveOnly) {
            showLiveOnly = context.liveOnly;
            showLiveOnlyBtn.classList.toggle('active', showLiveOnly);
            if (view) view.setLiveOnly(showLiveOnly);
        }
    } catch (error) { console.warn('MRU filter unavailable:', error.message); }
}

async function toggleRecentView() {
    recentActive = !recentActive;
    const root = document.getElementById('recent-tabs-container');
    root.hidden = !recentActive;
    tabsContainer.style.display = recentActive ? 'none' : '';
    // Swap only the owned input and trailing action, keeping the existing search row's geometry and each mode's query intact.
    searchInput.hidden = recentActive;
    locateCurrentBtn.hidden = recentActive;
    openSwitcherBtn.hidden = !recentActive;
    if (recentView) recentView.input.hidden = !recentActive;
    recentTabsBtn.setAttribute('aria-pressed', String(recentActive));
    recentTabsBtn.classList.toggle('active', recentActive);
    updateSearchClearButton();
    if (!recentActive) { performSearch(); searchInput.focus(); return; }
    if (!recentView) {
        recentView = new MruView({ root, client: mruClient, context: { sourceWindowId: currentWindowId }, searchHost: searchInput.parentElement, onDismiss: toggleRecentView });
        await recentView.mount();
    } else await recentView.refresh();
    // A second toggle can close Recent before its asynchronous query finishes. Do not steal focus or re-show its input on that stale continuation.
    if (recentActive) { updateSearchClearButton(); recentView.focus(); }
}

function onAddNewTab(event) {
    if (!currentSession) return;
    sendSidebarMessage({
        type: "ADD_NEW_TAB",
        windowId: currentWindowId,
        ctrlKey: event.ctrlKey
    }).catch(err => {
        console.error("Failed to add new tab:", err);
    });
}

// --- Search bridge to the paged background search ---

function onSearchInputChanged() {
    performSearch();
    syncMainSearchToView();
}

function syncMainSearchToView() {
    if (recentActive || !view) return;
    const query = searchInput.value;
    if (!query.trim()) {
        serverMatches = [];
        serverMatchIndex = -1;
        lastServerSearchQuery = '';
        lastServerSearchToken = null;
    }
    view.setSearch(query);
}

function resetServerSearchNavigation() {
    serverMatchIndex = -1;
}

function onServerSearchUpdated(payload = null) {
    if (!view) return;
    serverMatches = view.getSearchResults();
    const query = view.getSearchQuery();
    const token = payload && payload.token !== undefined ? payload.token : null;
    if (query !== lastServerSearchQuery || (token !== null && token !== lastServerSearchToken)) {
        // A token change is a same-query rerun (e.g. Live Only toggle); reset navigation like a new query.
        lastServerSearchQuery = query;
        lastServerSearchToken = token;
        serverMatchIndex = -1;
    }
}

async function navigateSearchWithView(direction) {
    if (recentActive) {
        recentView?.advanceSelection(direction);
        return;
    }
    if (view?.isSearchActive() && serverMatches.length > 0) {
        const oldLength = serverMatches.length;
        if (direction > 0 && serverMatchIndex >= serverMatches.length - 1) {
            // Request one bounded continuation page when the visible result page is exhausted.
            const loadedMore = await view.loadMoreSearchResults().catch(() => null);
            serverMatches = view.getSearchResults();
            serverMatchIndex = loadedMore && serverMatches.length > oldLength ? oldLength : 0;
        } else {
            serverMatchIndex += direction;
            if (serverMatchIndex >= serverMatches.length) serverMatchIndex = 0;
            if (serverMatchIndex < 0) serverMatchIndex = serverMatches.length - 1;
        }
        const match = serverMatches[serverMatchIndex];
        if (match?.logicalId) {
            clearLocalSearchMatchHighlight();
            view.setSearchActiveLogicalId(match.logicalId);
            await revealLogicalIdRow(match.logicalId, { contextRows: 2, block: 'start', expandCollapsed: true });
            return;
        }
    }
    navigateSearch(direction);
}

async function revealLogicalIdRow(logicalId, { contextRows = 2, block = 'start', expandCollapsed = false } = {}) {
    if (!view || !logicalId) return false;
    if (!expandCollapsed && view.isLogicalIdCollapsed?.(logicalId)) return false;
    if (expandCollapsed) expandCollapsedAncestors(logicalId);
    if (!view.isLogicalIdLoaded(logicalId)) {
        await view.revealLogicalId(logicalId, { expandGroups: expandCollapsed });
    }
    let rendered = view.getRenderedRows().some(row => row.logicalId === logicalId);
    if (!rendered) {
        if (!view.revealLoadedLogicalId(logicalId)) return false;
        await new Promise(resolve => requestAnimationFrame(resolve));
    }
    const el = view.getRowElement(logicalId);
    if (!el || !el.isConnected) return false;
    scrollElementIntoViewWithContext(el, { contextRows, block });
    return true;
}

function expandCollapsedAncestors(logicalId) {
    if (!view) return;
    const rootContainerId = view.getRootContainerId?.();
    let node = view.getLoadedNode?.(logicalId);
    let guard = 0;
    while (node && guard < 32) {
        guard += 1;
        const containerId = node.containerId;
        if (!containerId || containerId === rootContainerId) break;
        if (view.isGroupCollapsed?.(containerId)) {
            view.setGroupCollapsed(containerId, false);
            collapsedGroups.delete(containerId);
        }
        node = view.getLoadedNode?.(containerId);
    }
}

// --- Rendering ---

/**
 * DOM adapter for SidebarSessionView. It keeps one bounded virtual window element whose rows are
 * reconciled by logicalId identity, so view-model insert/move/delete/patch calls touch only the
 * affected row elements while scrolling repositions the same small set of DOM nodes.
 */
class VirtualTabsRenderer {
    constructor({ document, viewport, spacer, windowEl, emptyEl, chrome }) {
        Object.assign(this, { document, viewport, spacer, windowEl, emptyEl, chrome });
        this.rows = new Map();
        this.view = null;
        this.lastSnapshot = null;
    }

    getViewport() {
        return {
            scrollTop: Math.max(0, Number(this.viewport?.scrollTop) || 0),
            height: Math.max(0, Number(this.viewport?.clientHeight) || 0)
        };
    }

    setScrollTop(value) {
        this.viewport.scrollTop = Math.max(0, Number(value) || 0);
    }

    getRenderedRowCount() { return this.rows.size; }

    getElement(logicalId) { return this.rows.get(logicalId)?.element ?? null; }

    setWindowMetrics({ totalHeight, windowTop }) {
        if (this.spacer) this.spacer.style.height = `${Math.max(0, Number(totalHeight) || 0)}px`;
        if (this.windowEl) this.windowEl.style.transform = `translateY(${Math.max(0, Number(windowTop) || 0)}px)`;
    }

    renderWindow(snapshot) {
        this.lastSnapshot = snapshot;
        this.setWindowMetrics({ totalHeight: snapshot.totalHeight, windowTop: snapshot.windowTop });
        if (this.emptyEl) {
            if (snapshot.emptyMessage) {
                this.emptyEl.textContent = snapshot.emptyMessage;
                this.emptyEl.hidden = false;
            } else {
                this.emptyEl.hidden = true;
                this.emptyEl.textContent = '';
            }
        }
        const desiredRows = Array.isArray(snapshot.rows) ? snapshot.rows : [];
        const desiredIds = new Set(desiredRows.map(row => row.logicalId));
        for (const id of [...this.rows.keys()]) {
            if (!desiredIds.has(id)) this.detachRow(id);
        }
        // Walk backwards so each new/updated row is inserted before the already-positioned following row.
        let nextElement = null;
        for (let index = desiredRows.length - 1; index >= 0; index -= 1) {
            const descriptor = desiredRows[index];
            let entry = this.rows.get(descriptor.logicalId);
            if (!entry || entry.kind !== descriptor.kind) {
                if (entry) this.detachRow(descriptor.logicalId);
                entry = this.createRow(descriptor);
                this.rows.set(descriptor.logicalId, entry);
            }
            this.updateRow(entry, descriptor);
            const element = entry.element;
            if (nextElement ? element.nextElementSibling !== nextElement : (element.parentNode !== this.windowEl || element.nextElementSibling !== null)) {
                this.windowEl.insertBefore(element, nextElement);
            }
            nextElement = element;
        }
        if (this.viewport) {
            this.viewport.dataset.renderedRows = String(this.rows.size);
            this.viewport.dataset.totalRows = String(this.lastSnapshot?.totalRows ?? '');
        }
    }

    createRow(descriptor) {
        const logicalId = descriptor.logicalId;
        if (descriptor.kind === 'group') {
            const element = createGroupElement(descriptor);
            return { element, kind: 'group', tabRow: null, lastDescriptor: null };
        }
        const row = new TabRow({
            document: this.document,
            chrome: this.chrome,
            onActivate: event => handleTabClick(event, logicalId),
            onUnmount: () => {
                // Skip tabs that have left this session; the background also resolves the current logical ID before acting.
                const node = view?.getLoadedNode?.(logicalId);
                if (node?.liveTabIds?.length) {
                    return sendSidebarMessage({ type: 'UNMOUNT_LOGICAL_TAB', windowId: currentWindowId, logicalId });
                }
            },
            onDelete: () => sendSidebarMessage({ type: 'DELETE_LOGICAL_TAB', windowId: currentWindowId, logicalId })
        });
        const element = row.element;
        element.dataset.id = logicalId;
        element.dataset.type = 'tab';
        element.draggable = true;
        setupDragHandlers(element);
        return { element, kind: 'tab', tabRow: row, lastDescriptor: null };
    }

    updateRow(entry, descriptor) {
        const element = entry.element;
        if (descriptor.kind === 'tab') {
            entry.tabRow.update(descriptor.node, {
                current: descriptor.active,
                selected: descriptor.selected,
                groupColor: descriptor.groupColor,
                indented: descriptor.indented,
                displayMode: tabDisplay.mode
            });
            element.dataset.id = descriptor.logicalId;
            element.dataset.type = 'tab';
        } else {
            updateGroupElement(element, descriptor.node, descriptor.displayName, descriptor.groupColor, descriptor.collapsed);
            element.dataset.id = descriptor.logicalId;
            element.dataset.type = 'group';
        }
        // Existing query highlight semantics remain a visible-row overlay driven by the user's query.
        const localQuery = searchInput?.value ?? '';
        const localMatch = Boolean(localQuery) && nodeMatchesSearchQuery(descriptor.node, localQuery);
        const searchMatch = Boolean(descriptor.searchMatch) || localMatch;
        const activeMatch = Boolean(descriptor.searchActiveMatch)
            || (Boolean(activeSearchMatchLogicalId) && descriptor.logicalId === activeSearchMatchLogicalId);
        const wasActiveMatch = Boolean(entry.lastActiveMatch);
        element.classList.toggle('search-match', searchMatch);
        if (activeMatch) element.classList.add('active-match');
        else if (wasActiveMatch) element.classList.remove('active-match');
        element.classList.toggle('keyboard-cursor', Boolean(descriptor.keyboardCursor));
        entry.lastActiveMatch = activeMatch;
        entry.lastDescriptor = descriptor;
    }

    patchRow(descriptor) {
        const entry = this.rows.get(descriptor.logicalId);
        if (!entry) return;
        this.updateRow(entry, descriptor);
    }

    insertRow(descriptor, beforeLogicalId, meta = {}) {
        if (!this.rows.has(descriptor.logicalId)) {
            this.rows.set(descriptor.logicalId, this.createRow(descriptor));
        }
        const entry = this.rows.get(descriptor.logicalId);
        this.updateRow(entry, descriptor);
        const beforeElement = beforeLogicalId ? this.rows.get(beforeLogicalId)?.element ?? null : null;
        this.windowEl.insertBefore(entry.element, beforeElement);
        if (meta.totalHeight !== undefined) this.setWindowMetrics({ totalHeight: meta.totalHeight, windowTop: this.currentWindowTop() });
    }

    moveRow(logicalId, beforeLogicalId) {
        const entry = this.rows.get(logicalId);
        if (!entry) return;
        const beforeElement = beforeLogicalId ? this.rows.get(beforeLogicalId)?.element ?? null : null;
        if (entry.element.parentNode !== this.windowEl || entry.element.nextElementSibling !== beforeElement) {
            this.windowEl.insertBefore(entry.element, beforeElement);
        }
    }

    removeRow(logicalId, meta = {}) {
        this.detachRow(logicalId);
        if (meta.totalHeight !== undefined) this.setWindowMetrics({ totalHeight: meta.totalHeight, windowTop: this.currentWindowTop() });
    }

    detachRow(logicalId) {
        const entry = this.rows.get(logicalId);
        if (!entry) return;
        entry.element.remove();
        this.rows.delete(logicalId);
    }

    currentWindowTop() {
        const transform = this.windowEl?.style?.transform ?? '';
        const match = /translateY\(([-\d.]+)px\)/.exec(transform);
        return match ? Math.max(0, Number(match[1]) || 0) : 0;
    }
}

function nodeMatchesSearchQuery(node, query) {
    if (!node) return false;
    const terms = parseSearchQuery(query);
    if (terms.length === 0) return false;
    const title = String(node.kind === 'group' ? (node.name ?? '') : (node.title ?? '')).toLowerCase();
    const url = String(node.url ?? '').toLowerCase();
    return terms.some(({ term }) => title.includes(term) || url.includes(term));
}

function createGroupElement(descriptor) {
    const group = descriptor.node;
    const el = document.createElement('div');
    el.className = 'group-header';
    el.dataset.id = group.logicalId;
    el.dataset.type = 'group';
    el.draggable = true;
    setupDragHandlers(el);

    // Header Structure: [Arrow] [Title]
    const toggle = document.createElement('span');
    toggle.className = 'group-toggle';
    toggle.textContent = '▼';
    toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextCollapsed = !(view?.isGroupCollapsed?.(group.logicalId) ?? collapsedGroups.has(group.logicalId));
        if (nextCollapsed) collapsedGroups.add(group.logicalId);
        else collapsedGroups.delete(group.logicalId);
        if (view) view.setGroupCollapsed(group.logicalId, nextCollapsed);
        else if (el.classList) el.classList.toggle('collapsed', nextCollapsed);
    });
    el.appendChild(toggle);

    const titleSpan = document.createElement('span');
    titleSpan.className = 'group-title-text';
    el.appendChild(titleSpan);

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'group-delete-btn';
    deleteBtn.textContent = '×';
    deleteBtn.title = showLiveOnly ? 'Delete mounted tabs in logical group' : 'Delete logical group and all tabs within';
    deleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (showLiveOnly) {
            confirmAndSendDeleteGroup(
                "DELETE_MOUNTED_TABS_IN_GROUP",
                currentWindowId,
                group.logicalId,
                "Are you sure you want to delete all visible (mounted) tabs in this group?",
                "Failed to delete mounted tabs in group"
            );
        } else {
            confirmAndSendDeleteGroup(
                "DELETE_LOGICAL_GROUP",
                currentWindowId,
                group.logicalId,
                "Are you sure you want to delete this group? This will delete all tabs inside it.",
                "Failed to delete group"
            );
        }
    });
    el.appendChild(deleteBtn);

    updateGroupElement(el, group, descriptor.displayName, descriptor.groupColor, descriptor.collapsed);
    return el;
}

/**
 * Confirm-then-send helper: shows a confirmation dialog and, if accepted,
 * sends a chrome.runtime.sendMessage with the given type. Avoids duplicating
 * the confirm/sendMessage/catch pattern across the Live Only and normal branches.
 *
 * @param {string} messageType - The message type string (e.g. "DELETE_LOGICAL_GROUP")
 * @param {number} windowId - The current window ID for the message payload
 * @param {string} groupId - The logical group ID for the message payload
 * @param {string} confirmText - The text shown in the confirm() dialog
 * @param {string} errorLabel - Short label used in console.error and alert messages
 */
async function confirmAndSendDeleteGroup(messageType, windowId, groupId, confirmText, errorLabel) {
    if (confirm(confirmText)) {
        try {
            await sendSidebarMessage({
                type: messageType,
                windowId,
                groupId
            });
        } catch (err) {
            console.error(errorLabel, err);
            alert(`${errorLabel}. Please try again.`);
        }
    }
}

function updateGroupElement(el, group, displayName, color, collapsed = undefined) {
    if (!el) return;
    const titleSpan = el.querySelector?.('.group-title-text');
    if (titleSpan && titleSpan.textContent !== displayName) {
        titleSpan.textContent = displayName;
    }

    // Refresh the delete button tooltip based on the current Live Only mode,
    // since it may have been toggled after the group element was first created.
    const deleteBtn = el.querySelector?.('.group-delete-btn');
    if (deleteBtn) {
        deleteBtn.title = showLiveOnly ? 'Delete mounted tabs in logical group' : 'Delete logical group and all tabs within';
    }

    // Update color styles
    // Remove old color classes
    el.className = el.className.split(' ').filter(c => !c.startsWith('group-bg-')).join(' ');
    el.classList.add(`group-bg-${color || 'grey'}`);

    const isCollapsed = collapsed ?? view?.isGroupCollapsed?.(group.logicalId) ?? collapsedGroups.has(group.logicalId);
    // Update collapsed state
    if (isCollapsed) {
        if (!el.classList.contains('collapsed')) el.classList.add('collapsed');
    } else {
        if (el.classList.contains('collapsed')) el.classList.remove('collapsed');
    }
}

/**
 * Reveals a clipped logical tab (or group header), optionally including preceding rows for context.
 *
 * @param {HTMLElement} element The element to scroll into view.
 * @param {{contextRows?: number, block?: ScrollLogicalPosition}} options Context/alignment for automatic reveal or the explicit locator.
 */
function scrollElementIntoViewWithContext(element, { contextRows = 2, block = 'start' } = {}) {
    window.requestAnimationFrame(() => {
        // Measure after DOM patching; mounting/closing can replace rows, and Recent hides the normal tree entirely.
        if (!element || !element.isConnected || !element.getClientRects().length || !tabsContainer.clientHeight) return;

        const viewportTop = tabsContainer.getBoundingClientRect().top + tabsContainer.clientTop;
        const viewportBottom = viewportTop + tabsContainer.clientHeight;
        const bounds = element.getBoundingClientRect();
        // Check the selected row itself, not its preceding context: an already-visible selection must never reposition the user's view.
        if (bounds.top >= viewportTop && bounds.bottom <= viewportBottom) return;

        let target = element;
        // Keep the usual two preceding rows only when they fit together with the selected row, including detailed display modes or short panels.
        for (let i = 0; i < contextRows && target.previousElementSibling; i++) {
            const previous = target.previousElementSibling;
            if (bounds.bottom - previous.getBoundingClientRect().top > tabsContainer.clientHeight) break;
            target = previous;
        }
        target.scrollIntoView({ behavior: 'smooth', block });
    });
}

function escapeHtml(text) {
    if (!text) return "";
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

// --- Selection & Drag Logic ---

function isQuickDrag(dragStartTime) {
    return dragStartTime > 0 && Date.now() - dragStartTime < QUICK_DRAG_THRESHOLD_MS;
}

function handleTabClick(e, logicalId) {
    if (e.ctrlKey || e.metaKey) {
        // Toggle selection
        if (selectedLogicalIds.has(logicalId)) {
            selectedLogicalIds.delete(logicalId);
        } else {
            selectedLogicalIds.add(logicalId);
            lastSelectedLogicalId = logicalId;
        }
    } else if (e.shiftKey && lastSelectedLogicalId) {
        // Range selection
        // Find range in current rendered order (bounded visible+overscan rows; never a full-session array).
        const allItems = Array.from(tabsContainer.querySelectorAll('.tab-item'));
        const ids = allItems.map(el => el.dataset.id);

        const idx1 = ids.indexOf(lastSelectedLogicalId);
        const idx2 = ids.indexOf(logicalId);

        if (idx1 !== -1 && idx2 !== -1) {
            const start = Math.min(idx1, idx2);
            const end = Math.max(idx1, idx2);

            // Shift+Click extends selection from anchor (lastSelected) to current.
            selectedLogicalIds.clear();

            for (let i = start; i <= end; i++) {
                selectedLogicalIds.add(ids[i]);
            }
        }
    } else {
        // Single selection + Action
        // If simply clicking, we usually want to activate the tab.
        // But also select it.
        selectedLogicalIds.clear();
        selectedLogicalIds.add(logicalId);
        lastSelectedLogicalId = logicalId;

        sendSidebarMessage({
            type: "FOCUS_OR_MOUNT_TAB",
            windowId: currentWindowId,
            logicalId: logicalId
        }).catch((err) => {
            console.error("Failed to focus or mount logical tab", err);
        });
    }

    // Refresh UI selection state without rebuilding the virtual list.
    view?.setSelectedLogicalIds?.(selectedLogicalIds);
}

function setupDragHandlers(el) {
    el.addEventListener('dragstart', onDragStart);
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('dragleave', onDragLeave);
    el.addEventListener('drop', onDrop);
    el.addEventListener('dragend', onDragEnd);
}

function onDragStart(e) {
    dragStartTime = Date.now();
    const draggedElement = e.currentTarget;
    const id = draggedElement.dataset.id;
    if (!id) return;

    // If dragging a selected item, drag all selected.
    // If dragging an unselected item, select it first (and clear others).
    if (!selectedLogicalIds.has(id)) {
        selectedLogicalIds.clear();
        selectedLogicalIds.add(id);
        lastSelectedLogicalId = id;
        view?.setSelectedLogicalIds?.(selectedLogicalIds);
    }

    draggedLogicalIds = Array.from(selectedLogicalIds);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', JSON.stringify(draggedLogicalIds));

    // Visual feedback
    // Use the draggable root element instead of the deepest child target,
    // so nested tab/group markup cannot break drag state bookkeeping.
    draggedElement.classList.add('dragging');
}

function onDragOver(e) {
    e.preventDefault(); // Allow drop
    e.dataTransfer.dropEffect = 'move';

    const target = e.currentTarget;
    const rect = target.getBoundingClientRect();
    const offsetY = e.clientY - rect.top;

    target.classList.remove('drop-before', 'drop-after', 'drop-inside');

    // If target is a group, we might drop inside
    if (target.dataset.type === 'group') {
        // Top 25% -> before, Bottom 25% -> after, Middle 50% -> inside
        const h = rect.height;
        if (offsetY < h * 0.25) {
            target.classList.add('drop-before');
        } else if (offsetY > h * 0.75) {
            target.classList.add('drop-after');
        } else {
            target.classList.add('drop-inside');
        }
    } else {
        // Tabs: Before (top 50%) or After (bottom 50%)
        if (offsetY < rect.height / 2) {
            target.classList.add('drop-before');
        } else {
            target.classList.add('drop-after');
        }
    }
}

function onDragLeave(e) {
    e.currentTarget.classList.remove('drop-before', 'drop-after', 'drop-inside');
}

function onDrop(e) {
    e.preventDefault();
    const target = e.currentTarget;
    target.classList.remove('drop-before', 'drop-after', 'drop-inside');

    if (isQuickDrag(dragStartTime)) return;

    const targetId = target.dataset.id;
    if (!targetId) return;

    let position = null;
    const rect = target.getBoundingClientRect();
    const offsetY = e.clientY - rect.top;

    if (target.dataset.type === 'group') {
        const h = rect.height;
        if (offsetY < h * 0.25) position = 'before';
        else if (offsetY > h * 0.75) position = 'after';
        else position = 'inside';
    } else {
        if (offsetY < rect.height / 2) position = 'before';
        else position = 'after';
    }

    if (draggedLogicalIds.length === 0) return;

    // Avoid dropping onto self
    if (draggedLogicalIds.includes(targetId) && position !== 'inside') return;

    // Suppress next auto-scroll since this is a user action
    ignoreNextAutoScroll = true;

    // Derive the logical target container/group and semantic anchor from the loaded row metadata.
    const targetNode = view?.getLoadedNode?.(targetId) ?? null;
    const rootContainerId = view?.getRootContainerId?.() ?? currentSession?.sessionId ?? null;
    const targetIsGroup = target?.dataset?.type === 'group' || targetNode?.kind === 'group';
    const relation = position === 'before' || position === 'after' ? position : null;
    let targetContainerId;
    let anchorLogicalId;
    let groupId = null;
    if (targetIsGroup && position === 'inside') {
        targetContainerId = targetId;
        anchorLogicalId = null;
        groupId = targetId;
    } else {
        targetContainerId = targetNode?.containerId ?? rootContainerId ?? targetId;
        anchorLogicalId = targetId;
        if (targetContainerId && targetContainerId !== rootContainerId) {
            const parentNode = view?.getLoadedNode?.(targetContainerId) ?? null;
            if (parentNode?.kind === 'group') groupId = targetContainerId;
            else if (targetIsGroup && targetContainerId === targetId) groupId = targetId;
        } else if (targetIsGroup && targetContainerId === targetId) {
            groupId = targetId;
        }
    }

    sendSidebarMessage({
        type: "MOVE_LOGICAL_TABS",
        windowId: currentWindowId,
        logicalIds: draggedLogicalIds.slice(),
        targetLogicalId: targetId,
        position: position,
        targetContainerId: targetContainerId,
        anchorLogicalId: anchorLogicalId,
        relation: relation,
        groupId: groupId
    }).catch((err) => {
        console.error("Failed to move logical tab", err);
        alert("Failed to move logical tab. Please try again.");
    });
}

function onDragEnd(e) {
    const draggedElement = e.currentTarget;

    draggedElement.classList.remove('dragging');
    draggedLogicalIds = [];

    if (isQuickDrag(dragStartTime)) {
        // Keep this fallback tab-only: group IDs must never flow into FOCUS_OR_MOUNT_TAB.
        if (draggedElement.dataset.type === 'tab') handleTabClick(e, draggedElement.dataset.id);
    }

    dragStartTime = 0;
}

// Start
init();

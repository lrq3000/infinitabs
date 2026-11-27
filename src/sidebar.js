// sidebar.js
import { parseGroupTitle } from './utils.js';
import { MruClient, MruView } from './mru/view.js';
import { TabRow } from './ui/tab-row.js';
import { TabDisplaySettings } from './ui/tab-display-settings.js';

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

// Global Search Elements
const globalSearchInput = document.getElementById('global-search-input');
const globalSearchResults = document.getElementById('global-search-results');
// Monotonic token used to ignore stale async responses from older queries.
let globalSearchRequestId = 0;

let currentSession = null;
let currentWindowId = null;
let isDarkMode = false;
let currentMatches = [];
let currentMatchIndex = -1;
let lastScrolledActiveId = null;
let showLiveOnly = false;
let recentActive = false;
let mruAvailable = true;
let recentView = null;
const mruClient = new MruClient(chrome);
const tabDisplay = new TabDisplaySettings({ chrome, onChange: mode => {
    document.body.dataset.tabDisplay = mode;
    if (currentSession) renderSession(currentSession);
} });
document.body.dataset.tabDisplay = tabDisplay.mode;
window.addEventListener('pagehide', () => tabDisplay.dispose());

// Selection & Drag State
let selectedLogicalIds = new Set();
let lastSelectedLogicalId = null; // For shift-click range
let draggedLogicalIds = [];
let dragStartTime = 0;
let ignoreNextAutoScroll = false;

// Quick-drag timing threshold
const QUICK_DRAG_THRESHOLD_MS = 500;

// Group Collapse State (persisted per group ID or just transient? Task says "can be collapsed". Transient is fine for now.)
let collapsedGroups = new Set();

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
    searchInput.addEventListener('input', performSearch);
    searchInput.parentElement.addEventListener('input', updateSearchClearButton);
    searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            clearSearch();
        }
    });
    searchClearBtn.addEventListener('click', clearSearch);
    searchPrevBtn.addEventListener('click', () => navigateSearch(-1));
    searchNextBtn.addEventListener('click', () => navigateSearch(1));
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

    // Global Search Listeners
    if (globalSearchInput) {
        globalSearchInput.addEventListener('input', debounce(performGlobalSearch, 300));
        globalSearchInput.addEventListener('keydown', (e) => {
             if (e.key === 'Escape') {
                 globalSearchInput.value = '';
                 globalSearchResults.innerHTML = '';
             }
        });
    }

    chrome.runtime.onMessage.addListener(onMessage);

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

// --- Logic ---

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

async function loadSessionsList() {
    const response = await chrome.runtime.sendMessage({
        type: "GET_SESSION_LIST"
    }).catch((err) => {
        console.error("Failed to get session list", err);
    });
    const sessions = response?.sessions || [];

    sessionSelector.innerHTML = '<option value="" disabled>Select Session...</option>';
    sessions.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s.sessionId;
        opt.textContent = s.name;
        sessionSelector.appendChild(opt);
    });

    // If we have a current session, select it
    if (currentSession) {
        sessionSelector.value = currentSession.sessionId;
    }
}

async function refreshCurrentSession() {
    const response = await chrome.runtime.sendMessage({
        type: "GET_CURRENT_SESSION_STATE",
        windowId: currentWindowId
    }).catch((err) => {
        console.error("Failed to get current session state", err);
    });

    if (response?.session) {
        currentSession = response.session;
        sessionSelector.value = currentSession.sessionId;
        renderSession(currentSession);
    } else {
        currentSession = null;
        tabsContainer.innerHTML = '<div style="padding:10px; color:#888;">No session active for this window. Select one above.</div>';
    }
}

async function onSessionSwitch(e) {
    const newSessionId = e.target.value;
    if (!newSessionId) return;

    await chrome.runtime.sendMessage({
        type: "SWITCH_SESSION",
        windowId: currentWindowId,
        sessionId: newSessionId
    }).catch((err) => {
        console.error("Failed to switch session", err);
        alert("Failed to switch session. Please try again.");
    });

    // The background will reply, but we also expect a STATE_UPDATED message
    // which will trigger re-render.
}

async function onRenameSession() {
    if (!currentSession) {
        alert("No session selected.");
        return;
    }

    const newName = prompt("Enter new session name:", currentSession.name);
    if (newName && newName.trim() !== "" && newName !== currentSession.name) {
        try {
            const response = await chrome.runtime.sendMessage({
                type: "RENAME_SESSION",
                sessionId: currentSession.sessionId,
                newName: newName.trim()
            });
            if (response.error) {
                alert("Failed to rename session: " + response.error);
                return;
            }
            // The state update message from background will refresh the UI, but we also need to refresh the list of sessions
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
        for (;;) {
            const result = await chrome.runtime.sendMessage(request);
            if (result?.success) break;
            if (!result?.confirmationRequired) throw new Error(result?.error || 'No response from InfiniTabs');
            if (!await confirmNewSession(result.confirmationRequired.length)) return;
            request.confirmedTabIds = result.confirmationRequired;
        }
        await loadSessionsList();
        await refreshCurrentSession();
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

    // For MVP: Unmount all except the one that is currently "active" in the UI sense?
    // Or the one that is lastActiveLogicalTabId?
    // Let's keep the `lastActiveLogicalTabId`.

    const keepId = currentSession.lastActiveLogicalTabId;
    const toKeep = keepId ? [keepId] : [];

    if (confirm("Close all live tabs except the active one? logical tabs (bookmarks) will remain.")) {
        await chrome.runtime.sendMessage({
            type: "UNMOUNT_ALL_EXCEPT",
            windowId: currentWindowId,
            logicalIdsToKeep: toKeep
        }).catch((err) => {
            console.error("Failed to unmount all logical tabs except active one", err);
        });
    }


}

async function loadPastWorkspaces() {
    const response = await chrome.runtime.sendMessage({
        type: "GET_WORKSPACE_HISTORY"
    }).catch((err) => {
        console.error("Failed to get workspace history", err);
    });
    const history = response.history || [];
    const favorites = response.favorites || [];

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

    await chrome.runtime.sendMessage({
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
        await chrome.runtime.sendMessage({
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
    const response = await chrome.runtime.sendMessage({
        type: "CHECK_CRASH_STATUS"
    }).catch((err) => {
        console.error("Failed to check crash status", err);
    });
    if (response.crashed && response.lastWorkspace) {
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
        await chrome.runtime.sendMessage({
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

// Helper for deep comparison simplified for our session objects
function haveTabsChanged(s1, s2) {
    if (!s1 || !s2) return true;
    if (s1.sessionId !== s2.sessionId) return true;
    if (s1.lastActiveLogicalTabId !== s2.lastActiveLogicalTabId) return true;

    if (s1.logicalTabs.length !== s2.logicalTabs.length) return true;

    // Check tabs
    for (let i = 0; i < s1.logicalTabs.length; i++) {
        const t1 = s1.logicalTabs[i];
        const t2 = s2.logicalTabs[i];
        if (t1.logicalId !== t2.logicalId) return true;
        if (t1.title !== t2.title) return true;
        if (t1.url !== t2.url) return true;
        if (t1.liveTabIds.length !== t2.liveTabIds.length) return true;
        if (t1.groupId !== t2.groupId) return true;
    }

    // Check groups
    const g1Keys = Object.keys(s1.groups);
    const g2Keys = Object.keys(s2.groups);
    if (g1Keys.length !== g2Keys.length) return true;

    for (const k of g1Keys) {
        const g1 = s1.groups[k];
        const g2 = s2.groups[k];
        if (!g2) return true;
        if (g1.title !== g2.title) return true;
    }

    return false;
}

function onMessage(message, sender, sendResponse) {
    if (message.type === 'MRU_UPDATED') {
        if (mruAvailable) syncMruFilter().then(() => { if (recentActive) recentView?.refresh(); });
        return;
    }
    if (message.type === "STATE_UPDATED") {
        if (message.windowId === currentWindowId) {
            const newSession = message.session;

            // Check if update is necessary
            if (!haveTabsChanged(currentSession, newSession)) {
                currentSession = newSession; // Update reference but don't render
                return;
            }

            currentSession = newSession;

            // Update selector if needed (e.g. if name changed or just bound)
            if (sessionSelector.value !== currentSession.sessionId) {
                // It might be a new session not in our list yet?
                // Let's reload list just in case, but lazily? 
                // Check if option exists
                const opt = sessionSelector.querySelector(`option[value="${currentSession.sessionId}"]`);
                if (opt) {
                    sessionSelector.value = currentSession.sessionId;
                } else {
                    // Reload list to find it
                    loadSessionsList().then(() => {
                        sessionSelector.value = currentSession.sessionId;
                    });
                }
            }
            renderSession(currentSession);
            // Background updates refresh highlights only; restarting search navigation here can scroll away from a fully visible selected tab.
            if (searchInput.value) performSearch({ navigate: false });
        }
    } else if (message.type === "HISTORY_UPDATED") {
        loadPastWorkspaces();
    }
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

function performSearch({ navigate = true } = {}) {
    const query = searchInput.value;

    // Background tree refreshes may reapply its query while Recent is visible. Only the visible input should control the shared clear button.
    updateSearchClearButton();

    currentMatches = [];
    currentMatchIndex = -1;

    const tabItems = tabsContainer.querySelectorAll('.tab-item');
    tabItems.forEach(el => {
        el.classList.remove('search-match', 'active-match');
    });

    if (!query) return;

    const terms = parseSearchQuery(query);
    if (terms.length === 0) return;

    tabItems.forEach(el => {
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
            currentMatches.push(el);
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

    // Clear active style on current
    if (currentMatchIndex !== -1 && currentMatches[currentMatchIndex]) {
        currentMatches[currentMatchIndex].classList.remove('active-match');
    }

    currentMatchIndex += direction;

    // Cycle
    if (currentMatchIndex >= currentMatches.length) currentMatchIndex = 0;
    if (currentMatchIndex < 0) currentMatchIndex = currentMatches.length - 1;

    const activeEl = currentMatches[currentMatchIndex];
    activeEl.classList.add('active-match');
    scrollElementIntoViewWithContext(activeEl);  // prefer this over: `activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });`
}

function scrollToActiveTab() {
    const activeEl = tabsContainer.querySelector('.tab-item.active-live');
    if (activeEl) {
        scrollElementIntoViewWithContext(activeEl, { contextRows: 0, block: 'center' });
    } else if (currentSession?.lastActiveLogicalTabId) {
        // Active tab might be in a collapsed group - find and expand it
        const activeTab = currentSession.logicalTabs.find(
            t => t.logicalId === currentSession.lastActiveLogicalTabId
        );
        if (activeTab?.groupId && collapsedGroups.has(activeTab.groupId)) {
            collapsedGroups.delete(activeTab.groupId);
            renderSession(currentSession);
            // Scroll after re-render
            requestAnimationFrame(() => {
                const el = tabsContainer.querySelector('.tab-item.active-live');
                if (el) scrollElementIntoViewWithContext(el, { contextRows: 0, block: 'center' });
            });
        }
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

    if (currentSession) {
        renderSession(currentSession);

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
            if (currentSession) renderSession(currentSession);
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
    chrome.runtime.sendMessage({
        type: "ADD_NEW_TAB",
        windowId: currentWindowId,
        ctrlKey: event.ctrlKey
    }).catch(err => {
        console.error("Failed to add new tab:", err);
    });
}

// --- Rendering ---

function renderSession(session) {
    if (!session.logicalTabs || session.logicalTabs.length === 0) {
        tabsContainer.innerHTML = '<div style="padding:10px; color:#888;">Empty Session</div>';
        return;
    }

    // Determine if we need to scroll
    let shouldScroll = false;

    if (ignoreNextAutoScroll) {
        // Suppress autoscroll for user-initiated move
        ignoreNextAutoScroll = false;
        // Update lastScrolledActiveId so subsequent updates don't trigger scroll
        lastScrolledActiveId = session.lastActiveLogicalTabId;
    } else if (session.lastActiveLogicalTabId !== lastScrolledActiveId) {
        shouldScroll = true;
        lastScrolledActiveId = session.lastActiveLogicalTabId;
    }

    const itemsToRender = [];
    const groupColors = {};

    // If filtering by live tabs, pre-calculate which groups contain at least one live tab
    const liveGroupIds = new Set();
    if (showLiveOnly) {
        session.logicalTabs.forEach(tab => {
            if (tab.liveTabIds && tab.liveTabIds.length > 0 && tab.groupId) {
                liveGroupIds.add(tab.groupId);
            }
        });
    }

    Object.values(session.groups).forEach(group => {
        // If showing only live tabs, skip groups that have no live tabs
        if (showLiveOnly && !liveGroupIds.has(group.groupId)) {
            return;
        }

        const { name, color } = parseGroupTitle(group.title);
        itemsToRender.push({
            type: 'group',
            id: group.groupId,
            data: group,
            index: group.indexInSession,
            color: color,
            displayName: name
        });
        groupColors[group.groupId] = color;
    });

    session.logicalTabs.forEach(tab => {
        // If showing only live tabs, skip non-live tabs
        if (showLiveOnly && (!tab.liveTabIds || tab.liveTabIds.length === 0)) {
            return;
        }

        // Skip rendering if group is collapsed
        if (tab.groupId && collapsedGroups.has(tab.groupId)) {
            return;
        }

        itemsToRender.push({
            type: 'tab',
            id: tab.logicalId,
            data: tab,
            index: tab.indexInSession,
            groupColor: tab.groupId ? (groupColors[tab.groupId] || 'grey') : null
        });
    });

    itemsToRender.sort((a, b) => a.index - b.index);

    // Diff and patch DOM
    const currentChildren = Array.from(tabsContainer.children);

    // Remove excess children
    while (currentChildren.length > itemsToRender.length) {
        tabsContainer.removeChild(tabsContainer.lastChild);
        currentChildren.pop();
    }

    itemsToRender.forEach((item, i) => {
        let el = currentChildren[i];

        // Check if element exists and matches type/ID
        if (el && el.dataset.id === item.id && el.dataset.type === item.type) {
            // Update existing
            if (item.type === 'group') {
                updateGroupElement(el, item.data, item.displayName, item.color);
            } else {
                updateTabElement(el, item.data, session, shouldScroll, item.groupColor);
            }
        } else {
            // Create new
            let newEl;
            if (item.type === 'group') {
                newEl = createGroupElement(item.data, item.displayName, item.color);
            } else {
                newEl = createTabElement(item.data, session, shouldScroll, item.groupColor);
            }

            if (el) {
                tabsContainer.replaceChild(newEl, el);
                currentChildren[i] = newEl; // Update reference if needed
            } else {
                tabsContainer.appendChild(newEl);
            }
        }
    });
}

function createGroupElement(group, displayName, color) {
    const el = document.createElement('div');
    el.className = 'group-header';
    el.dataset.id = group.groupId;
    el.dataset.type = 'group';
    el.draggable = true;
    setupDragHandlers(el);

    // Header Structure: [Arrow] [Title]
    const toggle = document.createElement('span');
    toggle.className = 'group-toggle';
    toggle.textContent = '▼';
    toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        if (collapsedGroups.has(group.groupId)) {
            collapsedGroups.delete(group.groupId);
            el.classList.remove('collapsed');
        } else {
            collapsedGroups.add(group.groupId);
            el.classList.add('collapsed');
        }
        // Re-render to show/hide tabs
        if (currentSession) renderSession(currentSession);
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
                group.groupId,
                "Are you sure you want to delete all visible (mounted) tabs in this group?",
                "Failed to delete mounted tabs in group"
            );
        } else {
            confirmAndSendDeleteGroup(
                "DELETE_LOGICAL_GROUP",
                currentWindowId,
                group.groupId,
                "Are you sure you want to delete this group? This will delete all tabs inside it.",
                "Failed to delete group"
            );
        }
    });
    el.appendChild(deleteBtn);

    updateGroupElement(el, group, displayName, color);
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
            await chrome.runtime.sendMessage({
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

function updateGroupElement(el, group, displayName, color) {
    const titleSpan = el.querySelector('.group-title-text');
    if (titleSpan.textContent !== displayName) {
        titleSpan.textContent = displayName;
    }

    // Refresh the delete button tooltip based on the current Live Only mode,
    // since it may have been toggled after the group element was first created.
    const deleteBtn = el.querySelector('.group-delete-btn');
    if (deleteBtn) {
        deleteBtn.title = showLiveOnly ? 'Delete mounted tabs in logical group' : 'Delete logical group and all tabs within';
    }

    // Update color styles
    // Remove old color classes
    el.className = el.className.split(' ').filter(c => !c.startsWith('group-bg-')).join(' ');
    el.classList.add(`group-bg-${color}`);

    // Update collapsed state
    if (collapsedGroups.has(group.groupId)) {
        if (!el.classList.contains('collapsed')) el.classList.add('collapsed');
    } else {
        if (el.classList.contains('collapsed')) el.classList.remove('collapsed');
    }
}

function createTabElement(tab, session, shouldScroll, groupColor) {
    const row = new TabRow({ document, chrome,
        onActivate: event => handleTabClick(event, tab.logicalId),
        onUnmount: () => {
            // Skip tabs that have left this session; the background also resolves the current logical ID before acting.
            if (currentSession?.logicalTabs.some(current => current.logicalId === tab.logicalId && current.liveTabIds.length)) {
                return chrome.runtime.sendMessage({ type: 'UNMOUNT_LOGICAL_TAB', windowId: currentWindowId, logicalId: tab.logicalId });
            }
        },
        onDelete: () => chrome.runtime.sendMessage({ type: 'DELETE_LOGICAL_TAB', windowId: currentWindowId, logicalId: tab.logicalId })
    });
    const el = row.element;
    el.dataset.id = tab.logicalId;
    el.dataset.type = 'tab';
    el.draggable = true;
    setupDragHandlers(el);

    updateTabElement(el, tab, session, shouldScroll, groupColor);
    return el;
}

function updateTabElement(el, tab, session, shouldScroll, groupColor) {
    const isActive = session.lastActiveLogicalTabId === tab.logicalId;
    el.tabRow.update(tab, { current: isActive, selected: selectedLogicalIds.has(tab.logicalId), groupColor, indented: Boolean(tab.groupId), displayMode: tabDisplay.mode });

    // Scroll
    if (isActive && shouldScroll) {
        scrollElementIntoViewWithContext(el);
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
        // Find range in current rendering order
        const allItems = Array.from(tabsContainer.querySelectorAll('.tab-item'));
        const ids = allItems.map(el => el.dataset.id);

        const idx1 = ids.indexOf(lastSelectedLogicalId);
        const idx2 = ids.indexOf(logicalId);

        if (idx1 !== -1 && idx2 !== -1) {
            const start = Math.min(idx1, idx2);
            const end = Math.max(idx1, idx2);

            // If ctrl not held, clear previous unless we want additive range?
            // Standard is Shift+Click extends selection.
            // But usually Shift+Click clears others outside range if Ctrl not held.
            // Let's implement standard explorer behavior:
            // Click = Select one.
            // Ctrl+Click = Toggle one.
            // Shift+Click = Select range from anchor (lastSelected) to current.

            selectedLogicalIds.clear(); // Standard behavior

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

        chrome.runtime.sendMessage({
            type: "FOCUS_OR_MOUNT_TAB",
            windowId: currentWindowId,
            logicalId: logicalId
        }).catch((err) => {
            console.error("Failed to focus or mount logical tab", err);
        });
    }

    // Refresh UI selection state
    if (currentSession) renderSession(currentSession);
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
        if (currentSession) renderSession(currentSession);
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

    chrome.runtime.sendMessage({
        type: "MOVE_LOGICAL_TABS",
        windowId: currentWindowId,
        logicalIds: draggedLogicalIds,
        targetLogicalId: targetId,
        position: position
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

// --- Global Search Logic ---

function debounce(func, wait) {
    let timeout;
    return function(...args) {
        const context = this;
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(context, args), wait);
    };
}

async function performGlobalSearch() {
    const query = globalSearchInput.value;
    if (!query || !query.trim()) {
        globalSearchResults.innerHTML = '';
        return;
    }

    // Capture a per-call token so late responses from older queries are ignored.
    const requestId = ++globalSearchRequestId;

    try {
        const response = await chrome.runtime.sendMessage({
            type: "SEARCH_ALL_SESSIONS",
            query: query
        });

        // If a newer search started, this result is stale and must be discarded.
        if (requestId !== globalSearchRequestId) return;
        // Also ensure the visible input still matches the query that produced this response.
        if (globalSearchInput.value !== query) return;

        const results = (response && response.results) ? response.results : [];
        renderGlobalSearchResults(results);
    } catch (err) {
        // Ignore stale failures too: only the latest request should update UI.
        if (requestId !== globalSearchRequestId) return;
        console.error("Global search failed", err);
        globalSearchResults.innerHTML = '<div style="padding:10px; color:#888;">Search failed. Try again.</div>';
    }
}

function renderGlobalSearchResults(results) {
    globalSearchResults.innerHTML = '';

    if (results.length === 0) {
        globalSearchResults.innerHTML = '<div style="padding:10px; color:#888;">No matches found.</div>';
        return;
    }

    results.forEach(item => {
        // item: { sessionId, sessionName, tab: { title, url, id } }
        const el = document.createElement('div');
        el.className = 'tab-item logical'; // Reuse styles
        el.style.height = 'auto'; // Allow variable height
        el.style.padding = '8px';
        el.style.flexDirection = 'column';
        el.style.alignItems = 'flex-start';

        // Container for Top Row (Icon + Title)
        const topRow = document.createElement('div');
        topRow.style.display = 'flex';
        topRow.style.alignItems = 'center';
        topRow.style.width = '100%';

        const icon = document.createElement('img');
        icon.className = 'tab-icon';
        const faviconUrl = chrome.runtime.getURL("/_favicon/") + "?pageUrl=" + encodeURIComponent(item.tab.url) + "&size=16";
        icon.src = faviconUrl;
        topRow.appendChild(icon);

        const title = document.createElement('span');
        title.className = 'tab-title';
        title.textContent = item.tab.title;
        title.style.marginLeft = '8px';
        topRow.appendChild(title);

        el.appendChild(topRow);

        // Context (Prev)
        if (item.context && item.context.prev) {
            const prevRow = document.createElement('div');
            prevRow.className = 'search-context prev';
            prevRow.textContent = `... ${item.context.prev}`;
            el.appendChild(prevRow);
        }

        // Subtitle (Session Name)
        const subRow = document.createElement('div');
        subRow.style.fontSize = '0.85em';
        subRow.style.color = 'var(--text-muted)';
        subRow.style.marginTop = '4px';
        subRow.style.marginLeft = '24px'; // Indent to align with text
        subRow.textContent = `Session: ${item.sessionName}`;
        el.appendChild(subRow);

        // Context (Next)
        if (item.context && item.context.next) {
            const nextRow = document.createElement('div');
            nextRow.className = 'search-context next';
            nextRow.textContent = `${item.context.next} ...`;
            el.appendChild(nextRow);
        }

        el.title = item.tab.url;

        // Click Handler
        el.addEventListener('click', async (e) => {
            if (e.ctrlKey || e.metaKey) {
                // Open in current window
                await chrome.tabs.create({ url: item.tab.url });
            } else {
                await chrome.runtime.sendMessage({
                    type: "SWITCH_SESSION",
                    windowId: currentWindowId,
                    sessionId: item.sessionId
                });
            }
        });

        globalSearchResults.appendChild(el);
    });
}

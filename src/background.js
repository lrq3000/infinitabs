// background.js
import { formatGroupTitle, parseGroupTitle } from './utils.js';
import { WORD_LIST } from './words.js';
import { MruChromeAdapter } from './mru/chrome-adapter.js';

// --- Constants ---
const ROOT_FOLDER_TITLE = "InfiniTabs Sessions";

// Primary in-flight ownership, not an idle-tab or matching index. Concurrent
// public moves can own the same native ID; each finally releases only its share.
class LiveTabOwnership {
    #counts = new Map();
    add(id) {
        this.#counts.set(id, (this.#counts.get(id) || 0) + 1);
        return this;
    }
    delete(id) {
        const count = this.#counts.get(id);
        if (count > 1) {
            this.#counts.set(id, count - 1);
            return true;
        }
        return this.#counts.delete(id);
    }
    has(id) { return this.#counts.has(id); }
    // Preserve Set-like ID snapshots, not Map [ID, count] entries.
    [Symbol.iterator]() { return this.#counts.keys(); }
}

// --- Global State ---
// Held in memory, persisted where necessary.
const state = {
    sessionsById: {},     // Record<SessionId, Session>
    windowToSession: {},  // Record<WindowId, SessionId>
    tabToLogical: {},     // Record<TabId, LogicalTabId>
    liveGroupToBookmark: {}, // Record<LiveGroupId, BookmarkId>
    syncingLiveTabIds: new LiveTabOwnership(), // Reference-counted active ownership, released in finally
    isCreatingGroup: false, // Flag to suppress bookmark creation during programmatic group creation
    pendingGroupCreations: {}, // Record<LiveGroupId, Promise<BookmarkId>> - Locks for group creation
    workspaceHistory: [], // Array<WorkspaceSnapshot>
    favoriteWorkspaces: [], // Array<WorkspaceSnapshot>
    lastKnownWorkspace: null, // WorkspaceSnapshot
    historySize: 50,
    reloadOnRestart: false, // User Preference
    selectLastActiveTab: true, // User Preference
    maxTabHistory: 100, // User Preference
    tabHistory: {}, // Record<WindowId, Array<TabId>> - MRU Stack
    initialized: false
};


// Global flag to suppress auto-session creation during restore
// Kept outside 'state' object to ensure it's not accidentally reset or lost during state operations
let isRestoring = false;
// These IDs exist only while replacing a workspace. They identify obsolete native feedback, not another logical/live relationship or saved tab inventory.
let restoringWindowIds = null;
let workspaceGeneration = 0;
const switchingSessionWindows = new Set(); // Transient guard, scoped to the window being switched.
const sessionHandoffs = new Map(); // Window -> temporary destination and native-import barrier during a new-session commit.

// MRU is an optional metadata layer over the existing bookmark/session machinery, not a second tab or placement model.
const mru = new MruChromeAdapter({
    chrome, initialize: init, getState: () => state, getRoot: ensureRootFolder,
    focusOrMount: focusOrMountLogicalTab, bindSession: bindWindowToSession,
    refreshSession: async (sessionId, windowId) => {
        await reloadSessionAndPreserveState(sessionId, windowId);
        // Reload regenerates logical IDs. Publish immediately, even when a later MRU source validation aborts before an action can issue its own notification.
        notifySidebarStateUpdated(windowId, sessionId);
    },
    unmountLogicalTab: handleUnmountLogicalTab, deleteLogicalTab: handleDeleteLogicalTab
});
mru.start();

// --- Helper Functions ---
// Queue for serializing move operations to handle group moves (SHIFT+Drag)
const moveMutex = new class {
    constructor() { this.p = Promise.resolve(); }
    run(fn) {
        this.p = this.p.then(fn).catch(e => console.error("Mutex error", e));
        return this.p;
    }
}();

// Initial reconciliation and onCreated can otherwise save the same native tab before either publishes its mapping. Own only the native IDs being imported; unrelated tabs (even in the same window) must not wait for group/metadata work. Entries disappear when their last in-flight operation settles. Do not reuse the move mutex: import can itself await group resolution through that mutex.
const tabImportQueue = new class {
    pending = new Map();
    run(tabIds, operation) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        // A failed predecessor releases only its own ID. Catch each dependency separately so Promise.all cannot fail-fast past another active writer.
        const current = Promise.all(ids.map(id => this.pending.get(id)?.catch(() => {}))).then(operation);
        for (const id of ids) this.pending.set(id, current);
        return current.finally(() => {
            for (const id of ids) if (this.pending.get(id) === current) this.pending.delete(id);
        });
    }
}();

function formatSessionTitle(name, windowId) {
    if (windowId) {
        // Remove any existing windowId from the name to avoid duplication
        const cleanName = name.replace(/ \[windowId:\d+\]$/, '');
        return `${cleanName} [windowId:${windowId}]`;
    }
    return name;
}

function parseSessionTitle(title) {
    const match = title.match(/^(.*?) \[windowId:(\d+)\]$/);
    if (match) {
        return {
            name: match[1].trim(),
            windowId: parseInt(match[2], 10)
        };
    }
    return { name: title, windowId: null };
}

function generateGuid() {
    return self.crypto.randomUUID();
}

function generateSessionName() {
    if (!state.nameSessionsWithWords) {
        return Date.now().toString();
    }

    const count = 6;
    const words = [];
    for (let i = 0; i < count; i++) {
        const randomIndex = Math.floor(Math.random() * WORD_LIST.length);
        words.push(WORD_LIST[randomIndex]);
    }
    // Capitalize each word
    const capitalized = words.map(w => w.charAt(0).toUpperCase() + w.slice(1));
    return capitalized.join(' ');
}

/**
 * Tries to activate the previous tab from history, excluding specified tabs.
 * @param {number} windowId
 * @param {Array<number>} excludingTabIds
 */
async function activatePreviousTab(windowId, excludingTabIds = []) {
    if (!state.selectLastActiveTab) return;

    const history = state.tabHistory[windowId];
    if (!history || history.length === 0) return;

    const excludingSet = new Set(excludingTabIds);

    // Iterate backwards through the MRU history to find the most recently active tab that is still valid.
    // We iterate backwards because the end of the array contains the most recent tabs.
    // We also check against 'excludingSet' to ensure we don't try to activate a tab that is currently being closed.
    for (let i = history.length - 1; i >= 0; i--) {
        const tabId = history[i];
        if (excludingSet.has(tabId)) continue;

        try {
            const tab = await chrome.tabs.get(tabId);
            // Verify it is still in the same window (should be)
            if (tab.windowId === windowId) {
                await chrome.tabs.update(tabId, { active: true });
                return; // Done
            }
        } catch (e) {
            // Tab doesn't exist anymore, clean up stale entry
            // This might happen if onRemoved hasn't fired yet or race condition
            // state.tabHistory[windowId] refers to the live array
            const currentHistory = state.tabHistory[windowId];
            const currentIdx = currentHistory.indexOf(tabId);
            if (currentIdx !== -1) currentHistory.splice(currentIdx, 1);
        }
    }
}

/**
 * Gets or creates a bookmark folder for a given live group ID.
 * Uses a lock mechanism to prevent duplicate folders from race conditions.
 * @param {number} groupId - The live group ID.
 * @param {number} windowId - The window ID.
 * @returns {Promise<string|null>} The bookmark ID.
 */
async function getOrCreateGroupBookmark(groupId, windowId, { debounce = true, reload = true, anchorBookmarkId } = {}) {
    if (!groupId || groupId === -1) return null;

    // 1. Check existing mapping
    if (state.liveGroupToBookmark[groupId]) {
        return state.liveGroupToBookmark[groupId];
    }

    // 2. Check pending creation
    if (state.pendingGroupCreations[groupId]) {
        return state.pendingGroupCreations[groupId];
    }

    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return null;

    // 3. Start creation process
    const creationPromise = (async () => {
        try {
            // Debounce: Wait a bit to allow other extensions (e.g. Tabius) to rename the group
            // Initial sync already has established groups; it must not spend one
            // second per group, nor hold the move queue during the rename delay.
            if (debounce) await new Promise(resolve => setTimeout(resolve, 1000));

            const currentGroup = async () => {
                const group = await chrome.tabGroups.get(groupId).catch(() => null);
                return state.windowToSession[windowId] === sessionId && group &&
                    (group.windowId === undefined || group.windowId === windowId) ? group : null;
            };

            // Ensure adequate placement of new logical tab groups in sidebar by:
            // 1. Querying the live tabs in the window.
            // 2. Identifying the tabs belonging to the new group.
            // 3. Finding the closest preceding "anchor" tab (a live tab with a corresponding logical tab).
            // 4. Inserting the new group folder bookmark immediately after the anchor tab (or its parent group folder if the anchor is grouped).
            // This ensures that the sidebar order reflects the visual order of tabs and groups in the native live tabs strip.
            // Await is intentional: finally must keep the pending promise until
            // queued lookup/create/reload finishes, not merely until it is queued.
            return await moveMutex.run(async () => {
                if (state.windowToSession[windowId] !== sessionId) return null;
                if (state.liveGroupToBookmark[groupId]) return state.liveGroupToBookmark[groupId];
                let groupInfo = await currentGroup();
                if (!groupInfo) return null;
                if (state.liveGroupToBookmark[groupId]) return state.liveGroupToBookmark[groupId];

                let insertIndex = null;
                try {
                    if (anchorBookmarkId !== undefined) {
                        // Batch import already knows its preceding bookmark; it
                        // need not query the native strip or reload to publish a
                        // temporary logical identity merely to find this anchor.
                        insertIndex = await getIndexAfterBookmark(anchorBookmarkId, sessionId);
                    } else {
                        const tabs = await chrome.tabs.query({ windowId });
                        const groupTabs = tabs.filter(t => t.groupId === groupId).sort((a, b) => a.index - b.index);

                        if (groupTabs.length > 0) {
                            const firstTab = groupTabs[0];
                            let anchorLogical = null;

                            // Build index-to-tab map for O(1) lookups
                            const tabByIndex = new Map(tabs.map(t => [t.index, t]));

                            // Find closest preceding live tab that is mapped
                            for (let i = firstTab.index - 1; i >= 0; i--) {
                                const tab = tabByIndex.get(i);
                                if (tab) {
                                    const lid = state.tabToLogical[tab.id];
                                    if (lid) {
                                        // Find the logical tab object to get bookmark ID
                                        const session = state.sessionsById[sessionId];
                                        if (session) {
                                            anchorLogical = session.logicalTabs.find(l => l.logicalId === lid);
                                            if (anchorLogical) break;
                                        }
                                    }
                                }
                            }

                            insertIndex = await getIndexAfterBookmark(anchorLogical?.bookmarkId, sessionId);
                        }
                    }
                } catch (e) {
                    console.warn("Failed to calculate group insertion index", e);
                }

                // Placement reads may yield to closure, rebinding or a restore
                // that establishes the primary mapping. Do not create an orphan.
                const children = await chrome.bookmarks.getChildren(sessionId);
                groupInfo = await currentGroup();
                if (!groupInfo) return null;
                if (state.liveGroupToBookmark[groupId]) return state.liveGroupToBookmark[groupId];

                // Resolve eligibility AFTER placement reads. Lookup and creation
                // use the same fresh name/color, with no intervening await or
                // rename retry loop that could choose using two different keys.
                // Option 2: metadata only. Different contents (including empty
                // folders) do not disqualify a unique unmapped name/color match.
                // This one-off scan is O(R + B), R root entries and B bindings.
                // No secondary index or ordinary-tab bookkeeping is maintained.
                const title = formatGroupTitle(groupInfo.title, groupInfo.color);
                const boundFolders = new Set(Object.values(state.liveGroupToBookmark));
                let reusable = null;
                for (const child of children) {
                    if (child.url || boundFolders.has(child.id)) continue;
                    const parsed = parseGroupTitle(child.title);
                    if (formatGroupTitle(parsed.name, parsed.color) !== title) continue;
                    if (reusable) { reusable = null; break; } // Ambiguous: never guess.
                    reusable = child;
                }
                if (reusable) {
                    // Retain the exact saved folder, its title, ordering and history.
                    return publishGroupBookmark(groupId, reusable.id, sessionId, windowId, reload);
                }
                const createData = {
                    parentId: sessionId,
                    title
                };
                if (insertIndex !== null) {
                    createData.index = insertIndex;
                }

                const created = await chrome.bookmarks.create(createData);

                if (!await currentGroup() || state.liveGroupToBookmark[groupId]) {
                    // Only our still-unbound empty folder is disposable. Never
                    // remove pre-existing/reused history on a late native event.
                    if (!(await chrome.bookmarks.getChildren(created.id)).length) await chrome.bookmarks.remove(created.id);
                    return state.windowToSession[windowId] === sessionId ? state.liveGroupToBookmark[groupId] || null : null;
                }

                return publishGroupBookmark(groupId, created.id, sessionId, windowId, reload);
            });
        } catch (e) {
            console.error("Failed to create bookmark folder for group", e);
            return null;
        } finally {
            delete state.pendingGroupCreations[groupId];
        }
    })();

    state.pendingGroupCreations[groupId] = creationPromise;
    return creationPromise;
}

async function publishGroupBookmark(groupId, bookmarkId, sessionId, windowId, reload) {
    state.liveGroupToBookmark[groupId] = bookmarkId;
    // A live-bookmark candidate may have been added/changed behind the loaded
    // session. Rare resolution publishes canonical state even if the caller's
    // bookmark already has the right parent and needs no move of its own.
    // Batch startup still defers this work to its single final reload.
    if (reload) {
        await reloadSessionAndPreserveState(sessionId, windowId);
        notifySidebarStateUpdated(windowId, sessionId);
    }
    return bookmarkId;
}

async function getIndexAfterBookmark(bookmarkId, sessionId) {
    // No anchor found to the left -> start of list.
    if (!bookmarkId) return 0;
    const [anchorNode] = await chrome.bookmarks.get(bookmarkId);
    if (!anchorNode) return null;
    if (anchorNode.parentId !== sessionId) {
        // Anchor is in a subfolder (another group): place AFTER that folder.
        const [folderNode] = await chrome.bookmarks.get(anchorNode.parentId);
        return folderNode ? folderNode.index + 1 : null;
    }
    // Anchor is in root.
    return anchorNode.index + 1;
}

/**
 * Ensures that a live group exists for a logical tab if applicable, and adds the tab to it.
 * @param {number} tabId - The live tab ID.
 * @param {string} logicalGroupId - The logical group ID (bookmark folder ID).
 * @param {Object} session - The current session object.
 */
async function ensureLiveGroupForLogicalTab(tabId, logicalGroupId, session) {
    // Existing mount/create callers keep their single-tab contract.
    return ensureLiveGroupForLogicalTabs([tabId], logicalGroupId, session);
}

// A batch rejects as a whole if one tab closes between collection and dispatch.
// Retry only when the input actually shrank; other API failures retain the
// caller's diagnostic/cleanup path and cannot cause an unbounded retry loop.
async function withSurvivingTabs(tabIds, operation) {
    let ids = tabIds;
    while (ids.length) {
        try {
            return await operation(ids);
        } catch (error) {
            const tabs = await Promise.all(ids.map(id => chrome.tabs.get(id).catch(() => null)));
            const surviving = tabs.filter(Boolean).map(tab => tab.id);
            if (surviving.length === ids.length) throw error;
            ids = surviving;
        }
    }
}

async function ensureLiveGroupForLogicalTabs(tabIds, logicalGroupId, session) {
    if (!logicalGroupId || tabIds.length === 0) return;

    // Try to resolve live group
    let liveGroupId = parseInt(Object.keys(state.liveGroupToBookmark).find(key => state.liveGroupToBookmark[key] === logicalGroupId));

    // If no live group exists for this bookmark folder, create one?
    if (!liveGroupId || isNaN(liveGroupId)) {
        try {
            // We need the group title/color from the session
            const groupInfo = session.groups[logicalGroupId];
            const parsed = parseGroupTitle(groupInfo.title);
            const title = parsed.name;
            const color = parsed.color;

            // Set flag to suppress onCreated/onUpdated listeners
            state.isCreatingGroup = true;

            liveGroupId = await withSurvivingTabs(tabIds, ids => chrome.tabs.group({ tabIds: ids }));
            if (liveGroupId === undefined) return; // All selected tabs closed.
            state.liveGroupToBookmark[liveGroupId] = logicalGroupId;

            await chrome.tabGroups.update(liveGroupId, { title: title, color: color });
        } catch (e) {
            console.error("Failed to restore live group", e);
        } finally {
            state.isCreatingGroup = false;
        }
    } else {
        // Add to existing group
        try {
            await withSurvivingTabs(tabIds, ids => chrome.tabs.group({ groupId: liveGroupId, tabIds: ids }));
        } catch (e) {
            // Maybe group ceased to exist?
            delete state.liveGroupToBookmark[liveGroupId];
            // Retry creation? (omitted for brevity)
        }
    }
}

// Debounce helper
const bookmarkUpdateTimers = {}; // bookmarkId -> pending BookmarkUpdate (removed when settled)
let bookmarkMetadataVersion = 0; // Monotonic write revision, not a lookup/cache.
let sidebarUpdateTimer = null;
let workspaceUpdateTimer = null;

class BookmarkUpdate {
    constructor(logical) {
        this.logical = logical;
        this.timer = null;
        this.writing = null;
        this.ready = false;
    }

    schedule(delay) {
        clearTimeout(this.timer);
        this.ready = false;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.save();
        }, delay);
    }

    save() {
        // A newer debounce may expire during an older API call. Queue the latest
        // value behind it: concurrent writes can otherwise finish in reverse order.
        if (this.writing) {
            this.ready = true;
            return this.writing;
        }
        this.writing = this.writePending().finally(() => {
            this.writing = null;
            if (!this.timer) delete bookmarkUpdateTimers[this.logical.bookmarkId];
        });
        return this.writing;
    }

    async writePending() {
        do {
            this.ready = false;
            const { bookmarkId, title, url, lastSavedTitle, lastSavedUrl } = this.logical;
            // Double check if we really need to update bookmark.
            if (title === lastSavedTitle && url === lastSavedUrl) continue;
            try {
                await chrome.bookmarks.update(bookmarkId, { title, url });
                // Reload retargets this pending job to the current primary record. Acknowledge the payload written, never newer values that may have arrived while this API call was in flight.
                this.logical.lastSavedTitle = title;
                this.logical.lastSavedUrl = url;
                // Version the exact ACK too, so a subtree read that started before it cannot roll back primary metadata.
                this.logical.metadataVersion = ++bookmarkMetadataVersion;
            } catch (err) {
                console.error("Failed to update bookmark", err);
            }
        } while (this.ready);
    }

    async flush() {
        // Before unloading a native tab, require acknowledgement of its latest URL and title, including updates queued during an older write.
        do {
            clearTimeout(this.timer);
            this.timer = null;
            await this.save();
        } while (this.timer);
        const { title, url, lastSavedTitle, lastSavedUrl } = this.logical;
        if (title !== lastSavedTitle || url !== lastSavedUrl) {
            throw new Error('A browser tab could not be saved. No tabs were unloaded.');
        }
    }
}

function scheduleBookmarkUpdate(logical, delay = 2000) {
    // Reuse the existing timer registry with stable bookmark identity. No entry
    // exists for an idle tab; ordinary metadata events add no session-wide scan.
    // A navigation and its save can both finish inside a slow subtree read,
    // leaving no pending job at either end. Tag the primary record so reload can
    // still recognize newer metadata without retaining completed write entries.
    logical.metadataVersion = ++bookmarkMetadataVersion;
    const update = bookmarkUpdateTimers[logical.bookmarkId] ||= new BookmarkUpdate(logical);
    update.logical = logical;
    update.schedule(delay);
}

function scheduleSidebarUpdate(windowId, sessionId, delay = 200) {
    if (sidebarUpdateTimer) {
        clearTimeout(sidebarUpdateTimer);
    }
    sidebarUpdateTimer = setTimeout(() => {
        sidebarUpdateTimer = null;
        notifySidebarStateUpdated(windowId, sessionId);
    }, delay);
}

function scheduleWorkspaceUpdate(delay = 1000) {
    if (isRestoring) return;
    if (workspaceUpdateTimer) {
        clearTimeout(workspaceUpdateTimer);
    }
    workspaceUpdateTimer = setTimeout(() => {
        workspaceUpdateTimer = null;
        trackCurrentWorkspace();
    }, delay);
}

/**
 * Ensures the root bookmark folder exists.
 * @returns {Promise<string>} The ID of the root folder.
 */
async function ensureRootFolder() {
    // Check for the new folder first
    let existing = await chrome.bookmarks.search({ title: ROOT_FOLDER_TITLE });
    let folder = existing.find(n => n.title === ROOT_FOLDER_TITLE && !n.url);
    if (folder) return folder.id;

    // Check for the old folder to migrate
    const OLD_ROOT_FOLDER_TITLE = "LazyTabs Sessions";
    existing = await chrome.bookmarks.search({ title: OLD_ROOT_FOLDER_TITLE });
    folder = existing.find(n => n.title === OLD_ROOT_FOLDER_TITLE && !n.url);
    if (folder) {
        const updated = await chrome.bookmarks.update(folder.id, { title: ROOT_FOLDER_TITLE });
        return updated.id;
    }

    // If neither exists, create it
    const created = await chrome.bookmarks.create({ title: ROOT_FOLDER_TITLE });
    return created.id;
}

/**
 * Loads a session from a bookmark folder.
 * @param {string} sessionId - The bookmark ID of the session folder.
 * @returns {Promise<Object>} The Session object.
 */
async function loadSessionFromBookmarks(sessionId) {
    console.log(`loadSessionFromBookmarks: Loading ${sessionId}`);
    const sessionNodes = await chrome.bookmarks.getSubTree(sessionId).catch(err => {
        console.error(`loadSessionFromBookmarks: getSubTree failed for ${sessionId}`, err);
        return null;
    });

    if (!sessionNodes || sessionNodes.length === 0) {
        console.error(`loadSessionFromBookmarks: Session folder ${sessionId} not found`);
        throw new Error(`Session folder ${sessionId} not found`);
    }

    const sessionFolder = sessionNodes[0];
    const children = sessionFolder.children || [];

    const logicalTabs = [];
    const groups = {};

    let index = 0;

    for (const child of children) {
        if (child.url) {
            // Direct bookmark = Top-level logical tab
            logicalTabs.push({
                logicalId: generateGuid(), // In-memory ID
                sessionId: sessionId,
                bookmarkId: child.id,
                url: child.url,
                title: child.title,
                groupId: null,
                indexInSession: index++,
                liveTabIds: [],
                lastUpdated: Date.now(),
                lastSavedTitle: child.title,
                lastSavedUrl: child.url
            });
        } else {
            // Folder = Tab Group
            const groupId = child.id;
            groups[groupId] = {
                groupId: groupId,
                sessionId: sessionId,
                title: child.title,
                indexInSession: index++
            };

            const groupChildren = child.children || [];
            for (let j = 0; j < groupChildren.length; j++) {
                const gChild = groupChildren[j];
                if (!gChild.url) continue; // Ignore nested folders (level 3)

                logicalTabs.push({
                    logicalId: generateGuid(),
                    sessionId: sessionId,
                    bookmarkId: gChild.id,
                    url: gChild.url,
                    title: gChild.title,
                    groupId: groupId,
                    indexInSession: index++, // Flattened session order
                    indexInGroup: j,
                    liveTabIds: [],
                    lastUpdated: Date.now(),
                    lastSavedTitle: gChild.title,
                    lastSavedUrl: gChild.url
                });
            }
        }
    }

    const parsedTitle = parseSessionTitle(sessionFolder.title);

    return {
        sessionId: sessionId,
        name: parsedTitle.name,
        rootFolderId: sessionFolder.parentId,
        windowId: null, // Will be set when bound
        logicalTabs: logicalTabs,
        groups: groups,
        lastSynced: Date.now(),
        lastActiveLogicalTabId: null
    };
}

/**
 * Retrieves the list of all available sessions.
 * @returns {Promise<Array<{sessionId: string, name: string}>>}
 */
async function getSessionList() {
    const rootId = await ensureRootFolder();
    const children = await chrome.bookmarks.getChildren(rootId);
    return children
        .filter(node => !node.url) // Only folders
        .map(folder => ({ sessionId: folder.id, name: parseSessionTitle(folder.title).name }));
}

function notifySidebarStateUpdated(windowId, sessionId) {
    // Debounced metadata and deferred native events must not put a previous session back in the selector after a switch.
    if (state.windowToSession[windowId] !== sessionId) return;
    const session = state.sessionsById[sessionId];
    if (!session) return;

    mru.stateChanged(windowId, sessionId);

    chrome.runtime.sendMessage({
        type: "STATE_UPDATED",
        windowId: windowId,
        session: session
    }).catch(() => {
        // Ignore error if no listeners (sidebar closed)
    });
}

/**
 * Maps a live tab to a logical tab in memory.
 */
function attachLiveTabToLogical(tab, logical) {
    state.tabToLogical[tab.id] = logical.logicalId;
    if (!logical.liveTabIds.includes(tab.id)) {
        logical.liveTabIds.push(tab.id);
    }
    if (tab.favIconUrl) {
        logical.favIconUrl = tab.favIconUrl;
    }
    // A foreground activation can precede bookmark creation/attachment. Reconcile from actual focus once identity is available.
    mru.run(mru.observeCurrent(tab.windowId));
}

/**
 * Persists the current window-session mapping to storage.
 */
async function persistState() {
    // Concurrent workspace writes (including writes from other windows) must not replace a staged destination with its still-live source.
    const windowToSession = { ...state.windowToSession };
    for (const [windowId, handoff] of sessionHandoffs) {
        if (handoff.destinationId && windowToSession[windowId] === handoff.sourceSessionId) {
            windowToSession[windowId] = handoff.destinationId;
        }
    }
    await chrome.storage.local.set({
        windowToSession,
        workspaceHistory: state.workspaceHistory,
        favoriteWorkspaces: state.favoriteWorkspaces,
        lastKnownWorkspace: state.lastKnownWorkspace,
        historySize: state.historySize
    });

    // Notify UI of history change
    chrome.runtime.sendMessage({ type: "HISTORY_UPDATED" }).catch(() => { });
}

/**
 * Binds a window to a session.
 */
async function bindWindowToSession(windowId, sessionId) {
    // 1. Load session from bookmarks
    const session = await loadSessionFromBookmarks(sessionId);
    session.windowId = windowId;

    // Update the bookmark title to include the windowId
    const newTitle = formatSessionTitle(session.name, windowId);
    // Fetch current bookmark title to check if update is needed
    const currentNodes = await chrome.bookmarks.get(sessionId);
    if (currentNodes.length > 0 && currentNodes[0].title !== newTitle) {
        await chrome.bookmarks.update(sessionId, { title: newTitle });
    }
    session.name = parseSessionTitle(newTitle).name; // Ensure in-memory name is clean

    // 2. Update global state
    state.sessionsById[sessionId] = session;
    state.windowToSession[windowId] = sessionId;

    // 3. Persist mapping
    await persistState();

    // 4. Sync existing tabs
    await syncExistingTabsInWindowToSession(windowId, sessionId);

    // 5. Notify UI
    notifySidebarStateUpdated(windowId, sessionId);

    // 6. Track Workspace
    scheduleWorkspaceUpdate();
}

async function reloadSessionAndPreserveState(sessionId, windowId) {
    // Events AND successful write ACKs advance this scalar; no snapshot of
    // unrelated pending jobs is needed to recognize metadata newer than this read.
    const metadataVersionAtStart = bookmarkMetadataVersion;
    const reloadedSession = await loadSessionFromBookmarks(sessionId);
    reloadedSession.windowId = windowId;

    // Retrieve latest session state to preserve liveTabIds
    const latestSessionState = state.sessionsById[sessionId];

    if (latestSessionState) {
        // Map old Logical IDs to new Logical IDs using Bookmark ID as the key
        const oldIdToNewId = {};
        // Canonical refresh is also used before mounting externally edited MRU results. Index once so identity preservation remains O(n), not O(n²), for large logical sessions.
        const previousByBookmark = new Map(latestSessionState.logicalTabs.map(logical => [logical.bookmarkId, logical]));
        reloadedSession.logicalTabs.forEach(newLt => {
            const oldLt = previousByBookmark.get(newLt.bookmarkId);
            if (oldLt) {
                const update = bookmarkUpdateTimers[newLt.bookmarkId];
                if (update || oldLt.metadataVersion > metadataVersionAtStart ||
                    oldLt.title !== oldLt.lastSavedTitle || oldLt.url !== oldLt.lastSavedUrl) {
                    // Bookmark structure is authoritative, but a debounced/native
                    // metadata change is newer than persisted URL/title. Carry it
                    // and its exact save acknowledgement through ID regeneration.
                    for (const field of ['url', 'title', 'favIconUrl', 'lastUpdated', 'lastSavedUrl', 'lastSavedTitle']) {
                        newLt[field] = oldLt[field];
                    }
                }
                if (update) update.logical = newLt;
                // Carry revision evidence even through a clean newer reload:
                // an overlapping older read may still be waiting to return.
                newLt.metadataVersion = oldLt.metadataVersion;
                newLt.liveTabIds = oldLt.liveTabIds;
                oldIdToNewId[oldLt.logicalId] = newLt.logicalId;

                // Update Global State Mapping (Tab -> New Logical ID)
                newLt.liveTabIds.forEach(tid => {
                    state.tabToLogical[tid] = newLt.logicalId;
                });
            }
        });

        // Preserve Active Tab State
        if (latestSessionState.lastActiveLogicalTabId) {
            const newActiveId = oldIdToNewId[latestSessionState.lastActiveLogicalTabId];
            if (newActiveId) {
                reloadedSession.lastActiveLogicalTabId = newActiveId;
            }
        }
    }

    state.sessionsById[sessionId] = reloadedSession;
    return reloadedSession;
}

/**
 * Tries to map current live tabs in the window to the session's logical tabs.
 * Creates new logical tabs (bookmarks) for unmapped live tabs.
 */
async function syncExistingTabsInWindowToSession(windowId, sessionId) {
    const tabs = (await chrome.tabs.query({ windowId })).filter(tab => !mru.isInternalTab(tab));
    return tabImportQueue.run(tabs.map(tab => tab.id), () => importExistingTabsInWindowToSession(windowId, sessionId, tabs));
}

async function importExistingTabsInWindowToSession(windowId, sessionId, tabs) {
    // Operation-local ownership, not a browsing-time index. A just-created
    // bookmark must not be claimed by another same-URL tab if another callback
    // reloads the session during import. Stable IDs also make the final attach
    // unambiguous without matching by URL a second time.
    const importedTabs = new Map(); // BookmarkId -> native tab snapshot
    let previousBookmarkId = null;

    // Rebuild tabToLogical mapping for this window from scratch
    // to ensure we are in sync with live tabs.
    // First clear old mappings for this session's tabs to avoid stale IDs.
    // Actually, safe to just overwrite.

    for (const tab of tabs) {
        const session = state.sessionsById[sessionId];
        // A queued onCreated may already have finished before this batch acquired the native ID. Reuse its primary mapping rather than save it again.
        const mappedId = state.tabToLogical[tab.id];
        const attached = mappedId && session.logicalTabs.find(logical => logical.logicalId === mappedId);
        // Find a match
        const match = attached || session.logicalTabs.find(lt =>
            lt.url === (tab.pendingUrl || tab.url) && lt.liveTabIds.length === 0 && !importedTabs.has(lt.bookmarkId)
        );

        if (match) {
            attachLiveTabToLogical(tab, match);
            importedTabs.set(match.bookmarkId, tab);
            previousBookmarkId = match.bookmarkId;

            // Map groups if applicable
            if (tab.groupId !== -1 && match.groupId) {
                // Live tab is grouped, and logical match is grouped
                state.liveGroupToBookmark[tab.groupId] = match.groupId;
            }
        } else {
            // Logic for new tabs
            // If the live tab is part of a group, we should try to place the bookmark in that group (if mapped)

            let parentId = sessionId;
            if (tab.groupId !== -1) {
                const mappedBookmarkId = await getOrCreateGroupBookmark(tab.groupId, windowId, {
                    debounce: false, reload: false, anchorBookmarkId: previousBookmarkId
                });
                if (mappedBookmarkId) {
                    parentId = mappedBookmarkId;
                }
            }

            const createdBookmark = await chrome.bookmarks.create({
                parentId: parentId,
                title: tab.title || "New Tab",
                url: tab.pendingUrl || tab.url || "about:blank"
            });

            importedTabs.set(createdBookmark.id, tab);
            previousBookmarkId = createdBookmark.id;
        }
    }

    // Final reload to ensure state matches bookmarks
    await reloadSessionAndPreserveState(sessionId, windowId);

    // Attach newly imported tabs by bookmark identity. The shared reload helper
    // preserves existing mounts; this import-local association covers new ones.
    const refreshedSession = state.sessionsById[sessionId];
    for (const logical of refreshedSession.logicalTabs) {
        const tab = importedTabs.get(logical.bookmarkId);
        if (tab) {
            attachLiveTabToLogical(tab, logical);
              // Ensure group mapping persists
            if (tab.groupId !== -1 && logical.groupId) {
                state.liveGroupToBookmark[tab.groupId] = logical.groupId;
            }
        }
    }

    // Identify active tab and update session state
    const activeTabs = await chrome.tabs.query({ windowId, active: true });
    if (activeTabs.length > 0) {
        const activeTab = activeTabs[0];
        const logicalId = state.tabToLogical[activeTab.id];
        if (logicalId) {
            refreshedSession.lastActiveLogicalTabId = logicalId;
        }
    }
}

/**
 * Workspace Tracking Logic
 */

function getCurrentWorkspaceSnapshot() {
    const sessions = [];
    // Only include sessions that are currently bound to a window
    for (const windowId of Object.keys(state.windowToSession)) {
        if (mru.isInternalWindowId(Number(windowId))) continue;
        const sessionId = state.windowToSession[windowId];
        if (sessionId && state.sessionsById[sessionId]) {
            // We store the session ID. 
            // We also store window bounds/state if possible, but that requires async calls.
            // For simplicity in this sync function, we just store session IDs.
            // The restore logic will create new windows.
            sessions.push({
                sessionId: sessionId,
                windowId: parseInt(windowId, 10) // Store for reference, but won't be reused on restore
            });
        }
    }

    // If no sessions, it's empty
    if (sessions.length === 0) return null;

    return {
        id: generateGuid(),
        timestamp: Date.now(),
        sessions: sessions,
        windowCount: sessions.length,
        sessionCount: sessions.length // One session per window in this model
    };
}

function isWorkspaceTrivial(snapshot) {
    if (!snapshot || snapshot.sessions.length === 0) return true;

    // If only one window
    if (snapshot.sessions.length === 1) {
        const session = state.sessionsById[snapshot.sessions[0].sessionId];
        if (!session) return true;

        // If session has only one tab and it's a new tab/blank
        if (session.logicalTabs.length <= 1) {
            const tab = session.logicalTabs[0];
            if (!tab || tab.url === "chrome://newtab/" || tab.url === "about:blank" || tab.url === "edge://newtab/") {
                return true;
            }
        }
    }
    return false;
}

async function enrichSnapshotWithGeometry(snapshot) {
    const windows = await chrome.windows.getAll();
    const enrichedSessions = [];

    for (const s of snapshot.sessions) {
        const win = windows.find(w => w.id === s.windowId);
        if (win) {
            const enriched = {
                ...s,
                state: win.state,
                top: win.top,
                left: win.left,
                width: win.width,
                height: win.height
            };
            // console.log('Saving window geometry:', enriched);
            enrichedSessions.push(enriched);
        } else {
            // Window not found (likely closed but not yet cleaned up from state, or race condition)
            // We exclude it from the snapshot to ensure history reflects reality.
            console.warn(`Window ${s.windowId} not found during enrichment, excluding from snapshot.`);
        }
    }

    snapshot.sessions = enrichedSessions;
    snapshot.windowCount = enrichedSessions.length;
    snapshot.sessionCount = enrichedSessions.length;

    return snapshot;
}

async function trackCurrentWorkspace() {
    if (!state.initialized || isRestoring) return;
    const generation = workspaceGeneration;

    let snapshot = getCurrentWorkspaceSnapshot();
    if (!snapshot) return;

    // Enrich with window state
    snapshot = await enrichSnapshotWithGeometry(snapshot);
    // A geometry read begun before restoration must not overwrite its recovery snapshot, even if the entire restore finished while that read was pending.
    if (isRestoring || generation !== workspaceGeneration) return;

    if (isWorkspaceTrivial(snapshot)) {
        return;
    }

    // Deduplicate or Update
    if (state.workspaceHistory.length > 0) {
        const last = state.workspaceHistory[state.workspaceHistory.length - 1];
        // Check if structure (sessions) is the same
        if (last.sessions.length === snapshot.sessions.length) {
            const lastSessionIds = new Set(last.sessions.map(s => s.sessionId));
            const currentSessionIds = new Set(snapshot.sessions.map(s => s.sessionId));
            let sameIds = true;
            for (const id of currentSessionIds) {
                if (!lastSessionIds.has(id)) {
                    sameIds = false;
                    break;
                }
            }

            if (sameIds) {
                // Structure is the same.
                // We should update the last entry with new geometry/timestamp instead of creating a new one.
                // This keeps history clean when just resizing/moving windows.

                // Check if geometry actually changed to avoid unnecessary writes
                let geometrySame = true;
                for (const s of snapshot.sessions) {
                    const lastS = last.sessions.find(ls => ls.sessionId === s.sessionId);
                    if (!lastS) { geometrySame = false; break; }

                    if (s.state !== lastS.state ||
                        s.top !== lastS.top ||
                        s.left !== lastS.left ||
                        s.width !== lastS.width ||
                        s.height !== lastS.height) {
                        geometrySame = false;
                        break;
                    }
                }

                if (geometrySame) return; // No change at all

                // Geometry changed, but structure is same -> Update in place
                last.sessions = snapshot.sessions;
                last.timestamp = snapshot.timestamp;

                state.lastKnownWorkspace = {
                    ...last,
                    isTrivial: isWorkspaceTrivial(snapshot)
                };
                await persistState();

                // Notify UI that history updated (even if just timestamp/geometry)
                chrome.runtime.sendMessage({ type: "HISTORY_UPDATED" }).catch(() => { });
                return;
            }
        }
    }

    state.workspaceHistory.push(snapshot);

    // Trim history
    if (state.workspaceHistory.length > state.historySize) {
        state.workspaceHistory = state.workspaceHistory.slice(-state.historySize);
    }

    state.lastKnownWorkspace = {
        ...snapshot,
        isTrivial: isWorkspaceTrivial(snapshot)
    };
    await persistState();
}

async function restoreWorkspace(snapshot) {
    if (isRestoring) throw new Error('Workspace restoration is already in progress');
    if (!snapshot?.sessions?.length) throw new Error('Workspace contains no sessions');
    console.log("restoreWorkspace: Starting. Setting isRestoring = true");
    isRestoring = true;
    workspaceGeneration++;
    clearTimeout(workspaceUpdateTimer);
    workspaceUpdateTimer = null;
    let restored = false;
    // Rollback keeps references only to the sessions we touch, not copies of their tab mappings. Created bridges are disposable until every replacement binds and originals close successfully.
    const replacements = [];

    try {
        const currentWindows = await chrome.windows.getAll();
        restoringWindowIds = new Set(currentWindows.filter(win => win.type === 'normal' || win.type === 'popup').map(win => win.id));
        // Validate the entire request before creating replacements. Missing or concurrently deleted sessions must never cause us to close originals.
        for (const { sessionId } of snapshot.sessions) {
            const [folder] = await chrome.bookmarks.get(sessionId);
            if (!folder || folder.url) throw new Error(`Session folder ${sessionId} not found`);
            replacements.push({ sessionId, previousSession: state.sessionsById[sessionId], previousTitle: folder.title, windowId: null });
        }

        for (const [index, sessionInfo] of snapshot.sessions.entries()) {
            const createData = {
                // Reuse the existing internal bridge: recognized from its FIRST native event and across worker restarts, never a saved blank.
                url: chrome.runtime.getURL('mru/popup.html?bridge=workspace'),
                state: sessionInfo.state || 'normal'
            };

            if (sessionInfo.state !== 'maximized' && sessionInfo.state !== 'minimized' && sessionInfo.state !== 'fullscreen') {
                if (sessionInfo.top !== undefined) createData.top = sessionInfo.top;
                if (sessionInfo.left !== undefined) createData.left = sessionInfo.left;
                if (sessionInfo.width !== undefined) createData.width = sessionInfo.width;
                if (sessionInfo.height !== undefined) createData.height = sessionInfo.height;
            }

            console.log('restoreWorkspace: Creating window with geometry:', createData);
            const win = await chrome.windows.create(createData);
            replacements[index].windowId = win.id;
            console.log('restoreWorkspace: Window created:', win.id);

            // Force maximization if needed (sometimes create doesn't apply it reliably?)
            if (sessionInfo.state === 'maximized' && win.state !== 'maximized') {
                console.log('restoreWorkspace: Forcing maximization for window', win.id);
                await chrome.windows.update(win.id, { state: 'maximized' });
            }

            // Bind session
            console.log('restoreWorkspace: Binding window', win.id, 'to session', sessionInfo.sessionId);
            await bindWindowToSession(win.id, sessionInfo.sessionId);
            console.log('restoreWorkspace: Bound successfully');
        }

        // Close old windows
        for (const win of currentWindows) {
            if (win.type === 'normal' || win.type === 'popup') {
                try {
                    await chrome.windows.remove(win.id);
                } catch (e) {
                    console.warn("Failed to close window", win.id, e);
                    // An already-closed original is harmless. A surviving original is NOT a successful replacement: delayed startup events must not see its conflicting new binding.
                    if ((await chrome.windows.getAll()).some(current => current.id === win.id)) throw e;
                }
            }
        }
        restored = true;
    } catch (error) {
        const survivingIds = new Set((await chrome.windows.getAll()).map(win => win.id));
        for (const { sessionId, previousSession, previousTitle, windowId } of replacements) {
            if (windowId === null) continue;
            // If an original was already closed before a later close failed, keep its successfully bound replacement rather than strand that session. Otherwise restore the exact original primary object/ownership.
            if (previousSession && !survivingIds.has(previousSession.windowId)) continue;
            if (previousSession) state.sessionsById[sessionId] = previousSession;
            else delete state.sessionsById[sessionId];
            delete state.windowToSession[windowId];
            await chrome.bookmarks.update(sessionId, { title: previousTitle }).catch(rollbackError => console.warn('Failed to restore session title', rollbackError));
            await chrome.windows.remove(windowId).catch(rollbackError => console.warn('Failed to close replacement bridge', windowId, rollbackError));
        }
        await persistState();
        throw error;
    } finally {
        console.log("restoreWorkspace: Finished. Setting isRestoring = false");
        restoringWindowIds = null;
        isRestoring = false;
        if (restored) scheduleWorkspaceUpdate();
    }
}

// --- Initialization ---

let initPromise = null;
let isInstallation = false;

function init(options = {}) {
    if (state.initialized) return Promise.resolve();
    if (initPromise) return initPromise;

    initPromise = (async () => {
        console.log("InfiniTabs: Background initializing...");
        try {
            await ensureRootFolder();

            if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
                chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
                    .catch(err => console.warn("setPanelBehavior failed", err));
            }

            // Restore persisted state
            const storage = await chrome.storage.local.get(['windowToSession', 'workspaceHistory', 'favoriteWorkspaces', 'lastKnownWorkspace', 'historySize', 'reloadOnRestart', 'nameSessionsWithWords', 'selectLastActiveTab', 'maxTabHistory']);
            if (storage.windowToSession) state.windowToSession = storage.windowToSession;
            if (storage.workspaceHistory) state.workspaceHistory = storage.workspaceHistory;
            if (storage.favoriteWorkspaces) state.favoriteWorkspaces = storage.favoriteWorkspaces;
            if (storage.lastKnownWorkspace) state.lastKnownWorkspace = storage.lastKnownWorkspace;
            if (storage.historySize) state.historySize = storage.historySize;
            if (storage.reloadOnRestart !== undefined) state.reloadOnRestart = storage.reloadOnRestart;
            if (storage.nameSessionsWithWords !== undefined) state.nameSessionsWithWords = storage.nameSessionsWithWords;
            if (storage.selectLastActiveTab !== undefined) state.selectLastActiveTab = storage.selectLastActiveTab;
            if (storage.maxTabHistory !== undefined) state.maxTabHistory = storage.maxTabHistory;

            // storage.session survives worker suspension, but not a browser restart. One boolean makes startup independent of which event first called init(); it stores no tabs or alternative bindings. onInstalled explicitly distinguishes install/update/reload from browser startup. The fallback keeps older test/browser adapters.
            const browserSession = await chrome.storage.session?.get('infinitabs.workspaceReady');
            const isStartup = !isInstallation && (chrome.storage.session
                ? !browserSession?.['infinitabs.workspaceReady'] : options.isStartup);
            const shouldSkipBinding = isStartup && state.reloadOnRestart && state.lastKnownWorkspace?.sessions?.length;
            console.log('InfiniTabs: Lifecycle initialization', { isInstallation, isStartup, browserSessionReady: Boolean(browserSession?.['infinitabs.workspaceReady']) });

            if (!shouldSkipBinding) {
                // Classify internal switchers from this existing window snapshot, rather than adding a tabs.query round trip for every browser window during startup.
                const windows = await chrome.windows.getAll({ populate: true });
                const rootId = await ensureRootFolder();
                const sessionFolders = await chrome.bookmarks.getChildren(rootId);

                const sessionFoldersByWindowId = {};
                for (const folder of sessionFolders) {
                    const parsed = parseSessionTitle(folder.title);
                    if (parsed.windowId) {
                        sessionFoldersByWindowId[parsed.windowId] = folder.id;
                    } else {
                        // Try to parse old format "Session - Window 12345"
                        const match = folder.title.match(/^Session - Window (\d+)$/);
                        if (match) {
                            const windowId = parseInt(match[1], 10);
                            sessionFoldersByWindowId[windowId] = folder.id;
                        }
                    }
                }

                for (const win of windows) {
                    const storedSessionId = state.windowToSession[win.id];
                    // A restored normal window can remain bridge-only until the user mounts a tab. Rebuild its EXISTING binding on a worker wake; internal popup windows still never become sessions.
                    if (await mru.isInternalWindow(win) && !(win.type === 'normal' && storedSessionId)) continue;
                    if (storedSessionId) {
                        try {
                            await bindWindowToSession(win.id, storedSessionId);
                        } catch (e) {
                            console.warn(`Could not restore session ${storedSessionId} for window ${win.id}`, e);
                            delete state.windowToSession[win.id];
                            await persistState();
                        }
                    } else if (sessionFoldersByWindowId[win.id]) {
                        // Found an existing session folder for this window
                        await bindWindowToSession(win.id, sessionFoldersByWindowId[win.id]);
                    } else {
                        // Create a new session folder
                        const baseName = generateSessionName();
                        const newSessionTitle = formatSessionTitle(baseName, win.id);
                        const created = await chrome.bookmarks.create({
                            parentId: rootId,
                            title: newSessionTitle
                        });
                        await bindWindowToSession(win.id, created.id);
                    }
                }

                // Initial workspace track
                scheduleWorkspaceUpdate(2000);
            } else {
                console.log("InfiniTabs: Auto-reload enabled. Skipping initial window binding.");
                console.log("InfiniTabs: Auto-reloading last workspace on startup...");
                // Complete replacement inside the shared initialization promise; callbacks waiting for init cannot import obsolete startup tabs.
                await restoreWorkspace(state.lastKnownWorkspace);
            }

            // A failed startup remains retryable. Publish the browser-lifetime marker only after all initialization/restoration work has succeeded.
            await chrome.storage.session?.set({ 'infinitabs.workspaceReady': true });
            state.initialized = true;
            console.log("InfiniTabs: Background initialized.");
        } catch (e) {
            console.error("InfiniTabs: Background init failed", e);
            initPromise = null; // Allow retry
            throw e;
        }
    })();

    return initPromise;
}

async function onStartupHandler() {
    await init({ isStartup: true });
}

chrome.runtime.onInstalled.addListener(details => {
    console.log('InfiniTabs: Installation event', details?.reason);
    isInstallation = true;
    return init();
});
chrome.runtime.onStartup.addListener(onStartupHandler);

// Listen for changes in local storage to update runtime configuration
chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local') {
        if (changes.reloadOnRestart) {
            state.reloadOnRestart = changes.reloadOnRestart.newValue;
        }
        if (changes.nameSessionsWithWords) {
            state.nameSessionsWithWords = changes.nameSessionsWithWords.newValue;
        }
        if (changes.selectLastActiveTab) {
            state.selectLastActiveTab = changes.selectLastActiveTab.newValue;
        }
        if (changes.maxTabHistory) {
            const parsed = parseInt(changes.maxTabHistory.newValue, 10);
            const nextMax = Number.isFinite(parsed) && parsed > 0 ? parsed : state.maxTabHistory;
            state.maxTabHistory = nextMax;
            Object.values(state.tabHistory).forEach(history => {
                if (history.length > nextMax) {
                    history.splice(0, history.length - nextMax);
                }
            });
        }
    }
});

// --- Event Listeners ---

chrome.windows.onCreated.addListener(async (window) => {
    console.log(`onCreated: Window ${window.id} created. isRestoring=${isRestoring}`);
    if (await mru.isInternalWindow(window)) return;
    if (!state.initialized) await init();

    // Suppress only windows being replaced, never unrelated new user windows.
    if (restoringWindowIds?.has(window.id)) {
        console.log(`onCreated: Suppressing for window ${window.id} due to restore.`);
        return;
    }
    // The event can have waited through initialization and window replacement.
    if (chrome.windows.get && !await chrome.windows.get(window.id).catch(() => null)) return;

    // Immediate session binding
    const windowId = window.id;
    if (!state.windowToSession[windowId]) {
        console.log(`onCreated: Binding new session for window ${windowId} immediately.`);

        try {
            const rootId = await ensureRootFolder();
            const baseName = generateSessionName();
            const newSessionTitle = formatSessionTitle(baseName, windowId);
            const created = await chrome.bookmarks.create({
                parentId: rootId,
                title: newSessionTitle
            });
            await bindWindowToSession(windowId, created.id);
        } catch (e) {
            console.error("onCreated: Failed to bind session", e);
        }
    }
});

chrome.windows.onBoundsChanged.addListener(async (window) => {
    if (mru.isInternalWindowId(window.id)) return;
    if (!state.initialized) await init();
    // Track workspace when window is moved or resized
    scheduleWorkspaceUpdate();
});

chrome.windows.onRemoved.addListener(async (windowId) => {
    if (mru.windowRemoved(windowId)) return;
    if (!state.initialized) await init();

    // If the window was tracking a session, we need to update state
    if (state.windowToSession[windowId]) {
        console.log(`Window ${windowId} closed, updating workspace history.`);
        delete state.windowToSession[windowId];
        if (isRestoring) return; // Publish only the final replacement workspace.

        // Check if all windows are closed (Clean Exit)
        if (Object.keys(state.windowToSession).length === 0) {
            console.log(state.reloadOnRestart ? 'All windows closed. Keeping the last workspace for automatic restart.' : 'All windows closed. Clearing lastKnownWorkspace to prevent false crash detection.');
            if (!state.reloadOnRestart) state.lastKnownWorkspace = null;
            await persistState();
        } else {
            // A browser quit emits several closures in succession. Debounce when auto-reload is enabled so shutdown cannot save a partial workspace; an ordinary single-window closure is still tracked after settling.
            if (state.reloadOnRestart) scheduleWorkspaceUpdate();
            else await trackCurrentWorkspace();
        }
    } else {
        // Even if not tracking a session, update workspace to ensure consistency
        scheduleWorkspaceUpdate();
    }
});

// --- Tab Group Listeners ---

chrome.tabGroups.onCreated.addListener(async (group) => {
    if (!state.initialized) await init();
    if (restoringWindowIds?.has(group.windowId)) return;
    if (state.isCreatingGroup) return; // Handled programmatically

    await getOrCreateGroupBookmark(group.id, group.windowId);
});

chrome.tabGroups.onUpdated.addListener(async (group) => {
    if (!state.initialized) await init();

    const bookmarkId = state.liveGroupToBookmark[group.id];
    if (!bookmarkId) return;

    const newTitle = formatGroupTitle(group.title, group.color);

    // Check if changed
    try {
        const nodes = await chrome.bookmarks.get(bookmarkId);
        if (nodes && nodes.length > 0 && nodes[0].title !== newTitle) {
            await chrome.bookmarks.update(bookmarkId, { title: newTitle });

            const sessionId = state.windowToSession[group.windowId];
            if (sessionId) {
                await reloadSessionAndPreserveState(sessionId, group.windowId);
                notifySidebarStateUpdated(group.windowId, sessionId);
            }
        }
    } catch (e) {
        console.error("Failed to update bookmark for group", e);
    }
});

chrome.tabGroups.onRemoved.addListener(async (group) => {
    if (!state.initialized) await init();

    const bookmarkId = state.liveGroupToBookmark[group.id];
    if (!bookmarkId) return;

    delete state.liveGroupToBookmark[group.id];

    const sessionId = state.windowToSession[group.windowId];
    if (!sessionId) {
        // Fallback: If session not found, just ensure we don't leave empty folders?
        // But safer to do nothing if we can't determine context.
        return;
    }

    try {
        const session = state.sessionsById[sessionId];
        if (!session) return; // Should be loaded if sessionId exists

        // Logical membership can lead native membership: MOVE_LOGICAL_TABS has
        // already assigned A/B to this folder while still moving their live tabs.
        // Capture ownership NOW, before reads yield and the scoped move finishes.
        // Only genuine, surviving, ungrouped native tabs can imply Ungroup. Dead
        // IDs, transfers to another group, and operation-owned IDs imply no such
        // intent. This temporary Set is built only for this removal event.
        const unownedTabIds = new Set();
        for (const logical of session.logicalTabs) {
            if (logical.groupId !== bookmarkId) continue;
            for (const id of logical.liveTabIds) {
                if (!state.syncingLiveTabIds.has(id)) unownedTabIds.add(id);
            }
        }
        const nativeTabs = await chrome.tabs.query({ windowId: group.windowId });
        if (nativeTabs.some(tab => tab.groupId === group.id)) {
            // Stale removal feedback for a group which still exists must not
            // dissolve its folder or lose the primary binding cleared above.
            if (!state.liveGroupToBookmark[group.id]) state.liveGroupToBookmark[group.id] = bookmarkId;
            return;
        }
        const children = await chrome.bookmarks.getChildren(bookmarkId);
        // A restore/move can have rebound this folder while browser reads were
        // pending. Its new native group owns it; old removal cannot flatten it.
        if (state.windowToSession[group.windowId] !== sessionId ||
            Object.values(state.liveGroupToBookmark).includes(bookmarkId)) return;

        // 1. If folder is empty, only delete it if the logical group no longer exists.
        //    When handleDeleteMountedTabsInGroup removes all mounted tabs from a group
        //    that still has a logical group entry, the folder becomes empty but should
        //    be preserved for potential future unmounted tabs or user recovery.
        if (children.length === 0) {
            const groupStillExists = session.groups[bookmarkId];
            if (!groupStillExists) {
                await chrome.bookmarks.remove(bookmarkId);
            }
        } else {
            // 2. Closing the last native member preserves all saved history even
            // if tabs.onRemoved has not cleared that member's logical ID yet.
            const wasUngrouped = nativeTabs.some(tab => tab.groupId === -1 && unownedTabIds.has(tab.id));

            if (wasUngrouped) {
                // Ungroup detected: Move children out and delete folder.
                const groupNode = await chrome.bookmarks.get(bookmarkId);
                const parentId = groupNode[0].parentId;
                const index = groupNode[0].index;

                // Move children to parent (flatten)
                for (let i = 0; i < children.length; i++) {
                    await chrome.bookmarks.move(children[i].id, { parentId: parentId, index: index + i });
                }
                await chrome.bookmarks.remove(bookmarkId);
            }
            // Else: Closed detected: Preserve folder.
        }

        await reloadSessionAndPreserveState(sessionId, group.windowId);
        notifySidebarStateUpdated(group.windowId, sessionId);
    } catch (e) {
        console.error("Failed to handle group removal", e);
    }
});

// --- Tab Listeners (Updated) ---

const pendingMounts = []; // Queue of { logicalId, windowId }

chrome.tabs.onCreated.addListener(async (tab) => {
    if (mru.isInternalTab(tab)) return;
    // Ensure init if SW woke up just for this event
    if (!state.initialized) await init();

    const windowId = tab.windowId;
    // Do not own a tab ID while waiting: destination reconciliation uses the same per-tab import queue.
    const handoff = sessionHandoffs.get(windowId);
    if (handoff) await handoff.settled;
    const imported = await tabImportQueue.run(tab.id, () => importCreatedTab(tab));
    if (imported) await removeWorkspaceBridge(windowId);
});

async function importCreatedTab(tab) {
    const windowId = tab.windowId;
    // Payloads can outlive the original window or wait behind its initial import. Recheck native existence and operation ownership BEFORE any bookmark write.
    if (restoringWindowIds?.has(windowId)) return;
    const currentTab = await chrome.tabs.get(tab.id).catch(() => null);
    if (!currentTab || currentTab.windowId !== windowId || mru.isInternalTab(currentTab)) return;
    tab = currentTab;

    const pendingIndex = pendingMounts.findIndex(p => p.windowId === windowId);
    if (pendingIndex !== -1) {
        const { logicalId } = pendingMounts[pendingIndex];
        pendingMounts.splice(pendingIndex, 1);

        const sessionId = state.windowToSession[windowId];
        if (sessionId) {
            const session = state.sessionsById[sessionId];
            if (session) {
                const logical = session.logicalTabs.find(l => l.logicalId === logicalId);
                if (logical) {
                    attachLiveTabToLogical(tab, logical);

                    // Sync Group Mapping if logical has group and live doesn't (or mismatch)
                    // If logical is in a group, we should try to put live tab in that group?
                    // This is handled in syncExistingTabsInWindowToSession usually, but here it's dynamic.
                    // If we open a logical tab that is in a group, the live tab should be grouped.
                    if (logical.groupId) {
                        await ensureLiveGroupForLogicalTab(tab.id, logical.groupId, session);
                    }

                    notifySidebarStateUpdated(windowId, sessionId);
                    return true;
                }
            }
        }
    }

    if (state.tabToLogical[tab.id]) return true;

    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;

    // Note: We use current state snapshot to calculate insertion, 
    // but we must re-fetch state later to merge correctly.
    const currentSessionSnapshot = state.sessionsById[sessionId];
    if (!currentSessionSnapshot) return;

    let insertParentId = sessionId;
    let insertIndex = null;

    // Check if new tab is in a group
    if (tab.groupId !== -1) {
        // If live tab is in a group, we want to put bookmark in the corresponding folder
        const bookmarkId = state.liveGroupToBookmark[tab.groupId];
        if (bookmarkId) {
            insertParentId = bookmarkId;
        }
        // Unknown groups resolve AFTER saving/attaching the tab below. Waiting
        // here would discard its URL/title/close events during the rename delay.
    } else if (tab.index > 0) {
        // Not grouped, try to follow neighbor
        const tabs = await chrome.tabs.query({ windowId, index: tab.index - 1 });
        if (tabs.length > 0) {
            const prevTab = tabs[0];
            const prevLogicalId = state.tabToLogical[prevTab.id];
            if (prevLogicalId) {
                const prevLogical = currentSessionSnapshot.logicalTabs.find(l => l.logicalId === prevLogicalId);
                if (prevLogical) {
                    try {
                        const nodes = await chrome.bookmarks.get(prevLogical.bookmarkId);
                        if (nodes && nodes.length > 0) {
                            const prevNode = nodes[0];
                            // If prev bookmark is in a folder (group) but new tab is NOT in a group,
                            // we must put the new bookmark after the group folder, in the session root.
                            // Unless the parent is the session root itself.

                            if (prevNode.parentId !== sessionId) {
                                // Previous bookmark is inside a subfolder (group)
                                // New tab is not in a group (checked earlier)
                                // So we place it in session root, after the group folder.

                                // Find the group folder node to determine where to insert
                                const groupFolderNodes = await chrome.bookmarks.get(prevNode.parentId);
                                if (groupFolderNodes && groupFolderNodes.length > 0) {
                                    insertParentId = sessionId;
                                    insertIndex = groupFolderNodes[0].index + 1;
                                }
                            } else {
                                // Previous bookmark is at root level
                                insertParentId = prevNode.parentId;
                                insertIndex = prevNode.index + 1;
                            }
                        }
                    } catch (e) {
                        console.warn("Could not find prev bookmark", e);
                    }
                }
            }
        }
    }

    const bookmarkData = {
        parentId: insertParentId,
        title: tab.title || "New Tab",
        url: tab.pendingUrl || tab.url || "about:blank"
    };
    if (insertIndex !== null) {
        bookmarkData.index = insertIndex;
    }

    const createdBookmark = await chrome.bookmarks.create(bookmarkData);

    // Reload session structure using helper
    await reloadSessionAndPreserveState(sessionId, windowId);

    const liveTab = await chrome.tabs.get(tab.id).catch(() => null);
    // A concurrent creation can reload identities during the native read too.
    const newLogical = state.sessionsById[sessionId]?.logicalTabs.find(l => l.bookmarkId === createdBookmark.id);
    if (newLogical && liveTab && liveTab.windowId === windowId && state.windowToSession[windowId] === sessionId) {
        attachLiveTabToLogical(liveTab, newLogical);

        // Publish active identity before another awaited write can reload it.
        if (liveTab.active) {
            state.sessionsById[sessionId].lastActiveLogicalTabId = newLogical.logicalId;
        }

        // Reads/creation/reload can miss early navigation events before the
        // mapping exists. Catch up from the latest native snapshot AFTER attach,
        // so subsequent updates and closures follow the ordinary listeners.
        const latest = { title: liveTab.title || "New Tab", url: liveTab.pendingUrl || liveTab.url || "about:blank" };
        Object.assign(newLogical, latest);
        if (latest.title !== newLogical.lastSavedTitle || latest.url !== newLogical.lastSavedUrl) {
            // Use the same reload-aware pending write as later navigation events.
            scheduleBookmarkUpdate(newLogical, 0);
        }

    }

    notifySidebarStateUpdated(windowId, sessionId);

    if (liveTab && liveTab.groupId !== -1 && state.liveGroupToBookmark[liveTab.groupId] !== insertParentId &&
        !state.syncingLiveTabIds.has(tab.id)) {
        const groupBookmarkId = await getOrCreateGroupBookmark(liveTab.groupId, windowId);
        // The tab can close, move or become owned by a logical move while the
        // shared resolver waits. Its creation payload no longer decides membership.
        const latest = await chrome.tabs.get(tab.id).catch(() => null);
        if (groupBookmarkId && latest && latest.groupId === liveTab.groupId && latest.windowId === windowId &&
            state.windowToSession[windowId] === sessionId && !state.syncingLiveTabIds.has(tab.id)) {
            const nodes = await chrome.bookmarks.get(createdBookmark.id);
            if (nodes[0] && nodes[0].parentId !== groupBookmarkId) {
                await chrome.bookmarks.move(createdBookmark.id, { parentId: groupBookmarkId });
                await reloadSessionAndPreserveState(sessionId, windowId);
                notifySidebarStateUpdated(windowId, sessionId);
            }
        }
    }
    return true;
}

async function removeWorkspaceBridge(windowId) {
    if (!chrome.runtime.getURL || switchingSessionWindows.has(windowId)) return; // A switch's bridge must survive until its source tabs are unloaded.
    const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
    // Never close the last native tab if the user's new tab already disappeared.
    if (!tabs.some(tab => !mru.isInternalTab(tab))) return;
    const bridgeIds = tabs.filter(tab => mru.isWorkspaceBridgeTab(tab)).map(tab => tab.id);
    if (bridgeIds.length) await chrome.tabs.remove(bridgeIds);
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (mru.isInternalTab(tab)) return;
    if (!state.initialized) await init();

    // A user can type a real URL into the unmapped workspace bridge instead of creating a tab. Adopt it through the same import owner; an existing creation/reconciliation owner already catches up from the latest native metadata and must not be awaited recursively here.
    if (changeInfo.url && !state.tabToLogical[tabId] && !tabImportQueue.pending.has(tabId)) {
        const handoff = sessionHandoffs.get(tab.windowId);
        if (handoff) await handoff.settled;
        const imported = await tabImportQueue.run(tabId, () => importCreatedTab(tab));
        if (imported) await removeWorkspaceBridge(tab.windowId);
        return; // Import consumed current native metadata; do not replay an older update after its awaited work.
    }

    // Consume independent metadata before ANY group-related await. Replaying
    // this event's payload after resolution would overwrite a newer navigation.
    updateLogicalTabMetadata(tabId, changeInfo, tab);

    // Event payloads are snapshots: delayed temporary group changes must not
    // overwrite the final native membership. Still process title/URL updates.
    let currentGroup = true;
    if (changeInfo.groupId !== undefined) {
        const current = await chrome.tabs.get(tabId).catch(() => null);
        currentGroup = current && current.groupId === changeInfo.groupId;
    }
    // Check if group changed
    // Individual native moves can temporarily ungroup a selected tab. While the
    // logical move owns it, the bookmark destination is authoritative; feeding
    // that intermediate group change back would undo the user's bookmark move.
    // Other updates (title, URL, etc.) have already followed their normal path.
    if (changeInfo.groupId !== undefined && currentGroup && !state.syncingLiveTabIds.has(tabId)) {
         const logicalId = state.tabToLogical[tabId];
         if (logicalId) {
             const sessionId = state.windowToSession[tab.windowId];
             if (sessionId) {
                 const session = state.sessionsById[sessionId];
                 const logical = session.logicalTabs.find(l => l.logicalId === logicalId);
                 if (logical) {
                     // Tab moved to a group or out of a group
                     let targetParentId = sessionId; // Default to root

                     if (tab.groupId !== -1) {
                         // If we are creating a group programmatically, we expect the mapping to be set.
                         // If state.isCreatingGroup is true, the bookmark creation is handled elsewhere or assumed unnecessary for this specific event flow.

                         if (state.isCreatingGroup) {
                             return;
                         }

                         // Known bindings avoid resolution entirely. For an
                         // unmapped group, recheck native membership/ownership
                         // after the debounce before importing this event.
                         targetParentId = state.liveGroupToBookmark[tab.groupId];
                         if (!targetParentId) {
                             targetParentId = await getOrCreateGroupBookmark(tab.groupId, tab.windowId);
                             const latest = await chrome.tabs.get(tabId).catch(() => null);
                             if (!latest || latest.groupId !== tab.groupId || latest.windowId !== tab.windowId ||
                                 state.windowToSession[tab.windowId] !== sessionId || state.syncingLiveTabIds.has(tabId)) {
                                 targetParentId = null;
                             }
                         }
                     } else {
                        // Tab was ungrouped (tab.groupId === -1)
                        // Wait a bit to see if the tab is being closed (race condition fix)
                        // When a tab is closed, Chrome might emit an onUpdated event with groupId: -1 right before onRemoved.
                        // If we process this immediately, we might move the bookmark to the root folder, which is incorrect if the tab is about to be deleted (logical tab should stay where it is, just unlinked).
                        setTimeout(async () => {
                            let currentTab;
                            try {
                                currentTab = await chrome.tabs.get(tabId);
                            } catch (e) {
                                // Tab is gone (closed), ignore this update
                                return;
                            }

                            // Check if tab is still mapped (onRemoved cleans up the mapping)
                            if (!state.tabToLogical[tabId]) return;

                            // Check if tab is still ungrouped (might have been added to another group quickly?)
                            if (currentTab.groupId !== -1 || state.syncingLiveTabIds.has(tabId)) return;

                            // Now safe to move
                            try {
                                const nodes = await chrome.bookmarks.get(logical.bookmarkId);
                                if (nodes[0].parentId !== targetParentId) {
                                    await chrome.bookmarks.move(logical.bookmarkId, { parentId: targetParentId });
                                    await reloadSessionAndPreserveState(sessionId, tab.windowId);
                                    notifySidebarStateUpdated(tab.windowId, sessionId);
                                }
                            } catch(e) {
                                console.error("Failed to move bookmark on group change (delayed)", e);
                            }
                        }, 100);
                        return;
                     }

                     // Move bookmark
                     try {
                         // Check current parent to avoid redundant moves
                         const nodes = await chrome.bookmarks.get(logical.bookmarkId);
                         if (targetParentId && nodes[0].parentId !== targetParentId) {
                             await chrome.bookmarks.move(logical.bookmarkId, { parentId: targetParentId });
                             await reloadSessionAndPreserveState(sessionId, tab.windowId);
                             notifySidebarStateUpdated(tab.windowId, sessionId);
                         }
                     } catch(e) {
                         console.error("Failed to move bookmark on group change", e);
                     }
                 }
             }
         }
    }

});

function updateLogicalTabMetadata(tabId, changeInfo, tab) {
    // Optimization: Ignore loading state if title/url didn't change to avoid spamming the sidebar
    if (changeInfo.status === 'loading' && !changeInfo.url && !changeInfo.title) return;

    const logicalId = state.tabToLogical[tabId];
    if (!logicalId) return;

    const windowId = tab.windowId;
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;
    const session = state.sessionsById[sessionId];

    const logical = session.logicalTabs.find(l => l.logicalId === logicalId);
    if (!logical) return;

    let changed = false;
    if (changeInfo.url && changeInfo.url !== logical.url) {
        logical.url = changeInfo.url;
        changed = true;
    }
    if (changeInfo.title && changeInfo.title !== logical.title) {
        logical.title = changeInfo.title;
        changed = true;
    }
    if (changeInfo.favIconUrl && changeInfo.favIconUrl !== logical.favIconUrl) {
        logical.favIconUrl = changeInfo.favIconUrl;
        changed = true;
    }

    if (changed) {
        logical.lastUpdated = Date.now();

        // Note: favIconUrl is not persisted to bookmarks as Chrome bookmarks don't support storing favicon (or any kind of meta) data.
        // Favicons will fall back to the /_favicon/ service after reload until live tabs reattach.
        // TODO: store favIconUrl data in a local database in the extension. More generally, the extension should have a local database to store bookmarks' metadata, which should only be metadata that is not necessary for core functionality (ie, not necessary for managing or storing or recalling sessions and workspaces and tabs and tabs groups) but can be used to improve UX (eg, favicons recall after browser close and reopening).
        scheduleBookmarkUpdate(logical); // 2s debounce to avoid rapid updates causing side effects

        // Debounce sidebar update for onUpdated events to prevent thrashing
        scheduleSidebarUpdate(windowId, sessionId);
    }
}

chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
    if (mru.isInternalWindowId(removeInfo.windowId)) return;
    if (!state.initialized) await init();

    const logicalId = state.tabToLogical[tabId];
    if (logicalId) {
        delete state.tabToLogical[tabId];

        const sessionId = state.windowToSession[removeInfo.windowId];
        if (sessionId) {
            const session = state.sessionsById[sessionId];
            if (session) {
                const logical = session.logicalTabs.find(l => l.logicalId === logicalId);
                if (logical) {
                    logical.liveTabIds = logical.liveTabIds.filter(id => id !== tabId);
                }
                notifySidebarStateUpdated(removeInfo.windowId, sessionId);
            }
        }
    }

    // Re-check active tab to update highlight
    // Wait a tick for the browser to switch focus
    setTimeout(async () => {
        const windowId = removeInfo.windowId;
        try {
            const tabs = await chrome.tabs.query({ active: true, windowId });
            if (tabs.length > 0) {
                const activeTab = tabs[0];
                const sessionId = state.windowToSession[windowId];
                if (sessionId && state.sessionsById[sessionId]) {
                    const logicalId = state.tabToLogical[activeTab.id];
                    if (logicalId) {
                        const session = state.sessionsById[sessionId];
                        session.lastActiveLogicalTabId = logicalId;
                        notifySidebarStateUpdated(windowId, sessionId);
                    }
                }
            }
        } catch (e) {
            // Window might be closed
        }
    }, 100);
});

chrome.tabs.onMoved.addListener(async (tabId, moveInfo) => {
    // Decide at event receipt, before queuing: the scoped sync may have finished
    // by the time this mutex runs. Genuine later native drags must not be ignored.
    if (state.syncingLiveTabIds.has(tabId)) return;
    // Initial sync can resolve groups using this mutex. Never wait for init
    // from inside the queue it needs to finish (cold-start native move events).
    if (!state.initialized) await init();
    moveMutex.run(async () => {
        if (!state.tabToLogical[tabId]) return;

        const windowId = moveInfo.windowId;
        const sessionId = state.windowToSession[windowId];
        if (!sessionId) return;

        // Wait a brief moment to ensure chrome.tabs.query reflects the move
        await new Promise(resolve => setTimeout(resolve, 50));

        // Always fetch latest session state inside the mutex
        const session = state.sessionsById[sessionId];
        if (!session) return;

        // Capture both sides of each identity pair from one session, before any
        // browser read can yield to this drag's own group-update/reload callback.
        // These primitive live/bookmark IDs survive logical-ID regeneration; do
        // not resolve this snapshot through mutable state.tabToLogical afterward.
        const bookmarkByLiveTabId = new Map();
        for (const logical of session.logicalTabs) {
            for (const liveTabId of logical.liveTabIds) {
                bookmarkByLiveTabId.set(liveTabId, logical.bookmarkId);
            }
        }
        const bookmarkId = bookmarkByLiveTabId.get(tabId);
        if (!bookmarkId) return;

        const tabs = await chrome.tabs.query({ windowId });
        const liveTabsInOrder = tabs;

        const movedTabIndex = liveTabsInOrder.findIndex(t => t.id === tabId);
        if (movedTabIndex === -1) return;

        const movedGroupId = tabs[movedTabIndex].groupId;

        const nativeParentId = movedGroupId === -1 ? sessionId : state.liveGroupToBookmark[movedGroupId];
        // Group listeners establish unknown mappings. Native membership, never
        // an adjacent tab's bookmark parent, decides where this tab belongs.
        if (!nativeParentId) return;

        const children = await chrome.bookmarks.getChildren(nativeParentId);
        const childById = new Map(children.map(child => [child.id, child]));
        const nativeChildren = [];
        for (const tab of liveTabsInOrder) {
            const mountedBookmarkId = bookmarkByLiveTabId.get(tab.id);
            if (!mountedBookmarkId || (movedGroupId !== -1 && tab.groupId !== movedGroupId)) continue;
            // At the session root a native group occupies its folder boundary,
            // not one of its child bookmarks. Inside a group only sibling tabs
            // participate. Ignore stale/foreign anchors outside this parent.
            const childId = movedGroupId === -1 && tab.groupId !== -1
                ? state.liveGroupToBookmark[tab.groupId] : mountedBookmarkId;
            if (!childById.has(childId) && childId !== bookmarkId) continue;
            if (nativeChildren[nativeChildren.length - 1] !== childId) nativeChildren.push(childId);
        }

        const nativeIndex = nativeChildren.indexOf(bookmarkId);
        if (nativeIndex === -1) return;
        const previous = childById.get(nativeChildren[nativeIndex - 1]);
        const next = childById.get(nativeChildren[nativeIndex + 1]);
        const current = childById.get(bookmarkId);
        const mountedChildIds = new Set(nativeChildren);
        let logicalPreviousId;
        for (const child of children) {
            if (child.id === bookmarkId) break;
            if (mountedChildIds.has(child.id)) logicalPreviousId = child.id;
        }
        // Check this bookmark's mounted predecessor, not the whole container.
        // Unrelated drags elsewhere must not replay a satisfied placement and
        // cross intervening saved-only siblings. Requiring the same predecessor
        // (rather than loose index bounds) still imports genuine immediate moves.
        if (current && logicalPreviousId === nativeChildren[nativeIndex - 1]) return;

        try {
            // Import a changed placement after its live predecessor. At the
            // group leading edge, retain the saved-only prefix by inserting
            // before its next live child. A genuine root-start drag keeps the
            // existing index-zero policy; already-satisfied placements returned
            // above retain their saved-only boundaries in either container.
            const index = previous ? previous.index + 1 : movedGroupId === -1 ? 0 : next?.index;
            await chrome.bookmarks.move(bookmarkId, {
                parentId: nativeParentId,
                ...(index !== undefined ? { index } : {})
            });
        } catch (e) {
            console.error("Failed to reconcile moved bookmark within native parent", tabId, nativeParentId, e);
        }

        // Reload session structure using helper
        await reloadSessionAndPreserveState(sessionId, windowId);
        notifySidebarStateUpdated(windowId, sessionId);
    });
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
    if (!state.windowToSession[activeInfo.windowId] && await mru.isInternalWindow({ id: activeInfo.windowId })) return;
    if (!state.initialized) await init();

    const windowId = activeInfo.windowId;
    const tabId = activeInfo.tabId;

    // Update History
    if (!state.tabHistory[windowId]) state.tabHistory[windowId] = [];
    const history = state.tabHistory[windowId];

    // Remove existing occurrence to move to end (MRU)
    const idx = history.indexOf(tabId);
    if (idx !== -1) history.splice(idx, 1);

    history.push(tabId);

    // Trim
    if (history.length > state.maxTabHistory) {
        history.shift();
    }

    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;

    const session = state.sessionsById[sessionId];
    if (!session) return;

    const logicalId = state.tabToLogical[tabId];

    if (logicalId) {
        session.lastActiveLogicalTabId = logicalId;
        notifySidebarStateUpdated(windowId, sessionId);
    }
});

// --- Message Handling ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    (async () => {
        if (message.type?.startsWith('MRU_')) {
            try { sendResponse(await mru.handleMessage(message)); }
            catch (error) { sendResponse({ error: error.message }); }
            return;
        }
        if (!state.initialized) await init();
        try {
            switch (message.type) {
                case "GET_CURRENT_SESSION_STATE": {
                    const windowId = message.windowId;
                    const sessionId = state.windowToSession[windowId];
                    if (sessionId && state.sessionsById[sessionId]) {
                        sendResponse({ session: state.sessionsById[sessionId] });
                    } else {
                        // Attempt late bind if missing
                        if (windowId) {
                            // Fix: Prevent late bind if we are restoring, to avoid race condition
                            if (isRestoring) {
                                sendResponse({ session: null });
                                return;
                            }
                            // A request may itself have retried startup and closed its original source window. Never manufacture a session for that obsolete ID.
                            if (chrome.windows.get && !await chrome.windows.get(windowId).catch(() => null)) {
                                sendResponse({ session: null });
                                return;
                            }

                            const rootId = await ensureRootFolder();
                                const baseName = generateSessionName();
                                const newSessionTitle = formatSessionTitle(baseName, windowId);
                            const created = await chrome.bookmarks.create({
                                parentId: rootId,
                                title: newSessionTitle
                            });
                            await bindWindowToSession(windowId, created.id);
                            sendResponse({ session: state.sessionsById[created.id] });
                        } else {
                            sendResponse({ session: null });
                        }
                    }
                    break;
                }
                case "GET_SESSION_LIST": {
                    const list = await getSessionList();
                    sendResponse({ sessions: list });
                    break;
                }
                case "SWITCH_SESSION": {
                    await withSessionSwitch(message.windowId, () => handleSwitchSession(message.windowId, message.sessionId));
                    sendResponse({ success: true });
                    break;
                }
                case "CREATE_EMPTY_SESSION": {
                    sendResponse(await handleCreateEmptySession(message.windowId, message.sourceSessionId, message.confirmedTabIds));
                    break;
                }
                case "DELETE_LOGICAL_GROUP": {
                    await handleDeleteLogicalGroup(message.windowId, message.groupId);
                    sendResponse({ success: true });
                    break;
                }
                case "DELETE_MOUNTED_TABS_IN_GROUP": {
                    await handleDeleteMountedTabsInGroup(message.windowId, message.groupId);
                    sendResponse({ success: true });
                    break;
                }
                case "RENAME_SESSION": {
                    await handleRenameSession(message.sessionId, message.newName);
                    sendResponse({ success: true });
                    break;
                }
                case "FOCUS_OR_MOUNT_TAB": {
                    await focusOrMountLogicalTab(message.windowId, message.logicalId);
                    sendResponse({ success: true });
                    break;
                }
                case "UNMOUNT_ALL_EXCEPT": {
                    await handleUnmountAllExcept(message.windowId, message.logicalIdsToKeep);
                    sendResponse({ success: true });
                    break;
                }
                case "UNMOUNT_LOGICAL_TAB": {
                    await handleUnmountLogicalTab(message.windowId, message.logicalId);
                    sendResponse({ success: true });
                    break;
                }
                case "DELETE_LOGICAL_TAB": {
                    await handleDeleteLogicalTab(message.windowId, message.logicalId);
                    sendResponse({ success: true });
                    break;
                }
                case "ADD_NEW_TAB": {
                    await handleAddNewTab(message.windowId, message.ctrlKey);
                    sendResponse({ success: true });
                    break;
                }
                case "MOVE_LOGICAL_TABS": {
                    await handleMoveLogicalTabs(
                        message.windowId,
                        message.logicalIds,
                        message.targetLogicalId,
                        message.position
                    );
                    sendResponse({ success: true });
                    break;
                }
                case "GET_WORKSPACE_HISTORY": {
                    sendResponse({
                        history: state.workspaceHistory,
                        favorites: state.favoriteWorkspaces
                    });
                    break;
                }
                case "RESTORE_WORKSPACE": {
                    // message.snapshotId, message.type ('history' or 'favorite')
                    let snapshot;
                    if (message.source === 'favorite') {
                        snapshot = state.favoriteWorkspaces.find(s => s.id === message.snapshotId);
                    } else {
                        snapshot = state.workspaceHistory.find(s => s.id === message.snapshotId);
                    }

                    if (snapshot) {
                        console.log("Restoring snapshot:", JSON.stringify(snapshot, null, 2));
                        await restoreWorkspace(snapshot);
                        sendResponse({ success: true });
                    } else if (message.snapshot) {
                        // Direct snapshot object (e.g. from crash recovery)
                        console.log("Restoring direct snapshot:", JSON.stringify(message.snapshot, null, 2));
                        await restoreWorkspace(message.snapshot);
                        sendResponse({ success: true });
                    } else {
                        sendResponse({ error: "Snapshot not found" });
                    }
                    break;
                }
                case "SAVE_FAVORITE_WORKSPACE": {
                    let snapshot = getCurrentWorkspaceSnapshot();
                    if (snapshot) {
                        snapshot = await enrichSnapshotWithGeometry(snapshot);
                        snapshot.name = message.name;
                        snapshot.id = generateGuid(); // New ID for the favorite entry
                        state.favoriteWorkspaces.unshift(snapshot); // Add to top
                        await persistState();
                        sendResponse({ success: true });
                    } else {
                        sendResponse({ error: "Current workspace is empty" });
                    }
                    break;
                }
                case "SEARCH_ALL_SESSIONS": {
                    const results = await searchAllSessions(message.query);
                    sendResponse({ results });
                    break;
                }
                case "CHECK_CRASH_STATUS": {
                    // Heuristic:
                    // 1. We have a lastKnownWorkspace
                    // 2. It is "rich" (not trivial)
                    // 3. Current state is "trivial"

                    const last = state.lastKnownWorkspace;
                    if (!last) {
                        sendResponse({ crashed: false });
                        break;
                    }

                    // Use persisted 'isTrivial' flag if available (robust for 1-window crash detection)
                    // Fallback to calculation for older states (might fail for 1-window case due to missing loaded sessions)
                    const lastWasTrivial = (last.isTrivial !== undefined)
                        ? last.isTrivial
                        : isWorkspaceTrivial(last);

                    const current = getCurrentWorkspaceSnapshot();
                    const currentIsTrivial = isWorkspaceTrivial(current);

                    if (!lastWasTrivial && currentIsTrivial) {
                        sendResponse({ crashed: true, lastWorkspace: last });
                    } else {
                        sendResponse({ crashed: false });
                    }
                    break;
                }
            }
        } catch (error) {
            console.error("Message handler error", error);
            sendResponse({ error: error.message });
        }
    })();
    return true;
});


// --- Actions Implementation ---

async function handleRenameSession(sessionId, newName) {
    const session = state.sessionsById[sessionId];
    const windowId = session ? session.windowId : null;

    // If we don't have the session loaded, we need to get the bookmark to find the windowId
    if (!windowId) {
        try {
            const nodes = await chrome.bookmarks.get(sessionId);
            if (nodes && nodes.length > 0) {
                const parsed = parseSessionTitle(nodes[0].title);
                // Update with windowId if present, otherwise just use the new name
                const newTitle = parsed.windowId
                    ? formatSessionTitle(newName, parsed.windowId)
                    : newName;
                await chrome.bookmarks.update(sessionId, { title: newTitle });
            }
        } catch (e) {
            console.warn("Could not find bookmark to rename", e);
        }
    } else {
        await chrome.bookmarks.update(sessionId, { title: formatSessionTitle(newName, windowId) });
    }

    // Update in-memory state if session is loaded
    if (session) {
        session.name = newName;
        if (session.windowId) {
            notifySidebarStateUpdated(session.windowId, sessionId);
        }
    }
}

async function handleSwitchSession(windowId, newSessionId) {
    const oldSessionId = state.windowToSession[windowId];
    let placeholderTabId = null;
    if (oldSessionId) {
        const oldSession = state.sessionsById[oldSessionId];
        const placeholder = await chrome.tabs.create({ windowId, url: "about:blank", active: true });
        placeholderTabId = placeholder.id;

        const tabs = await chrome.tabs.query({ windowId });
        const toClose = tabs.filter(t => t.id !== placeholder.id).map(t => t.id);
        if (toClose.length > 0) {
            await chrome.tabs.remove(toClose);
        }

        for (const tid of toClose) delete state.tabToLogical[tid];
    }

    await bindWindowToSession(windowId, newSessionId);

    const newSession = state.sessionsById[newSessionId];
    let targetLogical = null;
    // Sync recovers the active placeholder too, but it is not the user's choice in
    // the destination session. Skip only this live ID, retaining saved blank pages
    // and the existing first-logical fallback (including the empty-session case).
    if (newSession.lastActiveLogicalTabId &&
        newSession.lastActiveLogicalTabId !== state.tabToLogical[placeholderTabId]) {
        targetLogical = newSession.logicalTabs.find(l => l.logicalId === newSession.lastActiveLogicalTabId);
    }
    if (!targetLogical && newSession.logicalTabs.length > 0) {
        targetLogical = newSession.logicalTabs[0];
    }

    if (targetLogical) {
        await focusOrMountLogicalTab(windowId, targetLogical.logicalId);
    }
}

async function withSessionSwitch(windowId, operation) {
    if (switchingSessionWindows.has(windowId)) throw new Error('A session switch is already in progress in this window');
    switchingSessionWindows.add(windowId);
    try {
        return await operation();
    } finally {
        switchingSessionWindows.delete(windowId);
    }
}

function getLogicalTabsById(sessionId) {
    return new Map(state.sessionsById[sessionId].logicalTabs.map(logical => [logical.logicalId, logical]));
}

async function saveTabsBeforeUnloading(windowId, sessionId, tabs) {
    // Wait for any onCreated import already owning these IDs. Reconcile only still-unmapped tabs so existing identities, including same-URL siblings, are preserved.
    await tabImportQueue.run(tabs.map(tab => tab.id), async () => {
        const missing = tabs.filter(tab => !state.tabToLogical[tab.id]);
        if (missing.length) await importExistingTabsInWindowToSession(windowId, sessionId, missing);
    });

    const latest = new Map((await chrome.tabs.query({ windowId })).map(tab => [tab.id, tab]));
    const logicalById = getLogicalTabsById(sessionId);
    const saves = new Set();
    for (const { id } of tabs) {
        const tab = latest.get(id);
        if (!tab || mru.isInternalTab(tab)) continue;
        const logical = logicalById.get(state.tabToLogical[id]);
        if (!logical) throw new Error('A browser tab could not be saved. No tabs were unloaded.');
        const url = tab.pendingUrl || tab.url || logical.url;
        const title = tab.title || logical.title;
        if (url !== logical.url || title !== logical.title) {
            Object.assign(logical, { url, title, lastUpdated: Date.now() });
            scheduleBookmarkUpdate(logical);
        }
        const pending = bookmarkUpdateTimers[logical.bookmarkId];
        if (pending) {
            // Even an apparent match can be overwritten by an older payload that has not been acknowledged yet.
            saves.add(pending);
        } else if (logical.url !== logical.lastSavedUrl || logical.title !== logical.lastSavedTitle) {
            // A failed debounce may already have retired its job; retry through the same writer, never by writing around an in-flight bookmark update.
            saves.add(bookmarkUpdateTimers[logical.bookmarkId] = new BookmarkUpdate(logical));
        }
    }
    await Promise.all([...saves].map(update => update.flush()));
}

async function handleCreateEmptySession(windowId, sourceSessionId, confirmedTabIds) {
    return withSessionSwitch(windowId, () => createEmptySession(windowId, sourceSessionId, confirmedTabIds));
}

async function createEmptySession(windowId, sourceSessionId, confirmedTabIds) {
    const assertSource = () => {
        if (isRestoring || !sourceSessionId || state.windowToSession[windowId] !== sourceSessionId) {
            throw new Error('The current session has changed. Try again from the sidebar.');
        }
    };
    assertSource();
    let folder;
    let bridge;
    let releaseHandoff;
    const finishHandoff = () => {
        if (!releaseHandoff) return;
        sessionHandoffs.delete(windowId);
        releaseHandoff();
        releaseHandoff = null;
    };
    try {
        const confirmed = new Set(confirmedTabIds);
        const confirmationFor = tabs => {
            const ids = tabs.map(tab => tab.id);
            return (confirmedTabIds || ids.length > 1) && ids.some(id => !confirmed.has(id)) ? { confirmationRequired: ids } : null;
        };
        const tabs = (await chrome.tabs.query({ windowId })).filter(tab => !mru.isInternalTab(tab));
        const confirmation = confirmationFor(tabs);
        if (confirmation) return confirmation;
        assertSource();
        await saveTabsBeforeUnloading(windowId, sourceSessionId, tabs);

        // Prepare an unsaved native tab before closing anything, so Chrome never closes the window as a side effect.
        const rootId = await ensureRootFolder();
        folder = await chrome.bookmarks.create({ parentId: rootId, title: formatSessionTitle(generateSessionName(), windowId) });
        const destination = await loadSessionFromBookmarks(folder.id);
        destination.windowId = windowId;
        bridge = await chrome.tabs.create({ windowId, url: `${chrome.runtime.getURL('mru/popup.html?bridge=workspace')}#new-session`, active: false });
        assertSource();
        // Establish durable ownership before asking Chrome to remove tabs. Keep source ownership in memory until the final safety check and native unload both succeed.
        const settled = new Promise(resolve => { releaseHandoff = resolve; });
        sessionHandoffs.set(windowId, { settled, sourceSessionId, destinationId: folder.id });
        await persistState();

        const [sourceTree] = await chrome.bookmarks.getSubTree(sourceSessionId);
        const canonical = new Map();
        const visit = node => {
            canonical.set(node.id, node);
            for (const child of node.children || []) visit(child);
        };
        visit(sourceTree);
        const current = await chrome.tabs.query({ windowId });
        const browsing = current.filter(tab => !mru.isInternalTab(tab));
        assertSource();
        const savedIds = new Set(tabs.map(tab => tab.id));
        if (browsing.some(tab => !savedIds.has(tab.id))) {
            const updatedConfirmation = confirmationFor(browsing);
            if (updatedConfirmation) return updatedConfirmation;
            throw new Error('The browser tabs changed. Try again to save the current tabs.');
        }
        if (!current.some(tab => tab.id === bridge.id && mru.isWorkspaceBridgeTab(tab))) {
            throw new Error('The replacement tab is no longer available. No tabs were unloaded.');
        }
        // A cached acknowledgement alone is insufficient: bookmarks may have been changed or deleted outside InfiniTabs. Check their actual URL, title and membership in this source tree.
        const logicalById = getLogicalTabsById(sourceSessionId);
        if (browsing.some(tab => {
            const logical = logicalById.get(state.tabToLogical[tab.id]);
            const bookmark = canonical.get(logical?.bookmarkId);
            const url = tab.pendingUrl || tab.url || logical?.url;
            const title = tab.title || logical?.title;
            const parent = tab.groupId === -1 ? sourceSessionId : state.liveGroupToBookmark[tab.groupId];
            return !bookmark?.url || bookmark.url !== url || bookmark.title !== title || bookmark.parentId !== parent ||
                bookmarkUpdateTimers[bookmark.id];
        })) {
            throw new Error('A browser tab or its bookmark changed while saving. No tabs were unloaded; try again.');
        }

        const closingIds = current.filter(tab => tab.id !== bridge.id).map(tab => tab.id);
        if (closingIds.length) await chrome.tabs.remove(closingIds);
        assertSource();
        const closed = new Set(closingIds);
        for (const logical of state.sessionsById[sourceSessionId].logicalTabs) {
            logical.liveTabIds = logical.liveTabIds.filter(id => !closed.has(id));
        }
        for (const id of closed) delete state.tabToLogical[id];
        state.sessionsById[folder.id] = destination;
        state.windowToSession[windowId] = folder.id;
        finishHandoff();
        // A tab opened after the final inventory belongs to the destination, not to the list the user approved for unloading.
        await syncExistingTabsInWindowToSession(windowId, folder.id);
        notifySidebarStateUpdated(windowId, folder.id);
        scheduleWorkspaceUpdate();
        return { success: true };
    } finally {
        try {
            // A failed or stale request must not leave an unused folder in the selector or remove a folder still referenced by durable storage.
            if (folder && state.windowToSession[windowId] !== folder.id) {
                const handoff = sessionHandoffs.get(windowId);
                if (handoff) {
                    handoff.destinationId = null;
                    await persistState();
                }
                await chrome.bookmarks.remove(folder.id).catch(error => console.warn('Could not clean up unused session', error));
            }
        } finally {
            finishHandoff();
            if (bridge) {
                const remaining = await chrome.tabs.query({ windowId }).catch(() => []);
                if (remaining.some(tab => !mru.isInternalTab(tab)) && remaining.some(tab => tab.id === bridge.id && mru.isWorkspaceBridgeTab(tab))) {
                    await chrome.tabs.remove(bridge.id).catch(error => console.warn('Could not clean up session placeholder', error));
                }
            }
        }
    }
}

async function focusOrMountLogicalTab(windowId, logicalId) {
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;
    const session = state.sessionsById[sessionId];
    const logical = session.logicalTabs.find(l => l.logicalId === logicalId);
    if (!logical) return;

    if (logical.liveTabIds.length > 0) {
        const tabId = logical.liveTabIds[0];
        try {
            await chrome.tabs.update(tabId, { active: true });
            await chrome.windows.update(windowId, { focused: true });
        } catch (e) {
            logical.liveTabIds = [];
            await focusOrMountLogicalTab(windowId, logicalId);
        }
    } else {
        const pendingEntry = { logicalId, windowId };
        pendingMounts.push(pendingEntry);

        // Calculate smart insert index
        // Look for the closest left-side neighbor that is live
        const currentIdx = session.logicalTabs.findIndex(l => l.logicalId === logicalId);
        let insertIndex = 0; // default leftmost

        if (currentIdx > 0) {
            for (let i = currentIdx - 1; i >= 0; i--) {
                const prevLogical = session.logicalTabs[i];
                if (prevLogical.liveTabIds.length > 0) {
                    // Found a live neighbor
                    // Get its live tab index
                    try {
                        const prevLiveTabId = prevLogical.liveTabIds[0]; // assume first
                        const prevLiveTab = await chrome.tabs.get(prevLiveTabId);
                        insertIndex = prevLiveTab.index + 1;
                    } catch (e) { }
                    break;
                }
            }
        }

        try {
            const tab = await chrome.tabs.create({
                windowId,
                url: logical.url,
                active: true,
                index: insertIndex
            });

            const idx = pendingMounts.indexOf(pendingEntry);
            if (idx !== -1) {
                pendingMounts.splice(idx, 1);
                attachLiveTabToLogical(tab, logical);

                // If the bookmark is in a group, we should add the live tab to a group
                if (logical.groupId) {
                    await ensureLiveGroupForLogicalTab(tab.id, logical.groupId, session);
                }

                notifySidebarStateUpdated(windowId, sessionId);
            }
        } catch (e) {
            const idx = pendingMounts.indexOf(pendingEntry);
            if (idx !== -1) pendingMounts.splice(idx, 1);
            console.error("Failed to create tab", e);
        }
    }

    session.lastActiveLogicalTabId = logicalId;
    notifySidebarStateUpdated(windowId, sessionId);
}

async function handleAddNewTab(windowId, ctrlKey) {
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;

    // Find the active live tab to decide where the new tab should be inserted.
    const activeTabs = await chrome.tabs.query({ windowId, active: true });
    const activeTab = activeTabs.length > 0 ? activeTabs[0] : null;

    let insertIndex;
    let groupId;

    if (activeTab) {
        if (!ctrlKey) {
            // No Ctrl: insert right after the active tab and inherit its group when present.
            insertIndex = activeTab.index + 1;
            groupId = activeTab.groupId !== -1 ? activeTab.groupId : undefined;
        } else {
            if (activeTab.groupId !== -1) {
                // Ctrl + grouped active tab: append after the last tab in that group.
                const groupTabs = await chrome.tabs.query({ windowId, groupId: activeTab.groupId });
                let highestIndex = -1;
                for (const t of groupTabs) {
                    if (t.index > highestIndex) highestIndex = t.index;
                }
                insertIndex = highestIndex + 1;
                groupId = activeTab.groupId;
            } else {
                // Ctrl + ungrouped active tab: omit index so Chrome opens at the window end.
                insertIndex = undefined;
                groupId = undefined;
            }
        }
    }

    try {
        const createProps = { windowId, url: 'chrome://newtab/', active: true };
        // When index is undefined we intentionally let Chrome choose the insertion point.
        if (insertIndex !== undefined) {
            createProps.index = insertIndex;
        }

        const newTab = await chrome.tabs.create(createProps);

        // Grouping is applied after creation because the tab ID is only known post-create.
        if (groupId !== undefined) {
            await chrome.tabs.group({ tabIds: newTab.id, groupId: groupId });
        }
    } catch (e) {
        console.error("Failed to add new tab", e);
    }
}

async function handleDeleteLogicalTab(windowId, logicalId) {
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;
    const session = state.sessionsById[sessionId];

    const logicalIndex = session.logicalTabs.findIndex(l => l.logicalId === logicalId);
    if (logicalIndex === -1) return;
    const logical = session.logicalTabs[logicalIndex];

    // Remove bookmark
    try {
        await chrome.bookmarks.remove(logical.bookmarkId);
    } catch (e) {
        console.error("Failed to delete bookmark", e);
    }

    // Remove from session model
    session.logicalTabs.splice(logicalIndex, 1);

    // Cleanup live tab mappings and close live tabs
    if (logical.liveTabIds && logical.liveTabIds.length > 0) {
        // Switch tab if active tab is being closed
        const activeTab = await chrome.tabs.query({ active: true, windowId }).then(tabs => tabs[0]);
        if (activeTab && logical.liveTabIds.includes(activeTab.id)) {
            await activatePreviousTab(windowId, logical.liveTabIds);
        }

        // Close live tabs as requested
        try {
            await chrome.tabs.remove(logical.liveTabIds);
        } catch (e) {
            console.warn("Failed to close live tabs", e);
        }

        logical.liveTabIds.forEach(tid => {
            delete state.tabToLogical[tid];
        });
    }

    notifySidebarStateUpdated(windowId, sessionId);
}

/**
 * Closes live browser tabs and cleans up their state mappings.
 * Shared helper used by both handleDeleteLogicalGroup and handleDeleteMountedTabsInGroup
 * to avoid duplicating the active-tab switching, tab closing, and tabToLogical cleanup logic.
 *
 * @param {number[]} liveTabIds - Array of live browser tab IDs to close
 * @param {number} windowId - The window ID for active-tab context
 * @param {string} warnLabel - Label for console.warn messages (caller-specific context)
 * @returns {Promise<void>}
 */
async function closeLiveTabsAndCleanup(liveTabIds, windowId, warnLabel) {
    if (liveTabIds.length === 0) return;

    // Switch away from the active tab first if it is among those being closed,
    // to avoid the browser jumping to an unpredictable tab
    const activeTab = await chrome.tabs.query({ active: true, windowId }).then(tabs => tabs[0]);
    if (activeTab && liveTabIds.includes(activeTab.id)) {
        await activatePreviousTab(windowId, liveTabIds);
    }

    try {
        await chrome.tabs.remove(liveTabIds);
    } catch (e) {
        console.warn(`Failed to close live tabs${warnLabel ? ' ' + warnLabel : ''}`, e);
    }

    // Clean up reverse-mapping from browser tab ID to logical tab ID
    liveTabIds.forEach(tid => {
        delete state.tabToLogical[tid];
    });
}

async function handleDeleteLogicalGroup(windowId, groupId) {
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;
    const session = state.sessionsById[sessionId];
    if (!session) return;

    const group = session.groups[groupId];
    if (!group) return;

    // 1. Remove bookmark folder and all its children
    try {
        await chrome.bookmarks.removeTree(groupId);
    } catch (e) {
        console.error("Failed to delete bookmark group", e);
    }

    // 2. Collect live tab IDs from all logical tabs in this group
    //    so their browser counterparts can be closed
    const tabsInGroup = session.logicalTabs.filter(t => t.groupId === groupId);
    const liveTabsToClose = tabsInGroup.flatMap(t => t.liveTabIds || []);

    // 3. Close live browser tabs and clean up mappings
    await closeLiveTabsAndCleanup(liveTabsToClose, windowId, "for deleted group");

    // 4. Clean up live-group-to-bookmark mapping
    const liveGroupId = Object.keys(state.liveGroupToBookmark).find(k => state.liveGroupToBookmark[k] === groupId);
    if (liveGroupId) {
        delete state.liveGroupToBookmark[liveGroupId];
    }

    await reloadSessionAndPreserveState(sessionId, windowId);
    notifySidebarStateUpdated(windowId, sessionId);
}

async function handleDeleteMountedTabsInGroup(windowId, groupId) {
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;
    const session = state.sessionsById[sessionId];
    if (!session) return;

    const group = session.groups[groupId];
    if (!group) return;

    // Select logical (mounted) tabs that still have liveTabIds — these are the
    // browser tabs that must be closed and whose per-tab bookmarks must be removed.
    // Unmounted tabs (liveTabIds empty) are left untouched in the group.
    const tabsInGroupWithLiveTabs = session.logicalTabs.filter(t => t.groupId === groupId && t.liveTabIds && t.liveTabIds.length > 0);

    // Remove per-tab bookmarks for mounted tabs.
    // We only remove individual bookmarks here, NOT the group folder — the group
    // folder is preserved so that unmounted tabs or metadata remain available for
    // reuse or user recovery.
    for (const t of tabsInGroupWithLiveTabs) {
        try {
            await chrome.bookmarks.remove(t.bookmarkId);
        } catch (e) {
            console.error("Failed to delete bookmark for mounted tab in group", e);
        }
    }

    // Collect all live tab IDs from the mounted tabs we are about to close
    const liveTabsToClose = tabsInGroupWithLiveTabs.flatMap(t => t.liveTabIds);

    // Remove mounted tabs from the session model, leaving unmounted tabs intact
    session.logicalTabs = session.logicalTabs.filter(t => !(t.groupId === groupId && t.liveTabIds && t.liveTabIds.length > 0));

    // Close live browser tabs and switch away from active tab if needed
    await closeLiveTabsAndCleanup(liveTabsToClose, windowId, "for deleted mounted tabs in group");

    // Notice we DO NOT delete the group bookmark folder — only the per-tab bookmarks.
    // The group folder is preserved for unmounted tabs and potential user recovery.
    await reloadSessionAndPreserveState(sessionId, windowId);
    notifySidebarStateUpdated(windowId, sessionId);
}

async function handleUnmountLogicalTab(windowId, logicalId) {
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;
    const session = state.sessionsById[sessionId];

    const logical = session.logicalTabs.find(l => l.logicalId === logicalId);
    if (!logical) return;

    if (logical.liveTabIds.length > 0) {
        const toClose = [...logical.liveTabIds];
        logical.liveTabIds = [];

        // Switch tab if active tab is being closed
        const activeTab = await chrome.tabs.query({ active: true, windowId }).then(tabs => tabs[0]);
        if (activeTab && toClose.includes(activeTab.id)) {
            await activatePreviousTab(windowId, toClose);
        }

        try {
            await chrome.tabs.remove(toClose);
        } catch (e) {
            console.warn("Failed to close live tabs", e);
        }

        toClose.forEach(tid => delete state.tabToLogical[tid]);
        notifySidebarStateUpdated(windowId, sessionId);
    }
}

async function handleMoveLogicalTabs(windowId, logicalIds, targetLogicalId, position) {
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;
    const session = state.sessionsById[sessionId];
    if (!session) return;

    // Validate target
    // targetLogicalId might be a logicalTabId OR a groupId (string)
    // We need to resolve to a bookmark node.
    let targetBookmarkId = null;
    let targetIsGroup = false;

    // Check if target is a group in the session
    if (session.groups[targetLogicalId]) {
        targetBookmarkId = targetLogicalId; // GroupId is the bookmark ID for the folder
        targetIsGroup = true;
    } else {
        const targetLogical = session.logicalTabs.find(l => l.logicalId === targetLogicalId);
        if (targetLogical) {
            targetBookmarkId = targetLogical.bookmarkId;
        } else {
            // Maybe target is the session itself?
            if (targetLogicalId === sessionId) {
                targetBookmarkId = sessionId;
                targetIsGroup = true;
            }
        }
    }

    if (!targetBookmarkId) return;

    // Collect bookmark IDs to move
    const logicalTabsById = new Map(session.logicalTabs.map(tab => [tab.logicalId, tab]));
    const bookmarksToMove = [];
    for (const lid of logicalIds) {
        const l = logicalTabsById.get(lid);
        if (l) {
            bookmarksToMove.push(l.bookmarkId);
        } else {
            // Could be a group move? Not implemented in UI yet but good to be safe
            // For now assume only tabs.
            const g = session.groups[lid];
            if (g) {
                bookmarksToMove.push(g.groupId); // Move the folder
            }
        }
    }

    if (bookmarksToMove.length === 0) return;

    // Determine destination parent and index
    let parentId, index;

    if (position === 'inside') {
        // Must be a folder/group
        parentId = targetBookmarkId;
        // Append to end
        // Getting children count is async
        const children = await chrome.bookmarks.getChildren(parentId);
        index = children.length;
    } else {
        // 'before' or 'after' relative to target
        const targetNodes = await chrome.bookmarks.get(targetBookmarkId);
        if (!targetNodes || targetNodes.length === 0) return;
        const targetNode = targetNodes[0];
        parentId = targetNode.parentId;

        if (position === 'before') {
            index = targetNode.index;
        } else {
            index = targetNode.index + 1;
        }
    }

    // Ownership starts before logical membership changes, not after the first
    // native read. A closing destination member can remove its native group in
    // that gap too; A/B's new logical parent must not masquerade as Ungroup.
    const syncingTabIds = logicalIds.flatMap(id => logicalTabsById.get(id)?.liveTabIds || []);
    syncingTabIds.forEach(id => state.syncingLiveTabIds.add(id));
    try {
        await moveBookmarksAndLiveTabs(windowId, sessionId, bookmarksToMove, parentId, index);
    } finally {
        syncingTabIds.forEach(id => state.syncingLiveTabIds.delete(id));
    }
}

async function moveBookmarksAndLiveTabs(windowId, sessionId, bookmarksToMove, parentId, index) {
    // Insert backwards at one boundary, then use the actual resulting index as
    // the next boundary. Chrome adjusts bookmark indices when removing a sibling
    // before the destination; incrementing a stale index splits forward moves.
    for (let i = bookmarksToMove.length - 1; i >= 0; i--) {
        const bid = bookmarksToMove[i];
        const moved = await chrome.bookmarks.move(bid, { parentId, index });
        index = moved.index;
    }

    // Update state using helper
    const reloadedSession = await reloadSessionAndPreserveState(sessionId, windowId);

    // Reload generates fresh logical IDs. Bookmark identity survives the move, so
    // resolve moved tabs once from the new snapshot instead of reusing UI IDs.
    const movedBookmarkIds = new Set(bookmarksToMove);
    const movedTabs = reloadedSession.logicalTabs.filter(tab => movedBookmarkIds.has(tab.bookmarkId));

    // Sync Live Tabs Order
    // Move corresponding live tabs to match new logical position

    // We moved bookmark(s). Now we need to reorder live tabs to match the new logical order.
    // Strategy:
    // 1. Identify where we moved the logical tabs in the new session.
    // 2. Find the closest preceding logical tab that has a live tab (anchor).
    // 3. Move the live tabs of the moved logical tabs to after the anchor.

    // We can assume that dragging a set of tabs keeps them contiguous in the destination.
    // movedBookmarkIds contains the stable identities of the moved tabs.
    // reloadedSession has the new order.

    // Find the first moved tab in the new order
    let firstMovedIndex = -1;
    for (let i = 0; i < reloadedSession.logicalTabs.length; i++) {
        if (movedBookmarkIds.has(reloadedSession.logicalTabs[i].bookmarkId)) {
            firstMovedIndex = i;
            break;
        }
    }

    if (firstMovedIndex !== -1) {
        // Keep preceding candidates so a closing anchor can fall back to the
        // nearest surviving predecessor (or the beginning of the window).
        const anchorIds = reloadedSession.logicalTabs.slice(0, firstMovedIndex)
            .flatMap(tab => tab.liveTabIds).reverse();

        // Collect all live tab IDs for the moved logical tabs (in order)
        const liveTabsToMove = movedTabs.flatMap(tab => tab.liveTabIds);

        if (liveTabsToMove.length > 0) {
            const currentLiveTabs = await Promise.all(
                liveTabsToMove.map(tid => chrome.tabs.get(tid).catch(() => null))
            );
            const validTabs = currentLiveTabs.filter(t => t && t.windowId === windowId);

            try {
                const relevantIds = new Set([...anchorIds, ...validTabs.map(tab => tab.id)]);
                const survivingIds = async () => new Set((await chrome.tabs.query({ windowId }))
                    .filter(tab => relevantIds.has(tab.id)).map(tab => tab.id));
                let knownIds = await survivingIds();
                // Insert backwards after the same live anchor. Unlike bookmarks,
                // tabs.move takes a final index: removing a tab before the anchor
                // shifts that anchor left by one. Read current indices because
                // grouping and every preceding move can change them. Individual
                // moves also preserve selection order for noncontiguous inputs.
                while (true) {
                    let anchorOffset = 0;
                    for (let i = validTabs.length - 1; i >= 0; i--) {
                        if (!knownIds.has(validTabs[i].id)) continue;
                        try {
                            const tab = await chrome.tabs.get(validTabs[i].id);
                            if (tab.windowId !== windowId) continue;
                            let anchor = null;
                            while (anchorOffset < anchorIds.length) {
                                anchor = await chrome.tabs.get(anchorIds[anchorOffset]).catch(() => null);
                                if (anchor && anchor.windowId === windowId) break;
                                anchor = null;
                                anchorOffset++;
                            }
                            const targetIndex = anchor ? anchor.index + (tab.index < anchor.index ? 0 : 1) : 0;
                            await chrome.tabs.move(tab.id, { index: targetIndex });
                        } catch (e) {
                            console.warn("Failed to move native tab", validTabs[i].id, e);
                        }
                    }
                    const remainingIds = await survivingIds();
                    const lostTab = [...knownIds].some(id => !remainingIds.has(id));
                    knownIds = remainingIds;
                    // An anchor can close after get() but before move(), making
                    // even a successful move's index stale. Reapply to survivors
                    // only on disappearance; every retry strictly loses an ID.
                    if (!lostTab) break;
                }

                // Group only after relocation. A new group created at the old
                // location can be split by the individual moves (Chromium then
                // ungroups separated members). The final contiguous block can
                // now join an existing group or recreate a saved-only group.
                const liveTabsByGroup = new Map();
                for (const logical of movedTabs) {
                    const tabIds = logical.liveTabIds.filter(id => knownIds.has(id));
                    if (!tabIds.length) continue;
                    if (!liveTabsByGroup.has(logical.groupId)) liveTabsByGroup.set(logical.groupId, []);
                    liveTabsByGroup.get(logical.groupId).push(...tabIds);
                }
                // Grouping also relocates tabs: adding leading A then B singly
                // moves A past B to the existing group's boundary. Submit the
                // whole destination block so Chrome preserves its native order,
                // including a mixture of existing and newly grouped members.
                for (const [groupId, tabIds] of liveTabsByGroup) {
                    if (groupId) {
                        await ensureLiveGroupForLogicalTabs(tabIds, groupId, reloadedSession);
                    } else {
                        try {
                            await withSurvivingTabs(tabIds, ids => chrome.tabs.ungroup(ids));
                        } catch(e) {
                            console.warn("Failed to ungroup moved live tabs", tabIds, e);
                        }
                    }
                }
            } catch (e) {
                console.warn("Failed to sync live tabs order", e);
            }
        }
    }

    notifySidebarStateUpdated(windowId, sessionId);
}

async function handleUnmountAllExcept(windowId, logicalIdsToKeep) {
    const sessionId = state.windowToSession[windowId];
    if (!sessionId) return;
    const session = state.sessionsById[sessionId];

    const keepSet = new Set(logicalIdsToKeep);
    const toClose = [];

    for (const lt of session.logicalTabs) {
        if (!lt.liveTabIds.length) continue;
        if (keepSet.has(lt.logicalId)) continue;

        toClose.push(...lt.liveTabIds);
        lt.liveTabIds = [];
    }

    if (toClose.length > 0) {
        if (keepSet.size === 0) {
            await chrome.tabs.create({ windowId, url: "about:blank" });
        }
        await chrome.tabs.remove(toClose);
        toClose.forEach(tid => delete state.tabToLogical[tid]);
    }

    notifySidebarStateUpdated(windowId, sessionId);
}

async function searchAllSessions(query) {
    if (!query || !query.trim()) return [];
    const rootId = await ensureRootFolder();
    const sessions = await chrome.bookmarks.getSubTree(rootId);
    if (!sessions || !sessions.length) return [];

    const root = sessions[0];
    const matches = [];
    // Keep global-search query semantics aligned with in-session search:
    // - quoted phrases are preserved as one token
    // - unquoted terms are OR-ed (any token can match)
    const terms = [];
    const regex = /"([^"]+)"|(\S+)/g;
    let match;
    while ((match = regex.exec(query)) !== null) {
        if (match[1]) {
            terms.push({ term: match[1].toLowerCase(), exact: true });
        } else {
            terms.push({ term: match[2].toLowerCase(), exact: false });
        }
    }
    if (terms.length === 0) return [];

    // Helper to check match
    const isMatch = (title, url) => {
        const text = (title + " " + (url || "")).toLowerCase();
        // OR behavior matches sidebar search: any token match is enough.
        return terms.some(({ term }) => text.includes(term));
    };

    // Traverse
    // Root children are Sessions.
    for (const sessionFolder of root.children || []) {
        if (sessionFolder.url) continue; // Should be folder
        const { name } = parseSessionTitle(sessionFolder.title);

        // Check session children (Tabs or Groups)
        const traverse = (nodes) => {
            for (let i = 0; i < nodes.length; i++) {
                const node = nodes[i];
                if (node.url) {
                    // It's a tab
                    if (isMatch(node.title, node.url)) {
                        // Extract Context
                        let prev = null;
                        let next = null;

                        // Look back
                        if (i > 0) {
                             const p = nodes[i - 1];
                             prev = p.url ? p.title : `Group: ${p.title}`;
                        }

                        // Look forward
                        if (i < nodes.length - 1) {
                             const n = nodes[i + 1];
                             next = n.url ? n.title : `Group: ${n.title}`;
                        }

                        matches.push({
                            sessionId: sessionFolder.id,
                            sessionName: name,
                            tab: {
                                title: node.title,
                                url: node.url,
                                id: node.id // bookmark id
                            },
                            context: { prev, next }
                        });
                    }
                } else {
                    // It's a group
                    traverse(node.children || []);
                }
            }
        }
        traverse(sessionFolder.children || []);
    }
    return matches;
}

# **InfiniTabs**

**Unlimited tabs. Zero clutter. Near-zero RAM.**
A radically new way to browse—built for researchers, power users, and anyone who regularly “declares tab bankruptcy.”

InfiniTabs lets you open a *theoretically infinite number of tabs and tab groups* without slowing down your browser, all within a familliar interface: browse as usual, but with superpowers.
It achieves this by cleanly separating **logical tabs** from **live tabs**, storing logical sessions in **IndexedDB** (with an optional **Smart Bookmark Shadow** mirror in native bookmarks), and presenting them through a **persistent vertical sidebar tabstrip**.

Active session manager (automatic action-time sync of tab state) + optional Smart Bookmark Shadow mirror + vertical tab sidebar = unlimited logical browsing with a bounded live working set.

---

## Description - What is InfiniTabs

Modern browsers force all open tabs to remain fully loaded in RAM.
Power users routinely accumulate hundreds or thousands of tabs across many windows, leading to:

* RAM exhaustion
* cognitive overload
* duplicate tab groups
* constant tab bankruptcy cycles
* slow tabstrip navigation
* slow recovery after crashes
* difficulty re-finding previously opened research threads

Although tabs suspenders exist, they only delay but do not eliminate RAM exhaustion, are prone to losing tabs on crash recovery, have discoverability issues (hard to search for a past tab in-context of the session), switching issues (reloading a past session requires reopening all tabs, even if suspended, causing RAM exhaustion, even if just to find one tab).

**InfiniTabs addresses these problems** with an action-time durable, crash-resilient architecture for effectively unlimited logical tabs that still looks like a usual vertical tabs bar.

---

## Major Advantages of InfiniTabs

**1. Effectively Unlimited Logical Tabs, Minimal RAM Usage**

You can keep as many logical tabs as you want.
Only the tabs you actively use become live tabs and load page content in RAM; unmounted logical tabs keep only lightweight metadata in IndexedDB.

**2. Automagical familiar UI**

Browse as usual with our vertical tabs bar, enjoy all the superpowers.

This is designed to provide the same experience as a standard vertical tabs bar, with the management happening behind the scenes: open as many tabs as you want, switch to any saved logical tab, close tabs, and mount or unmount live tabs. A logical tab that is not currently mounted loads its page when you mount it.

**3. Never Declare Tab Bankruptcy Again**

Close all live tabs—your logical tabs remain intact in IndexedDB (and optionally mirrored to bookmarks).

**4. Optimized for deep research workflows**

InfiniTabs lets you:

* safely explore infinite rabbit holes
* without cluttering your working memory
* while preserving full retraceability even when closing the session at any time
* and keeping only a few active tasks visible
* Empowers neurodiversity (ADHD & Autism) workflows, allowing mixing depth-first and breadth-first search with immediate context switching while keeping the live working set bounded.

**5. Fast, Lazy Session Switching**

Switching between saved sessions:

* does **not** reload dozens or hundreds of tabs
* reads the target session structure from IndexedDB and mounts only the tabs you click while keeping the whole session context (neighboring tabs, tab groups, window placement)
* commits the window-to-session binding as its own atomic action and performs zero persistence catch-up during the switch; page content loads only for mounted tabs

**6. Full Crash Recovery**

Because logical sessions are committed directly to IndexedDB at action time (schema v2, no deferred primary write-ahead journal) and optionally mirrored to native bookmarks by Smart Bookmark Shadow:

* A worker, tab or browser crash after an accepted action does not rely on a graceful close or session switch to save it: its complete logical effect was committed atomically to primary IndexedDB records at action time
* Versioned IndexedDB schema upgrades (including v1→v2 profile migration) are decoupled from the bookmark tree, which no longer serves as live operational storage
* Smart Bookmark Shadow keeps a human-readable native bookmark copy when enabled and flushed; you can inspect or extract it with external tools even if Chrome cannot launch
* No periodic manual save is needed: IndexedDB primary records commit directly at action time, while shadow exports are coalesced in the background. If a crash occurs before the next bookmark flush, committed IndexedDB state remains primary and durable outbox metadata resumes mirroring after restart

**7. Unified Search, Archiving, and AI Tools**

Because Smart Bookmark Shadow can mirror sessions as ordinary bookmark folders (enabled by default, with coalesced background updates):

* External tools (past, present, future) can search, categorize, and archive the bookmark mirror; changes may appear after the next shadow flush
* AI models can analyze your research corpus from that mirror
* You are not locked into a proprietary format: IndexedDB is the operational store, and the bookmark mirror is a portable interchange snapshot. Disabling Smart Bookmark Shadow keeps IndexedDB and MRU fully functional with zero bookmark API calls

**8. Human Cognition-Friendly Model**

InfiniTabs uses what we define as a decoupled split tabs model:

* Logical tab = reference to resource (also called "ghost tab")
* Live tab = temporary projection on the content (ie, the content is fetched in these tabs)

This leverages the cognitive limitations of the human brain to allow for a virtually infinite workspace illusion, while in reality only a very small subset of tabs are effectively loaded in-memory, just like how humans only work with a limited subset of less than 10 items at any time due to bounded working memory and attention.

**9. Unobtrusive Design Philosophy***

InfiniTabs is designed around a philosophy of implicit management as much as possible to be as unobtrusive as possible:
*   Always record states implicitly.
*   Prefer “forgiveness via history (eg, undo)” to “ask permission now”.
*   Do not ask the user for explicit decisions repetitively.

This philosophy is crucial both to keep the illusion of logical tabs being real tabs, and so that the gains in cognitive efficiency are not offset by unnecessary decisions. It should work just like how a browser navigation bar is supposed to, without offloading any of the technical challenges to the user.

An example is how past workspaces are recorded automatically so that the user can recover their previous global browsing state at any later point with just a few clicks without having to manage anything upfront, they only trigger the feature when needed, which happens much less frequently than if they had to manually create workspaces regularly anticipating future potential need.

Similarly, it is much easier and lighter cognitively to automatically create and name sessions, and allow the user to rename the session later, because it is much easier to determine how to name a session once its content is already filled compared to naming anticipatively before the session is even created. And here again, it is not a 1-on-1 mapping: session renaming aposteriori happens much less frequently because not all sessions are worthy of a permanent name, a lot of sessions are just temporary browsing sessions just to see an information or complete a temporally-bounded task, so that the session has anyway a finite (cognitive) life.

---

## Installation

1. Go to `chrome://extensions/`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select the `src` folder of this repository

---

## Quickstart

1. Open a new browser window.
2. Pin the InfiniTabs icon.
3. Click it to open the Side Panel.
4. A session named `Session – Window <ID>` appears automatically.
5. Close all native tabs—notice they remain visible in the InfiniTabs sidebar.
6. Click any item to mount it again as a live tab.

Note that on first launch, sessions are automatically created based on all open windows:
* All open tabs are captured
* Stored as the initial session for each window
* No risk of duplicate sessions, even if the extension is disabled and re-enabled later or after a crash, the sessions will be matched to the windows with no duplication.

For best usage, it is recommended to keep the native tabstrip horizontal, not vertical (although in practice there is no problem, but the experience was designed to work with two tabstrip: the virtual one being vertical, and the live "focus" tabstrip being horizontal).

---

## Key Interactions

* **Create a Logical Tab** : Open a tab → It appears in the sidebar and its complete logical effect is committed atomically to IndexedDB at action time (and later mirrored to bookmarks in coalesced batches when Smart Bookmark Shadow is enabled).

* **Mount (Restore) a Tab** : Click a sidebar item → it opens as a live tab.

* **Unmount Tabs** : Use “Unmount Others” to collapse the active set. This closes live tabs but preserves them all as logical tabs; unmount commits its atomic live-link detach before closing native tabs.

* **Switch Sessions** : Use the session selector to jump between windows' sessions without reloading all pages. The window-to-session binding is committed atomically, with zero persistence catch-up during the switch.
* **Start a new session** : Click **+** next to Rename in the session selector. If the current window has more than one browsing tab, InfiniTabs asks before unloading them. The previous session and its logical tabs stay available in the selector.

---

## Core Innovations and design choices

### Recent tabs and quick switching

Use the quick switcher to jump back to recently viewed tabs. With the default shortcuts, **Ctrl+↓** opens it; keep Ctrl held and press **↓** for older tabs or **↑** for newer tabs. Release the shortcut keys to switch, or press **Esc** to cancel. Shortcuts are configurable under **Settings → Keyboard shortcuts**.

![Recent-tab quick switcher showing example tabs](docs/screenshots/recent-tabs-quick-switcher.png)

Click **Recent** beside **Live Only** in the Session sidebar to search recently viewed tabs with the usual search row and previous/next result buttons. In Recent mode, the **↗** button beside Next opens the compact keyboard-first switcher in a separate window. The suggested opening shortcut is **Ctrl+Down**: keep Ctrl held and tap Down to select older recent tabs, use **Ctrl+Up** to select newer ones, then release Ctrl and any other observed held keys to switch once. Escape cancels without activating; clicking a row also switches. Clicking a row's unmount/delete controls disarms release-to-switch so releasing Ctrl does not activate the target afterwards. Mouse-opened switchers retain Enter/click confirmation rather than switching on an unrelated Ctrl release. Both mouse-opened and keyboard-opened switchers cancel and close on outside focus, even after a row action. The redundant in-page title/close bar is hidden; the native window frame remains. The toolbar icon continues opening the sidebar.

Once navigation and the worker's gesture acknowledgment are settled, selecting from the popup hands activation to the worker and closes the window without waiting for target focus or mounting to finish. Slow persistence cleanup does not delay native window removal. Later activation failures are logged and broadcast by the worker rather than keeping the popup open; reopen the switcher to try again. Sidebar activation keeps its existing acknowledged, retryable behavior.

Under **Settings → Keyboard shortcuts**, the extensible table lists each function, its actual hotkey and its scope. Click a **Recent switcher** binding, then press a replacement; duplicate and invalid combinations are rejected, Escape cancels recording, and **Reset** restores that action's default. Escape remains a permanent switcher-cancellation fallback even if another cancel binding is configured. Browser-wide entries open `chrome://extensions/shortcuts`, because Chrome exposes their current assignment but no API to change it from an extension's own settings. Return to Settings to refresh the displayed assignment. An existing installation may retain **Alt+Shift+Q** or another user assignment; set **Open recent logical tabs** to Ctrl+Down in Chrome's editor rather than expecting an update to overwrite it. Chrome may display localized labels such as **Ctrl+Bas**; the table preserves the actual browser label. When the opener is rebound, release-to-switch follows its primary modifier (Ctrl, otherwise Alt/Command/Shift); reverse-navigation bindings remain independently configurable.

**Browser/OS limits:** reserved shortcuts are not overridden. In particular, native **Ctrl+Escape** belongs to the Windows Start menu; if Windows consumes it, the switcher cancels when it loses focus, but the extension cannot prevent Start opening. When the key event reaches the extension, Escape cancels even with Ctrl held. A very fast opening press/release can release Ctrl before the popup document starts listening: the popup then remains open for Enter or a click, rather than guessing that a release occurred. Only keys observed pressed in the popup can be tracked; Chrome does not expose global physical key state. Repeated keydowns count once, and physical key identity avoids getting stuck when Shift changes a character's case between keydown and keyup. Releases observed during asynchronous initialization and rapid navigation across result pages are queued in order. No website content scripts or native helper are used for navigation or key-state polling.

Recent shows the current tab first with a persistent highlight, followed by distinct previously viewed logical tabs, newest first. The separate outlined keyboard cursor initially targets the most recent older match, so Enter still switches quickly to the previous tab; moving the cursor never changes the current-tab highlight. Type part of a title or URL for fuzzy finding (the current tab is hidden too when it does not match), use arrows or Tab/Shift+Tab to select, Enter to switch and Escape to close the popup. Home/End and Page Up/Down navigate paged results. Switching tabs updates the current highlight and returns the pane to the first page. The default scope is the current session; choose **All sessions** to find previously viewed tabs elsewhere.

Normal and Recent use the same tab-row widgets: click the green mounted dot to unmount a tab while keeping its logical tab, or hover a row and click **×** to delete the logical tab and its live projections. The existing deletion-confirmation setting applies to both views. Recent omits group headers, indentation and group-color lines; normal grouping is unchanged. Row actions do not activate the clicked tab or dismiss the separate switcher, and deleting a tab in an unopened saved session does not open that session.

In **All sessions**, row/control tooltips and accessible labels identify the session, so same-title/same-URL logical tabs can be distinguished without adding another visible line.

Under **Settings → Appearance → Tab display**, choose **Compact** (default, title only), **Title + domain**, or **Title + full URL**. The latter two use taller two-line rows; long addresses are visually truncated and the complete URL remains in the row tooltip. This global preference updates normal tabs, Recent, and the separate switcher together. Mounted state is indicated by the green dot, not repeated as Mounted/Unmounted description text.

The existing **Live Only** toggle is shared by the ordinary tab tree and both Recent interfaces: on shows mounted/native tabs only, while off also includes unmounted logical tabs. In Live Only, a group header with mounted content remains visible when collapsed or while its bounded child page is still hydrating, so it can be expanded or navigated; a fully hydrated group with no mounted tabs is hidden. Selecting a mounted tab focuses it; selecting an unmounted tab mounts only that tab in its canonical position/group. A result in an unopened saved session opens that session in another window without replacing the caller's session.

Recency for Recent and the quick switcher is a separate visit-recency history keyed by stable `logicalId`, not URL, and is unrelated to logical order-maintenance labels; Recent/search renders a bounded result page while matching inspects the stored visit history. It survives worker/browser restarts; background-opened tabs are not considered viewed, same-URL logical tabs stay distinct, and viewing history from before this feature was installed is not reconstructed. MRU supports standard non-private browser windows, not website popup windows or Chrome's full browsing history; InfiniTabs' existing management of ordinary website-popup sessions is unchanged.

**Deleted-tab recovery is off by default.** Deleted logical tabs are removed from MRU, with no deleted title/URL snapshot retained unless recovery was already enabled in Settings when deletion arrived. Opt-in retains up to 100 future deletions for 30 days in a separate recovery store, visible only when Live Only is off. Restoring creates a fresh logical tab at the current session's end; old groups/positions are deliberately not retained. Disabling recovery clears its saved recovery entries, not existing logical tabs or Chrome's own browsing history. A known partially restored logical tab is reused on retry. A durable pre-create intent marker blocks automatic retries after uncertain completion across a worker restart; inspect the session rather than create duplicates because repository and local-storage APIs have no shared transaction.

The MRU implementation is isolated in `src/mru/`; shared tab rows, controls and display preferences live in `src/ui/`, with view-specific navigation and lifecycle transport supplied by each caller. Future Quick Tabs-inspired capabilities and their InfiniTabs-specific implementation ideas are listed in [`todo.md`](todo.md).

### Logical Tabs vs Live Tabs

InfiniTabs introduces a new browsing model by reconceptualizing two different types of tabs:

#### **Live Tabs**

* Real browser tabs visible in the horizontal tabstrip
* Loaded in RAM
* Temporary view on the page's content
* Only a *small subset* of your workflow
* You can focus on just a handful of active tasks
* Perfect for ADHD/autistic workflows: a *bounded working set*

#### **Logical Tabs**

* Persistent records stored in IndexedDB (`infinitabs-core`, schema v2) with stable UUIDs (and optionally mirrored to bookmarks)
* Unloaded by default → no loaded page content in RAM; only lightweight logical metadata is stored on disk
* Displayed in the **InfiniTabs vertical sidebar**
* Mount (open) when you click them; page content loads only for mounted tabs
* Designed for large saved collections through bounded ordinary-action and paged-rendering work
* Survive worker and browser crashes from committed IndexedDB state; an enabled and flushed Smart Bookmark Shadow adds a separate human-readable recovery and interchange snapshot

**This architecture allows the user to explore unlimited research threads without ever overwhelming RAM or cognition.**

The insight is that we do not need to keep all tabs in RAM, because they are only viewports on the content, so they are only useful when a human look at them, and hence the efficiency of tabs loading is directly bounded by human cognitive abilities and browser architectures. Since humans can only process one page's content (or a couple max with split views or multiple windows) per sensory modality (visual, auditor) at once, it is unnecessary to load more than that. In practice, cognitive science repetitively shown that humans can only keep about 7 items in working memory, hence even if we assume that this is per sensory modality, this makes a bounded total of 14 tabs that need to be kept open at all times.

This is very similar to what is done in attention research for other modalities such as vision, it is well known that the human brain has a sparse representation of the visual fields, so that only the center of the view (fovea) is actually high resolution and fully colored, whereas the peripheral vision is highly compressed and in fact a mix of very low-resolution uncolored visual peripheral information which the brain postprocesses into a "super-resolution" by mixing with predictive memory (expected environment from past high-resolution information of this spatial location/viewpoint). This is starting to get implemented in consumer-grade VR headsets such as Valve's as of Novembre 2025. We apply here essentially the same principles of bounded human cognitive attention to drastically bound the computer RAM footprint of internet browsing without losing any navigation functionality, and in fact even gaining some as a side effect (eg, rapid switching/resuming to past sessions).

NB: Of course there are circumstances where keeping more tabs loaded in RAM is preferable or necessary, such as autorefreshed tabs or tabs for (ticketing) queues, but this is an exception rather than the rule and can be managed by keeping those tabs mounted as live tabs while unmounting the rest.

### One Window = One Session

Each browser window corresponds to **one session** which is itself composed of a set of logical tabs and a subset of live tabs, stored as one IndexedDB session record. When Smart Bookmark Shadow is enabled (default), that session is also mirrored as one bookmark folder (shadow exports are coalesced and may lag IndexedDB):

```
InfiniTabs Sessions (Smart Bookmark Shadow mirror)
└── Session – Window 1234
    ├── Bookmark (Logical Tab 1)
    ├── Bookmark (Logical Tab 2)
    ├── Tab Group A (Folder)
    │   ├── Bookmark A1
    │   └── Bookmark A2
    └── Tab Group B (Folder)
        ├── Bookmark B1
        └── Bookmark B2
```

This means:

* Your workflow is segmented naturally
* Switching windows = switching sessions
* You can switch back to any saved session without reloading every page; the bookmark folder layout is a replaceable mirror, while session identity and order live in IndexedDB
* Logical tabs persist even if the window is closed
* Naturally possible to have multiple sessions/windows in parallel to do multitasking (eg, one window for documents writing, one for AI brainstorming, one for documents researching, one for listening to music, etc).

### Workspace = set of windows/sessions open at once

Workspaces are sets of windows that were open at once, each mapped to a session.

Workspaces are both:
* automatically recorded constructs for later historical recovery from past workspaces history (eg, in case of OS reboot, browser crash, etc),
* and they can also be manually saved for common configurations that the user commonly use (eg, a workspace with a session for work tasks, another session for music, another session for team chat and documents, etc).

Workspaces were primarily created to overcome the problem that Chrome does not persist Windows IDs, they are epheremeral and change on browser restart, so that we need an alternative way to restore all opened windows/sessions after a crash or OS reboot (eg, regularly scheduled forced update).

As such, they are not meant to be the focus of this extension, because in any case, sessions work at the window level, even after a reboot, at worse this creates a new session, but the user can always switch back to a previous session manually at any point, or just start afresh with a new session. Workspaces are a convenience for users with multiple windows to switch back to multiple sessions at once with fewer clicks and cognitive load.

The concept of workspaces naturally lends itself to be another tool users can voluntarily use to organize their browsing experience, so offering a way to create favorite workspaces users often come back to is an easy way for users to reuse the same set of sessions, which cogitively corresponds to resuming a project or set of projects/executive plans.

Considered alternatives were to create a pinned tab that would point to our extension's page to store a window-persistent session ID, but this would have been brittle as it can be lost because of Chrome or extensions or user error, and is a much less polyvalent concept than workspaces. Another solution would have been to ask the user if they wanted to create or assign a window to a past session after a crash, but this would induce a big cognitive load as it would require user with multiple windows to find and then choose each session-window mapping for every windows. Because of our design philosophy, we decided against these permission-based approaches, and instead solve the problem at a higher conceptual level (across sessions) using a forgiveness-based approach (ie, undo session change, undo workspace change).

### Why IndexedDB with an Optional Bookmark Shadow?

Earlier versions of InfiniTabs used browser bookmarks as their real-time persistent data structure. That design was dropped because Chromium stores bookmarks in one coalesced bookmark file/model: changing bookmarks causes the browser to serialize the whole bookmark collection, not only the bookmarks modified by InfiniTabs. Persistence work therefore grew with all bookmarks ever accumulated in the profile over time and became unwieldy and slow as users added sessions and tabs, so the bookmark-primary model could not scale.

InfiniTabs now uses **IndexedDB** (`infinitabs-core`, schema v2) as its primary operational store. Every accepted action or native event commits its complete logical effect atomically at action time—sessions, logical tabs and groups, ordering labels, counters, live-tab links and pending shadow metadata—in one strict IndexedDB transaction. Window close, tab unmount and session switch are lifecycle operations, not persistence checkpoints: they perform zero persistence catch-up. Repository caches and runtime maps are derived accelerators rebuilt from IndexedDB, not deferred primary storage. Ordinary single-tab actions and lookups scale with the affected tab/container, live tabs and the visible page rather than rewriting the whole saved collection; explicit export, restore, migration and destructive whole-session/container operations scale with the records they touch, with full logical enumeration reserved for explicit export, restore and migration. Recent/MRU recency is separate visit metadata whose promotion is expected O(1) in the common case while queries/search inspect stored visit history and return bounded result pages. The extension requests `unlimitedStorage` so IndexedDB is not constrained by the default extension-storage quota or evicted under storage pressure.

Logical ordering inside each container uses positive safe-integer order-maintenance labels backed by a unique composite `[containerId, label]` IndexedDB index, rather than linked pointers or dense rank fields. Midpoint insertion gives O(1) amortized hot-path label work in the common case, with bounded local relabeling when integer gaps are exhausted; pure relabel maintenance does not increment semantic revisions or create Smart Bookmark Shadow outbox churn. Recent/MRU recency is separate: it is visit history keyed by stable `logicalId`, not an order-maintenance label or a total-items index; promoting a selected or viewed tab to most-recent is expected O(1) in the common case (in-memory `Map` delete+set and one queued storage write), and the normal sidebar tree does not reorder on selection, while Recent queries and search inspect stored visit history to return bounded result pages.

**Smart Bookmark Shadow** is enabled by default and mirrors sessions into ordinary bookmark folders under `InfiniTabs Sessions`; it is a replaceable backup, recovery and interchange surface, not the authoritative real-time store. Shadow exports are deferred, coalesced and batched to keep Chromium's whole-bookmark-model serialization off the hot path while updating bookmarks nearly in real time (defaults: quiet delay 120,000 ms, max delay 600,000 ms, batch size 100; configurable in Options). Pending outbox/inbox metadata is committed to IndexedDB alongside primary state, so updates are crash-resilient; content updates use stable bookmark IDs in place rather than deleting and recreating folders, and reconciliation after a worker or browser restart is idempotent. If Smart Bookmark Shadow is disabled, IndexedDB and MRU remain fully functional and the extension makes zero `chrome.bookmarks` API calls; pending outbox changes coalesce locally, and re-enabling reconciles without overwriting newer IndexedDB state from stale bookmarks. External bookmark edits follow conservative conflict policies (for example, an external delete creates a pending conflict instead of silently deleting a logical tab). Explicit restore from bookmark folders into a fresh IndexedDB database preserves hierarchy, order, URLs, titles and groups with fresh UUID identities and requires confirmation before replacing existing data. Legacy migration imports saved session folders under matching bookmark roots-including Chromium's Other Bookmarks location and folders not referenced by legacy window/workspace storage-adopts existing roots and rewrites legacy bookmark bindings to UUID sessions. Since 0.28.0 the import runs in the background after startup: current browser windows are immediately bound to independent fresh sessions so the sidebar, new tabs, navigation and session actions stay usable while bookmarks are scanned and imported; a non-blocking, theme-aware status above the tab list shows an indeterminate "Checking bookmarks for saved sessions…" phase, determinate "Importing saved sessions from bookmarks — X of Y" progress, a brief completion message, or an error with a Retry button. Import is resumable across browser/worker restarts, keeps a partially imported session hidden until complete, never overwrites concurrently created live bindings/workspace edits, waits for shadowLinks before resolving legacy bookmark-keyed recent-tab visits, and defers Smart Bookmark Shadow flushing until the import resolves (shadow-disabled mode keeps zero bookmark API calls). Legacy `reloadOnRestart` workspace snapshots containing bookmark-folder IDs defer their restore until background translation completes while current windows stay usable; explicit bookmark restores are serialized and refresh the shared mapping index so they cannot duplicate sessions; pending recovery preserves checkpointed session IDs across cancellation or cleanup failure; and conflicted bookmark admin actions return a retryable busy error while the migration fence is active instead of hanging.

Smart Bookmark Shadow preserves the benefits that make bookmarks valuable:

* **Crash and reinstall recovery:** bookmark folders are stored by Chrome separately from extension storage, so a flushed mirror remains a human-readable snapshot that can be extracted even if the extension is uninstalled or corrupt, and can be restored explicitly into a fresh InfiniTabs database.
* **Stable, portable format:** mirrored sessions are ordinary folders containing URL, title, and tree position, compatible with bookmark managers, cloud bookmark sync, archival tools, and offline extraction.
* **Interoperability:** bookmark search, fuzzy-finding, classifier, and summarization tools can operate on the mirror, and explicit restore can rebuild IndexedDB sessions from those folders; because exports are coalesced, changes may appear after the next flush.

Bookmark mirroring still has a browser-level cost: after bookmark changes, Chrome serializes the relevant bookmark storage in the background, and that write grows with the total bookmarks stored in the profile, not just InfiniTabs items. Deferred, coalesced and batched exports keep that work off hot-path latency; users with extreme bookmark collections can disable Smart Bookmark Shadow without losing IndexedDB or MRU functionality. When shadow is disabled, bookmark edits are not imported and no bookmark writes occur.

### Vertical Sidebar Tabstrip

InfiniTabs replaces the traditional horizontal tabstrip with:

#### A vertical, scrollable, limitless tabstrip

* Stores **logical tabs** (IndexedDB records, optionally mirrored as bookmarks)
* Displays live tabs with a clear indicator
* Uses paged queries and incremental sidebar updates so page rendering work stays bounded independently of total saved items
* Integrates tightly with tab groups
* Supports reorder, mount, unmount, and session switching

#### Implemented as a Side Panel for robustness

This ensures the sidebar always displays—even on:

* `chrome://` pages
* Extension store pages
* Pages during loading
* Crash states
* Pages that temporarily disable extension scripts

#### Known Chrome limitation

Chrome’s Side Panel currently cannot:

* auto-collapse
* be resized below a certain width
* collapse to icons-only

But these trade-offs are worth the reliability and universal visibility.

---

## Troubleshooting

* **Background logs:**
  Chrome Extensions → Find InfiniTabs → “service worker” link → Console
* **Sidebar logs:**
  Open Side Panel → Right-click → Inspect
* **Storage and bookmark shadow:**
  IndexedDB (`infinitabs-core`, schema v2) is the primary operational store; logical sessions are committed there at action time. When Smart Bookmark Shadow is enabled, the `InfiniTabs Sessions` folder in Bookmark Manager holds the deferred, coalesced bookmark mirror, so bookmarks may lag IndexedDB (default quiet/max delays and batch size are configurable in Settings). Settings → Smart Bookmark Shadow also shows pending/conflict/error status and provides explicit “Sync bookmarks now” and restore controls. When Smart Bookmark Shadow is disabled, IndexedDB and MRU keep working, the extension makes zero `chrome.bookmarks` API calls, and bookmark changes are not imported; pending outbox work coalesces locally until re-enabled, but no bookmark backup is updated while disabled.

---

## Roadmap

Potential future work includes (not current capabilities):

* Automatic tab suspension into logical tabs
* Full-text search of session content
* AI grouping and semantic clustering
* Cross-session analytics
* Sorting, filtering, tagging
* Firefox port
* Edge and other Chromium-based browsers


## FAQ

### What is InfiniTabs, in one sentence?
It is a live session layer for browser tabs: accepted actions are committed at action time to logical tab records in IndexedDB (optionally mirrored to bookmark folders by Smart Bookmark Shadow), while only the tabs you actively use are mounted as live tabs.

### Is this just another session manager or OneTab-like dumper?
No. Snapshot tools save copies at points in time. InfiniTabs tracks logical sessions continuously and commits accepted changes to IndexedDB at action time, so you resume current state instead of replacing snapshots.

### Who is this for?
People who keep many tabs, switch contexts often, and want reliable recovery without manual save rituals.

### Do I need to manually save sessions?
No. Creating, navigating, moving, grouping, unmounting and deleting commit their logical effects to IndexedDB automatically at action time; window close and session switch perform zero persistence catch-up. When Smart Bookmark Shadow is enabled, bookmark folders update later in coalesced background batches.

### What changes in my daily workflow?
Very little: browse normally, and use the sidebar to mount/unmount tabs and switch sessions. The main difference is that old context is always resumable.

### Can I resume only part of a past session?
Yes. You can reopen a subset and keep the full surrounding context visible in the sidebar, instead of losing context in a detached new window.

### Will this reduce RAM usage?
Usually yes, especially with large tab sets, because logical tabs stay unloaded until clicked.

### Does switching sessions reload everything?
No. Session switching is lazy: the stored session structure is read from IndexedDB without reloading every page, and content loads only for tabs you mount. The window-to-session binding is committed atomically, and the switch performs zero persistence catch-up.

### How many tabs/sessions can I keep?
There is no fixed InfiniTabs cap on saved logical tabs or sessions. Collections are designed to scale by keeping primary state in IndexedDB and bounding ordinary single-tab actions, lookups and page rendering by live tabs, the affected session/container and the visible page rather than total saved items; Recent/MRU promotion is expected O(1) in the common case, while Recent queries and search inspect stored visit history (and capped recovery entries) to return bounded result pages, and working-set refresh scans stored visits and live tabs; full logical enumeration is reserved for explicit export, restore and migration. Practical limits still depend on browser storage, disk and workload. Real Chromium performance at one million nodes is not yet benchmarked, so extreme-scale figures are design intent rather than measured claims.

### What happens if Chrome crashes?
Committed logical state remains recoverable because every accepted action or native event commits its complete logical effect atomically to IndexedDB at action time. After restart, the extension reconciles live native tabs against durable live-link mappings and committed logical records. With Smart Bookmark Shadow enabled, pending outbox metadata also survives in IndexedDB, so the bookmark mirror catches up idempotently; no graceful close or periodic manual save is required.

### What if the extension breaks or is uninstalled?
Your data remains in IndexedDB while the extension is installed. Chrome may clear extension storage, including IndexedDB, when the extension is uninstalled. With Smart Bookmark Shadow enabled, flushed bookmark folders provide a separate human-readable snapshot that can be extracted with standard bookmark tooling and restored explicitly into a fresh database after reinstall. Shadow updates are deferred, so recent changes not yet flushed live only in IndexedDB and are lost if that storage is cleared. If Smart Bookmark Shadow was disabled, there is no bookmark mirror.

### Is my data locked in a proprietary format?
No. The operational store is standard IndexedDB; with Smart Bookmark Shadow enabled, sessions are also mirrored as ordinary bookmark folders (URL, title, tree position) that remain portable and inspectable by external tools, subject to deferred flush.

### Does this work with bookmark ecosystem tools?
Through the optional mirror, yes. With Smart Bookmark Shadow enabled, search, sync, archival, and AI bookmark tools can inspect or operate on the `InfiniTabs Sessions` folders. Mirror updates are coalesced, so tools may see changes after the next flush, and external edits or deletions follow the conservative conflict policies above rather than blindly replacing IndexedDB. Disabling shadow leaves IndexedDB and MRU working with zero bookmark API calls.

### Does it support multiple windows/projects?
Yes. One window maps to one session, and workspaces can capture sets of windows for multi-project continuity.

### Are there known tradeoffs?
Yes. Main tradeoffs:

* Chrome's Side Panel cannot auto-collapse, be resized below its minimum width or collapse to icons-only; keeping the Side Panel improves reliability across `chrome://`, store, loading and crash pages.
* Smart Bookmark Shadow exports are deferred and coalesced, so native bookmarks can lag IndexedDB and the mirror is not authoritative. Chromium still serializes whole bookmark storage in the background after bookmark changes; at extreme bookmark counts this can be noticeable, and no pure WebExtension can prevent it. Disabling shadow avoids bookmark API writes but removes bookmark backup/recovery protection.
* External bookmark edits and deletions are handled conservatively: destructive changes require confirmation or create pending conflicts instead of silently deleting logical tabs, and explicit restore into a fresh database assigns fresh UUID identities.
* MRU covers standard non-private windows only, does not reconstruct pre-install history and ignores background-opened tabs; deleted-tab recovery is opt-in and bounded.
* Real Chromium performance at one million logical nodes and large-bookmark serialization profiling remain deferred verification boundaries; current scale evidence includes bounded sidebar rendering and operation-count benchmarks, not measured Chromium throughput at that extreme.

### Should I keep some tabs always live?
For some workflows, yes (for example auto-refresh dashboards or queue pages). InfiniTabs supports focusing on selected live tabs while unloading the rest.

---
## Author

Authored by Stephen Karl Larroque.

Conceptualized by the author.
Implementation by agentic coding under supervision (Google's Jules with Gemini 3 Pro + VSCode Kilo Code with Grok Code Fast 1).

## License

Licensed under the MIT Public License.

## Suggested complementary 3rd-party extensions/tools

Here is a non-exhaustive list of complementary **opensource** 3rd-party extensions or tools that work well with InfiniTabs:
* [Bookmark Manager And Viewer](https://github.com/inbasic/bookmarks-manager): A very reactive and clear tree-like manager for bookmarks, can be used to find past bookmarks and in which past sessions they were. With Smart Bookmark Shadow enabled, it can browse the mirrored session folders; exports are deferred and coalesced, so changes may appear after the next flush. Edits or deletions made there are external bookmark changes handled conservatively and are not authoritative real-time state.
* [Search Bookmarks, History and Tabs](https://github.com/Fannon/search-bookmarks-history-and-tabs): Fast bookmarks fuzzy search engine
* [Full text tabs forever (FTTF)](https://github.com/iansinnott/full-text-tabs-forever): Full-text search of historically visited pages (once you have the page title, you can find it in InfiniTabs)
* [Floccus](https://github.com/floccusaddon/floccus): Autosync bookmarks between browsers (also works on mobile via native Floccus app on F-Droid or [Mises](https://github.com/mises-id/mises-browser-core) or [Cromite](https://github.com/uazo/cromite/)). When Smart Bookmark Shadow is enabled, it can replicate the optional bookmark mirror, but this operates only on those replaceable shadow folders, not on the IndexedDB primary store; compatibility depends on coalesced shadow flushes and conservative external-edit/conflict rules or explicit restore, and real cloud-sync/third-party interoperability is not verified. By using both Floccus and InfiniTabs on desktop, and Floccus on mobile, bookmark sync can exchange session snapshots (you can also do bidirectional syncing by manually saving all mobile tabs as bookmarks - but as of january 2026 this will lose mobile tab groups due to a limitation in Android Chromium). This is not real-time session synchronization.
* [TidyMark](https://github.com/PanHywel/TidyMark): Reorganize/group bookmarks (supports cloud or offline ollama).
* [Bookmarks Summarizer](https://github.com/lrq3000/BookmarkSummarizer): Python app for full text search on content and AI-generated summaries (using cloud or offline ollama). (Untested alternatives: ArchiveBox, LinkWarden, other self-hosted bookmarks managers...).
* [Wherewasi](https://github.com/Jay-Karia/wherewasi): Temporal and semantic tabs clustering into sessions using cloud Gemini AI.
* [QuickTabs](https://github.com/babyman/quick-tabs-chrome-extension), to quickly switch to the most recently used (MRU) tabs (includes recently closed ones and bookmarks). Has lots of options, including 2 different fuzzy search implementations, or can choose regex. Can also enable auto switching to last tab on tab close (although infinitabs also does that).

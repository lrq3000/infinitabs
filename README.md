# **InfiniTabs**

**Unlimited tabs. Zero clutter. Near-zero RAM.**
A radically new way to browse—built for researchers, power users, and anyone who regularly “declares tab bankruptcy.”

InfiniTabs lets you open a *theoretically infinite number of tabs and tab groups* without slowing down your browser, all within a familliar interface: browse as usual, but with superpowers.
It achieves this by cleanly separating **logical tabs** from **live tabs**, storing logical sessions in **IndexedDB** (with an optional **Smart Bookmark Shadow** mirror in native bookmarks), and presenting them through a **persistent vertical sidebar tabstrip**.

Active sessions manager (automatic real-time sync of tabs states) + bookmark manager and finder + vertical tabs navbar + autosuspender (with optional bookmark shadow!) = automagical infinite browsing!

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

**InfiniTabs solves all of these problems at once** by replacing the traditional model with a fully persistent, crash-proof, unlimited tabs architecture, that looks just like an usual vertical tabs bar.

---

## Major Advantages of InfiniTabs

**1. Infinite Tabs, Zero RAM Usage**

You can open as many logical tabs as you want.
Only the ones you actively work on become live tabs.

**2. Automagical familiar UI**

Browse as usual with our vertical tabs bar, enjoy all the superpowers.

This is designed to provides the very same experience as a standard vertical tabs bar, all the magic happens automatically behind the scenes: open all the tabs you want, switch at any time to any other tab, close tabs, everything instantaneously. Most tabs you use will already be loaded, and you will only occasionally experience a slight delay, the time that the tab gets fetched if it was autosuspended.

**3. Never Declare Tab Bankruptcy Again**

Close all live tabs—your bookmarks/logical tabs remain perfectly intact.

**4. Optimized for deep research workflows**

InfiniTabs lets you:

* safely explore infinite rabbit holes
* without cluttering your working memory
* while preserving full retraceability even when closing the session at any time
* and keeping only a few active tasks visible
* Empowers neurodiversity (ADHD & Autism) workflows, allowing mixing depth search with breadth search and even immediate context switching and parallel multitasking with no slowdowns.

**5. Instant Session Switching**

Switching between past sessions:

* does **not** reload dozens or hundreds of tabs
* restores your entire workflow instantly
* mounts only the tabs you click but you keep the whole session context (neighboring tabs, tabs groups, window)

Switch back to a previous session in **under one second**.

**6. Full Crash Recovery**

Because logical sessions are persisted directly in IndexedDB at action time (schema v2, no deferred write-ahead journal) and optionally mirrored to native bookmarks by Smart Bookmark Shadow:

* Crashes cannot destroy or lose committed sessions, because each accepted action or native event commits atomically to primary IndexedDB records before success, not during tab close or session switch
* Browser updates do not break the system
* Smart Bookmark Shadow keeps a human-readable native bookmark copy you can inspect or extract with external tools even if Chrome cannot launch
* No periodic manual export is needed: IndexedDB primary records commit directly at action time, and shadow exports are coalesced in the background

This is unmatched by any other session manager.

**7. Unified Search, Archiving, and AI Tools**

Because Smart Bookmark Shadow mirrors sessions as ordinary bookmark folders (enabled by default):

* External tools (past, present, future) can search, categorize, and archive the bookmark mirror
* AI models can analyze your research corpus
* You are not locked into a proprietary format; disabling Smart Bookmark Shadow keeps IndexedDB fully functional without bookmark writes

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

* **Create a Logical Tab** : Open a tab → It instantly appears in the sidebar and is saved to the IndexedDB logical store (and mirrored to a bookmark when Smart Bookmark Shadow is enabled).

* **Mount (Restore) a Tab** : Click a sidebar item → it opens as a live tab.

* **Unmount Tabs** : Use “Unmount Others” to collapse the active set. This closes live tabs but preserves them all as logical tabs.

* **Switch Sessions** : Use the session selector to jump between windows' sessions instantly.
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

The existing **Live Only** toggle is shared by the ordinary tab tree and both Recent interfaces: on shows mounted/native tabs only, while off also includes unmounted logical tabs. Selecting a mounted tab focuses it; selecting an unmounted tab mounts only that tab in its canonical position/group. A result in an unopened saved session opens that session in another window without replacing the caller's session.

Recency survives worker/browser restarts and is keyed by stable logical tab identity, not URL. Background-opened tabs are not considered viewed, same-URL logical tabs stay distinct, and viewing history from before this feature was installed is not reconstructed. MRU supports standard non-private browser windows, not website popup windows or Chrome's full browsing history; InfiniTabs' existing management of ordinary website-popup sessions is unchanged.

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

* Persistent records stored in IndexedDB with stable UUIDs (and optionally mirrored to bookmarks)
* Unloaded by default → **no RAM footprint**
* Displayed in the **InfiniTabs vertical sidebar**
* Mount (open) instantly when you click them
* Can represent **tens of thousands of tabs** safely
* Survive crashes, reinstalls, browser changes, and future migrations

**This architecture allows the user to explore unlimited research threads without ever overwhelming RAM or cognition.**

The insight is that we do not need to keep all tabs in RAM, because they are only viewports on the content, so they are only useful when a human look at them, and hence the efficiency of tabs loading is directly bounded by human cognitive abilities and browser architectures. Since humans can only process one page's content (or a couple max with split views or multiple windows) per sensory modality (visual, auditor) at once, it is unnecessary to load more than that. In practice, cognitive science repetitively shown that humans can only keep about 7 items in working memory, hence even if we assume that this is per sensory modality, this makes a bounded total of 14 tabs that need to be kept open at all times.

This is very similar to what is done in attention research for other modalities such as vision, it is well known that the human brain has a sparse representation of the visual fields, so that only the center of the view (fovea) is actually high resolution and fully colored, whereas the peripheral vision is highly compressed and in fact a mix of very low-resolution uncolored visual peripheral information which the brain postprocesses into a "super-resolution" by mixing with predictive memory (expected environment from past high-resolution information of this spatial location/viewpoint). This is starting to get implemented in consumer-grade VR headsets such as Valve's as of Novembre 2025. We apply here essentially the same principles of bounded human cognitive attention to drastically bound the computer RAM footprint of internet browsing without losing any navigation functionality, and in fact even gaining some as a side effect (eg, instant switching/resuming to past sessions).

NB: Of course there are circumstances where keeping more tabs loaded in RAM is preferable or necessary, such as autorefreshed tabs or tabs for (ticketing) queues, but this is an exception rather than the rule and can easily be managed as such by temporarily disabling auto suspending on these tabs.

### One Window = One Session

Each browser window corresponds to **one session** which is itself composed of a set of logical tabs and a subset of live tabs, stored as one IndexedDB session record. When Smart Bookmark Shadow is enabled (default), that session is also mirrored as one bookmark folder:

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
* You can reopen any session instantly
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

InfiniTabs stores sessions, logical tabs, groups, ordering, revisions, live-tab associations, and pending bookmark shadow metadata in **IndexedDB** (`infinitabs-core`, schema v2; every accepted action commits its primary records in one atomic transaction, with no deferred primary journal). Every logical tab and group has a stable UUID `logicalId` for its lifetime, and hot-path reads scale with the visible page cache and live tabs rather than the total number of logical items. The extension requests `unlimitedStorage` so IndexedDB is not constrained by the default extension-storage quota or evicted under storage pressure.

**Smart Bookmark Shadow** is enabled by default and mirrors sessions into ordinary bookmark folders under `InfiniTabs Sessions`; it can be disabled globally in Settings. Shadow exports are coalesced, update content in place through stable bookmark IDs, and never delete and recreate whole folders. The IndexedDB store remains the operational source of truth: bookmark folders are a recoverable snapshot and interchange mirror rather than the live hot-path database. If Smart Bookmark Shadow is disabled, IndexedDB and MRU remain fully functional and the extension makes zero bookmark API calls. External bookmark edits follow configurable conservative conflict policies (for example, an external delete creates a pending conflict instead of silently deleting a logical tab), and bookmark folders can be explicitly restored into a fresh IndexedDB database.

Smart Bookmark Shadow preserves the benefits that make bookmarks valuable:

* **Crash and reinstall recovery:** bookmark folders are stored by Chrome separately from extension storage, so they stay readable and recoverable even if the extension is uninstalled, corrupt, or Chrome cannot launch.
* **Stable, portable format:** mirrored sessions are ordinary folders containing URL, title, and tree position, compatible with bookmark managers, cloud bookmark sync, archival tools, and offline extraction.
* **Interoperability:** bookmark search, fuzzy-finding, classifier, and summarization tools can operate on the mirror, and explicit restore can rebuild IndexedDB sessions from those folders.

Bookmark persistence still has a browser-level cost: Chrome serializes the relevant bookmark file in the background after bookmark changes, so very frequent shadow exports over enormous bookmark collections can be noticeable. Coalescing keeps that work off hot-path latency; users with extreme bookmark counts can disable Smart Bookmark Shadow without losing IndexedDB functionality.

### Vertical Sidebar Tabstrip

InfiniTabs replaces the traditional horizontal tabstrip with:

#### A vertical, scrollable, limitless tabstrip

* Stores **logical tabs** (IndexedDB records, optionally mirrored as bookmarks)
* Displays live tabs with a clear indicator
* Allows thousands of items to be browsed effortlessly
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
  IndexedDB (`infinitabs-core`) is the primary store. Check **Settings → Smart Bookmark Shadow** for mirror status; when Smart Bookmark Shadow is enabled, the `InfiniTabs Sessions` folder in Bookmark Manager holds the shadow copy.

---

## Roadmap

Future releases will introduce:

* Automatic tab suspension into logical tabs
* Full-text search of session content
* AI grouping and semantic clustering
* Cross-session analytics
* Sorting, filtering, tagging
* Firefox port
* Edge and other Chromium-based browsers


## FAQ

### What is InfiniTabs, in one sentence?
It is a live session layer for browser tabs: your tabs are continuously tracked as logical tabs in IndexedDB (optionally mirrored to bookmarks), while only the tabs you actively use are mounted as live tabs.

### Is this just another session manager or OneTab-like dumper?
No. Snapshot tools save copies at points in time. InfiniTabs tracks sessions continuously in real time, so you resume live state instead of replacing snapshots.

### Who is this for?
People who keep many tabs, switch contexts often, and want reliable recovery without manual save rituals.

### Do I need to manually save sessions?
No. Session state is recorded automatically as you browse (open/move/close), so there is nothing special to trigger.

### What changes in my daily workflow?
Very little: browse normally, and use the sidebar to mount/unmount tabs and switch sessions. The main difference is that old context is always resumable.

### Can I resume only part of a past session?
Yes. You can reopen a subset and keep the full surrounding context visible in the sidebar, instead of losing context in a detached new window.

### Will this reduce RAM usage?
Usually yes, especially with large tab sets, because logical tabs stay unloaded until clicked.

### Does switching sessions reload everything?
No. Session switching is lazy: the full structure appears immediately, and content is loaded only for tabs you mount.

### How many tabs/sessions can I keep?
Far more than traditional always-live tab workflows, because storage shifts from RAM pressure to IndexedDB/disk capacity (with an optional bookmark mirror).

### What happens if Chrome crashes?
Your session structure remains recoverable because every accepted action is committed directly to IndexedDB at action time and optionally mirrored to bookmarks, not only saved at periodic snapshot times.

### What if the extension breaks or is uninstalled?
Your data remains in IndexedDB while the extension is installed. With Smart Bookmark Shadow enabled (default), session folders are also mirrored in native bookmarks, so you keep a readable snapshot that can be restored after reinstall or extracted with standard bookmark tooling. If Smart Bookmark Shadow was disabled, keep in mind Chrome may clear extension storage when you uninstall the extension.

### Is my data locked in a proprietary format?
No. Active storage is IndexedDB; with Smart Bookmark Shadow enabled, sessions are also ordinary bookmark folders (URL, title, tree position) that remain portable and interoperable.

### Does this work with bookmark ecosystem tools?
Yes. With Smart Bookmark Shadow enabled, search, sync, archival, and AI bookmark tools can operate on the mirrored session folders; disabling shadow leaves IndexedDB working without bookmark API calls.

### Does it support multiple windows/projects?
Yes. One window maps to one session, and workspaces can capture sets of windows for multi-project continuity.

### Are there known tradeoffs?
Yes. Chrome Side Panel has UI limitations (for example sizing/collapse behavior), but the choice improves reliability and visibility across page types.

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
* [Bookmark Manager And Viewer](https://github.com/inbasic/bookmarks-manager): A very reactive and clear tree-like manager for bookmarks, can be used to find past bookmarks and in which past sessions they were. With Smart Bookmark Shadow enabled, it can browse the mirrored session folders; shadow exports are coalesced, so changes may appear after the next flush.
* [Search Bookmarks, History and Tabs](https://github.com/Fannon/search-bookmarks-history-and-tabs): Fast bookmarks fuzzy search engine
* [Full text tabs forever (FTTF)](https://github.com/iansinnott/full-text-tabs-forever): Full-text search of historically visited pages (once you have the page title, you can find it in InfiniTabs)
* [Floccus](https://github.com/floccusaddon/floccus): Autosync bookmarks (and hence the Smart Bookmark Shadow session mirror when it is enabled) between browsers (also works on mobile via native Floccus app on F-Droid or [Mises](https://github.com/mises-id/mises-browser-core) or [Cromite](https://github.com/uazo/cromite/)). By using both floccus and infinitabs on desktop, and floccus on mobile, this allows to sync sessions unidirectionally (you can also do bidirectional syncing by manually saving all mobile tabs as bookmarks - but as of january 2026 this will lose mobile tabs groups due to a limitation in Android Chromium).
* [TidyMark](https://github.com/PanHywel/TidyMark): Reorganize/group bookmarks (supports cloud or offline ollama).
* [Bookmarks Summarizer](https://github.com/lrq3000/BookmarkSummarizer): Python app for full text search on content and AI-generated summaries (using cloud or offline ollama). (Untested alternatives: ArchiveBox, LinkWarden, other self-hosted bookmarks managers...).
* [Wherewasi](https://github.com/Jay-Karia/wherewasi): Temporal and semantic tabs clustering into sessions using cloud Gemini AI.
* [QuickTabs](https://github.com/babyman/quick-tabs-chrome-extension), to quickly switch to the most recently used (MRU) tabs (includes recently closed ones and bookmarks). Has lots of options, including 2 different fuzzy search implementations, or can choose regex. Can also enable auto switching to last tab on tab close (although infinitabs also does that).

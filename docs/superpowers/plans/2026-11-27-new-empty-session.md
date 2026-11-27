# New empty session implementation plan

> **For agentic workers:** Execute inline with `executing-plans` and `test-driven-development`.

**Goal:** Make it possible to leave a session without losing its tabs or leaving them loaded.

**Architecture:** The sidebar owns the confirmation dialog. The background uses native tab IDs to verify confirmation, reuses bookmark import and metadata persistence before closing tabs, and binds the new folder using the ordinary session machinery.

**Tech stack:** Chrome MV3, Node regression fixtures, and Python Playwright with isolated Chromium.

**Spec:** [New empty session](../specs/2026-11-27-new-empty-session-design.md).

## Global constraints

- Do not change startup, crash recovery, the settings UI, or the behavior of switching to an existing session.
- Do not add permissions, a new persistent tab mapping, or alter the user's real browser profile.

## Review focus

- Cancel or stale confirmation: no tab unload or new folder.
- Pending bookmark import or metadata write: persist before closing; on failure keep native tabs.
- Same-URL logical tabs and grouped tabs: retain existing identities and structure.
- New session: zero logical tabs, one native placeholder, and an unchanged second window.

## Task 1: Add and verify the action

- [x] Write worker regressions through `CREATE_EMPTY_SESSION` in the existing Chrome event fixture and a Chromium sidebar check. Run them against the baseline and observe failure.
- [x] Add the selector button and confirmation dialog in `src/sidebar.html`, `src/sidebar.js`, and `src/styles.css`. Ask the background to create, or return the native tab IDs requiring confirmation, for the supplied `windowId` and `sourceSessionId`. Retry only after confirmation, with those `confirmedTabIds`.
- [x] Implement `handleCreateEmptySession(windowId, sourceSessionId, confirmedTabIds)` in `src/background.js`. Resolve canonical bookmark writes before native removal, leave the reused internal bridge unsaved, and bind the empty folder without altering other windows.
- [x] Run worker and real-browser regressions, review the diff, and commit the checked change locally.

## Execution evidence

- The baseline did not answer the new message and had no **+** button. A further regression demonstrated that an intervening navigation could unload an unsaved URL; the final inventory now rejects stale bookmark acknowledgements.
- The shipped sidebar's document ran in a separate tab in a disposable Chromium profile, with only sidebar owner lookup substituted. Real Chrome tab and bookmark APIs proved cancel, preservation of grouped tab IDs/order, empty binding, another window left alone, and replacement of the placeholder on the first new tab.
- Verification: 157 Node regressions and 49 Python tests passed. The new Chromium check passed, and the workflow runs it alongside the existing startup test.
- Independent review found seven reproducible edge cases. The corrected worker verifies the source bookmark tree, drains any older URL write, re-prompts for replacement tabs, keeps imports behind the handoff until ownership is known, refuses to unload unsettled group membership, filters stale UI notifications, and persists the destination before unloading. An eighth regression verifies that another window's persistence write cannot overwrite the staged mapping. All 165 maintained Node tests and the new Chromium flow passed after these fixes.
- Ruling: abort on unresolved source bookmark or group edits rather than reconstructing them by URL or taking ownership away from the native lifecycle handlers. Chrome offers no transaction across bookmark writes, window binding, and native tab removal. A process exit at that boundary was not exercised; the source bookmarks are checked before removal.
- Minor deferred: the isolated browser test drives the shipped sidebar document but does not drive Chrome's native side-panel container. It does not exercise a cross-window drag overlapping the final tab query.
